import bcrypt from 'bcryptjs';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Context, Next } from 'hono';
import type { QuietusDB } from './db.js';
import { linkLevel } from './levels.js';

const COOKIE_NAME = 'quietus_session';

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function setSessionCookie(c: Context, token: string): void {
  const isHttps = c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https://');
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    path: '/',
    maxAge: 60 * 60 * 24 * 7,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, COOKIE_NAME, { path: '/' });
}

export function resolveAuthenticatedUser(c: Context, db: QuietusDB): string | null {
  const settings = db.getSettings();
  if (settings.trustProxyHeader) {
    const proxyUser = c.req.header(settings.trustProxyHeader);
    if (proxyUser && proxyUser.trim().length > 0) {
      return proxyUser.trim();
    }
  }
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  const session = db.getSession(token);
  return session?.username ?? null;
}

/** How a slowed login waits; a test replaces `sleep`. */
export const loginPace = { sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };

const LOCK_AFTER = 5;
const FIRST_LOCK_MS = 60_000;
const MAX_LOCK_MS = 15 * 60_000;
/** A key with no lock running and no failure for this long starts over (so even a 15-minute lock really ends). */
const QUIET_MS = 15 * 60_000;
const SLOW_STEP_MS = 1_000;
const MAX_SLOW_MS = 5_000;
/** Quiet keys are swept only once the map holds this many, and then at most once a minute, never on every request. */
const SWEEP_AT = 10_000;
const SWEEP_EVERY_MS = 60_000;
/** The most keys the throttle holds; past it the oldest go. */
const LOGIN_THROTTLE_CAP = 20_000;

type Entry = { failures: number; lastAt: number; lockedUntil: number };

/**
 * R20: login backoff, in memory (a restart forgets it). A hard key (the client address, see loginClient) locks: the 5th failure for 1 minute, each failure after a lock ends doubling it, to 15 minutes.
 * The soft key (the username alone) never locks, so a stranger cannot lock the owner out: past 5 failures each attempt
 * waits 1 s more, to 5 s.
 */
export class LoginThrottle {
  private entries = new Map<string, Entry>();
  private sweptAt = -Infinity;

  get size(): number {
    return this.entries.size;
  }

  private live(key: string, now: number): Entry | undefined {
    const e = this.entries.get(key);
    return e && (e.lockedUntil > now || now - e.lastAt <= QUIET_MS) ? e : undefined;
  }

  /** Milliseconds until every hard key may try again; 0 = not locked. */
  lockedFor(keys: string[]): number {
    const now = Date.now();
    return Math.max(0, ...keys.map((k) => (this.live(k, now)?.lockedUntil ?? 0) - now));
  }

  /** How long this attempt waits for the username's earlier failures (counted before this one). */
  slowFor(soft: string): number {
    const failures = this.live(soft, Date.now())?.failures ?? 0;
    return failures < LOCK_AFTER ? 0 : Math.min(SLOW_STEP_MS * (failures - LOCK_AFTER + 1), MAX_SLOW_MS);
  }

  fail(hard: string[], soft: string): void {
    const now = Date.now();
    if (this.entries.size >= SWEEP_AT && now - this.sweptAt >= SWEEP_EVERY_MS) {
      this.sweptAt = now;
      for (const key of [...this.entries.keys()]) if (!this.live(key, now)) this.entries.delete(key);
    }
    for (const key of [...hard, soft]) {
      const e = this.live(key, now) ?? { failures: 0, lastAt: now, lockedUntil: 0 };
      e.failures += 1;
      e.lastAt = now;
      if (key !== soft && e.failures >= LOCK_AFTER) e.lockedUntil = now + Math.min(FIRST_LOCK_MS * 2 ** (e.failures - LOCK_AFTER), MAX_LOCK_MS);
      // Delete then set, so the map's order is oldest failure first and the cap below drops the stalest key.
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    // ponytail: past the cap, a flood of fresh real client addresses (an IPv6 range) pushes out the oldest keys, a real
    // lock among them; the cap bounds memory, not that. Header text never makes a key, so one client cannot do it.
    for (const key of this.entries.keys()) {
      if (this.entries.size <= LOGIN_THROTTLE_CAP) break;
      this.entries.delete(key);
    }
  }

  succeed(keys: string[]): void {
    for (const key of keys) this.entries.delete(key);
  }
}

/**
 * R20: the address a login is locked by. Header text from the client never picks it: with no trusted proxy (`hops` 0,
 * the default) it is the socket address, so behind an untrusted proxy every client shares the proxy's lock. With
 * QUIETUS_TRUST_PROXY_HOPS = n, each of the n proxies appended the address it heard from to X-Forwarded-For, so the
 * client is the n-th entry from the end (anything before it the client could have sent). Too few entries: the socket.
 */
export function loginClient(c: Context, socket: string, hops: number): string {
  if (hops < 1) return socket;
  const chain = (c.req.header('X-Forwarded-For') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return chain[chain.length - hops] ?? socket;
}

export function requireAuth(db: QuietusDB) {
  return async (c: Context, next: Next) => {
    // On a helper: the main Quietus checked its own login, and helperGate checked the level. A helper has no accounts.
    if (linkLevel(c)) {
      c.set('user', 'main');
      return next();
    }
    if (!db.hasAdminUser()) {
      return c.json({ error: 'setup-required' }, 401);
    }
    const user = resolveAuthenticatedUser(c, db);
    if (!user) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    c.set('user', user);
    await next();
  };
}
