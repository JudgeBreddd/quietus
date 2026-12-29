/**
 * Alerts to a phone or browser (Web Push), after P9's design: the text is encrypted for that one browser and handed to
 * its push company (Apple, Google or Mozilla). Nothing else leaves this machine, and no server of ours is needed.
 */
import crypto from 'node:crypto';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { PUSH_SWITCHES, type PushMessage, type PushState, type PushSwitch } from '../shared/push.js';
import type { QuietusDB } from './db.js';

/** An alert waits this long, and is not sent when it was answered or looked at meanwhile. */
export const WAIT_MS = 10_000;
/** The waits before the second and the third try. */
const RETRY_MS = [2_000, 10_000];
/** How long the push company keeps an alert for a device that is off. */
const TTL_S = 12 * 3600;
const TESTS_A_MINUTE = 6;
/** One login's browsers; past it the one that signed up first goes. */
const MAX_BROWSERS = 20;
/** The push companies Quietus talks to. A browser hands over the address, so anything else would let it aim Quietus at any server. */
const HOSTS = [/^(?:[a-z0-9-]+\.)*push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/];
/** The contact a push company requires with each alert: a made-up one, so it names neither the owner nor their machine. */
const SUBJECT = 'mailto:push@example.com';

/** What an alert says about its stack, and the switch it belongs to. */
const WORDS = {
  'gave-up': ['problems', 'An agent job gave up. This stack needs you'],
  'update-failed': ['problems', 'An update failed. This stack needs you'],
  'rollback-failed': ['problems', 'A rollback failed. This stack needs you'],
  'no-room': ['problems', 'An update waits: the backup disk is too full'],
  'backup-failed': ['problems', 'A backup could not be restored. This stack needs you'],
  approval: ['approvals', 'An update waits for your approval'],
  // 0.3.0: a move is rare and the app was down for it, so it is said even with the everyday successes off.
  moved: ['approvals', 'Its data moved to a new version, and it is healthy'],
  'move-undone': ['problems', 'A move was undone. The old version runs again, nothing lost'],
  'long-wait': ['approvals', 'An update has waited two weeks for you'],
  updated: ['successes', 'Updated and healthy'],
  fixed: ['successes', 'Fixed by the agent and healthy again'],
} as const satisfies Record<string, readonly [PushSwitch, string]>;
export type PushWord = keyof typeof WORDS;

type Row = { endpoint: string; username: string; p256dh: string; auth: string } & Record<PushSwitch, number>;

export interface PushRefusal {
  status: 400 | 409 | 410 | 429 | 502;
  /** A sentence for the person who pressed the button. */
  error: string;
}

const OFF = 'Alerts are off on this device. Turn them on first.';

export function pushHost(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && HOSTS.some((h) => h.test(url.hostname));
  } catch {
    return false;
  }
}
const keyBytes = (v: unknown): number => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v) ? Buffer.from(v, 'base64url').length : 0);

export interface PushOptions {
  fetch?: typeof fetch;
  /** The hold before an alert and the pauses between tries; a test passes one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** A subscription belongs to the login that made it: another login neither sees, changes nor removes it. */
export class PushAlerts {
  private readonly send_: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Alerts waiting out WAIT_MS: a newer one about the same thing takes the older one's place. */
  private readonly held = new Map<string, symbol>();
  /** Stack ('*' = the list of what waits) -> when a focused window last said it shows it. */
  private readonly looks = new Map<string, number>();
  private readonly tests = new Map<string, number[]>();

  constructor(private readonly db: QuietusDB, opts: PushOptions = {}) {
    this.send_ = opts.fetch ?? ((...a) => globalThis.fetch(...a));
    this.sleep = opts.sleep ?? ((ms) => new Promise((done) => void setTimeout(done, ms).unref()));
    db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS push_keys (one INTEGER PRIMARY KEY CHECK (one = 1), public TEXT NOT NULL, private TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY, username TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        problems INTEGER NOT NULL, approvals INTEGER NOT NULL, successes INTEGER NOT NULL
      );
    `);
  }

  /** This Quietus's own key pair, made on first use. The private half is never in an answer or an export. */
  private keys(): { public: string; private: string } {
    const read = () => this.db.sqlite.prepare('SELECT public, private FROM push_keys').get() as { public: string; private: string } | undefined;
    const have = read();
    if (have) return have;
    const made = generateVAPIDKeys();
    this.db.sqlite.prepare('INSERT OR IGNORE INTO push_keys VALUES (1, ?, ?)').run(made.publicKey, made.privateKey);
    return read()!;
  }

  private row(username: string, endpoint: unknown): Row | undefined {
    if (typeof endpoint !== 'string') return undefined;
    return this.db.sqlite.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ? AND username = ?').get(endpoint, username) as Row | undefined;
  }

  private drop(endpoint: string): void {
    this.db.sqlite.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  private takers(kind: PushSwitch): Row[] {
    return this.db.sqlite.prepare(`SELECT * FROM push_subscriptions WHERE ${kind} = 1`).all() as Row[];
  }

  /** What waits on the owner: jobs an agent gave up on, stacks held after a failed rollback, updates that need an approval. */
  waiting(): number {
    const jobs = this.db.listQueue(10_000).filter((q) => q.status === 'escalated').length;
    return this.db.listStacks().reduce((n, s) => n + (s.hold ? 1 : 0) + (s.pendingUpdates ?? []).filter((p) => p.recipeHold?.wayOut.includes('click')).length, jobs);
  }

  state(username: string, endpoint: unknown): PushState {
    const row = this.row(username, endpoint);
    const is = (k: PushSwitch) => (row ? row[k] === 1 : PUSH_SWITCHES[k]);
    return { key: this.keys().public, on: Boolean(row), waiting: this.waiting(), problems: is('problems'), approvals: is('approvals'), successes: is('successes') };
  }

  /** Signs this browser up (with its keys), or changes its switches (without). */
  save(username: string, body: { endpoint: string; keys?: { p256dh: string; auth: string }; replaces?: string } & Partial<Record<PushSwitch, boolean>>): PushState | PushRefusal {
    if (!pushHost(body.endpoint)) return { status: 400, error: "This browser uses a push company Quietus does not send to. Apple's, Google's and Mozilla's work." };
    // `replaces`: the browser's address changed; its switches go with it.
    const old = this.row(username, body.endpoint) ?? this.row(username, body.replaces);
    const to = body.keys ?? old;
    if (!to) return { status: 409, error: OFF };
    if (keyBytes(to.p256dh) !== 65 || keyBytes(to.auth) !== 16) return { status: 400, error: 'This browser sent keys that cannot be used. Turn alerts on again.' };
    if (old && old.endpoint !== body.endpoint) this.drop(old.endpoint);
    const is = (k: PushSwitch) => Number(body[k] ?? (old ? old[k] === 1 : PUSH_SWITCHES[k]));
    // One browser is one address: signing in on it as someone else moves it, so it is never told twice.
    this.db.sqlite
      .prepare(`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth, problems, approvals, successes) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET username = excluded.username, p256dh = excluded.p256dh, auth = excluded.auth,
          problems = excluded.problems, approvals = excluded.approvals, successes = excluded.successes`)
      .run(body.endpoint, username, to.p256dh, to.auth, is('problems'), is('approvals'), is('successes'));
    this.db.sqlite
      .prepare('DELETE FROM push_subscriptions WHERE username = ? AND rowid NOT IN (SELECT rowid FROM push_subscriptions WHERE username = ? ORDER BY rowid DESC LIMIT ?)')
      .run(username, username, MAX_BROWSERS);
    return this.state(username, body.endpoint);
  }

  off(username: string, endpoint: string): PushState {
    if (this.row(username, endpoint)) this.drop(endpoint);
    return this.state(username, endpoint);
  }

  /** A focused window shows this stack, or ('*') the list of what waits. */
  look(what: string): void {
    const now = Date.now();
    for (const [k, at] of this.looks) if (now - at > 2 * WAIT_MS) this.looks.delete(k);
    this.looks.set(what, now);
  }

  private seenSince(stack: string, at: number): boolean {
    return [stack, '*'].some((k) => (this.looks.get(k) ?? -1) >= at);
  }

  async test(username: string, endpoint: string): Promise<{ ok: true } | PushRefusal> {
    const row = this.row(username, endpoint);
    if (!row) return { status: 409, error: OFF };
    const now = Date.now();
    const recent = (this.tests.get(username) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= TESTS_A_MINUTE) return { status: 429, error: 'That is enough tests for now. Try again in a minute.' };
    this.tests.set(username, [...recent, now]);
    return this.send(row, { title: 'Quietus', body: 'This is a test. Alerts reach this device.', badge: this.waiting() }, { retries: [] });
  }

  /**
   * Something worth an alert: held for WAIT_MS, checked again, then sent to every browser with its switch on. Resolves
   * when it is over and never throws, so a caller need not wait for it.
   * ponytail: held in memory, so a restart inside the wait drops it; the thing itself still shows in Quietus.
   */
  async raise(word: PushWord, stack: string, still: () => boolean = () => true): Promise<void> {
    try {
      const [kind, body] = WORDS[word];
      if (!this.takers(kind).length) return;
      const key = `${kind}\n${stack}`;
      const mine = Symbol(key);
      const at = Date.now();
      this.held.set(key, mine);
      await this.sleep(WAIT_MS);
      if (this.held.get(key) !== mine) return;
      this.held.delete(key);
      const wanted = () => !this.seenSince(stack, at) && still();
      if (!wanted()) return;
      const message: PushMessage = { title: stack.slice(0, 120), body, stack, badge: this.waiting() };
      await Promise.all(
        this.takers(kind).map((row) =>
          this.send(row, message, { urgency: kind === 'successes' ? 'normal' : 'high', still: () => wanted() && this.takers(kind).some((t) => t.endpoint === row.endpoint && t.username === row.username) }),
        ),
      );
    } catch (err) {
      console.error(`[quietus] a phone alert was not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One push. `still` is asked again before each retry: one answered meanwhile, or switched off, is not sent. */
  private async send(row: Row, message: PushMessage, o: { still?: () => boolean; retries?: number[]; urgency?: 'normal' | 'high' } = {}): Promise<{ ok: true } | PushRefusal> {
    const { endpoint, p256dh, auth } = row;
    let answer = 0;
    for (const pause of [0, ...(o.retries ?? RETRY_MS)]) {
      if (pause) {
        await this.sleep(pause);
        if (o.still && !o.still()) return { ok: true };
      }
      try {
        const own = this.keys();
        const { headers, body } = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(message), {
          vapidDetails: { subject: SUBJECT, publicKey: own.public, privateKey: own.private },
          TTL: TTL_S,
          urgency: o.urgency ?? 'high',
          // One still waiting at the push company is replaced by the stack's next. A topic is at most 32 characters.
          ...(message.stack ? { topic: crypto.createHash('sha256').update(message.stack).digest('base64url').slice(0, 32) } : {}),
        });
        const { 'Content-Length': _counted, ...sent } = headers; // fetch counts it itself
        const res = await this.send_(endpoint, { method: 'POST', headers: sent as Record<string, string>, body: new Uint8Array(body ?? []), redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        void res.body?.cancel().catch(() => undefined);
        answer = res.status;
      } catch {
        answer = 0;
      }
      if (answer >= 200 && answer < 300) return { ok: true };
      if (answer === 404 || answer === 410) {
        this.drop(endpoint);
        return { status: 410, error: 'The push company no longer knows this device. Turn alerts off and on again.' };
      }
      if (answer && answer !== 429 && answer < 500) break; // it will say the same again
    }
    // The address is a secret of that browser: only the company's name is written down.
    console.error(`[quietus] a phone alert was not taken by ${new URL(endpoint).hostname}: ${answer ? `HTTP ${answer}` : 'no answer'}`);
    return { status: 502, error: "The push company did not take the alert. Check this server's internet connection and try again." };
  }
}
