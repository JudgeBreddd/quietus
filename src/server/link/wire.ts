import crypto from 'node:crypto';
import type http2 from 'node:http2';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { MACHINE_LEVELS } from '../../shared/machine-levels.js';

/**
 * What both ends of the link agree on.
 *
 * The helper opens one TLS 1.3 connection to the main Quietus and goes on only when the other end proves it holds the
 * certificate named in its key. Each side then sends one line of JSON: who the helper is, and yes or no. After a yes
 * the connection carries HTTP/2 with the roles turned round: the main one asks, the helper's own app answers.
 */
export const DEFAULT_PORT = 8088;
/** The longest first line either side reads. */
export const LINE_MAX = 4096;
/** How much of one answer, and of all together, may be on its way before the reader took it. */
export const STREAM_WINDOW = 1024 * 1024;
export const SESSION_WINDOW = 4 * 1024 * 1024;
/** Requests between the two Quietus themselves; the main one never passes a user's request here. */
export const STATE_PATH = '/__link/state';

const secret = z.string().regex(/^[\w-]{43}$/);
export const newSecret = (): string => crypto.randomBytes(32).toString('base64url');
export const hashOf = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
/** Compares two hashes in constant time. */
export const sameHash = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** `host`, `host:port` or `[v6]:port`. */
export const addressShape = z.string().max(255).regex(/^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:\d{1,5})?$/i);
export const addressesShape = z.array(addressShape).min(1).max(10);
export const machineId = z.string().regex(/^[0-9a-f]{32}$/);

/** The key "Add machine" shows once: addresses, machine, one-use secret, and the SHA-256 of the main one's certificate. */
const keyShape = z.object({ v: z.literal(1), a: addressesShape, m: machineId, s: secret, f: z.string().regex(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/) });
export type JoinKey = z.infer<typeof keyShape>;
export const writeKey = (k: Omit<JoinKey, 'v'>): string => Buffer.from(JSON.stringify({ v: 1, ...k })).toString('base64url');
/** Null for anything else. Says nothing about why: an error could end up in a log with a part of the key. */
export function readKey(text: string): JoinKey | null {
  try {
    return keyShape.parse(JSON.parse(Buffer.from(text.trim(), 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

export const stateShape = z.object({ level: z.enum(MACHINE_LEVELS), addresses: z.array(addressShape).max(10) });
export type LinkState = z.infer<typeof stateShape>;
export const helloShape = z.object({ machine: machineId, once: secret, lasting: secret, version: z.string().max(40).regex(/^[\w.+-]*$/) });
export type Hello = z.infer<typeof helloShape>;
export const REFUSALS = ['used', 'expired', 'unknown'] as const;
export type Refusal = (typeof REFUSALS)[number];
export const answerShape = z.discriminatedUnion('ok', [stateShape.extend({ ok: z.literal(true) }), z.object({ ok: z.literal(false), why: z.enum(REFUSALS) })]);

/**
 * Sends one line, and waits until it is written. Never hand a socket to HTTP/2 before that: Node ends the whole
 * process (an assertion in node_http2.cc) when a write from before comes to its end inside the session.
 */
export function writeLine(s: Duplex, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    s.once('close', () => reject(new Error('closed while it was told something')));
    s.write(`${JSON.stringify(value)}\n`, (e) => (e ? reject(e) : resolve()));
  });
}

/** The first line the other end sends. What came after it stays in the stream for HTTP/2. */
export function readLine(s: Duplex, max = LINE_MAX): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const over = (e: Error | null, line = ''): void => {
      s.off('data', onData).off('close', onClose).off('error', onError);
      s.pause();
      if (e) reject(e);
      else resolve(line);
    };
    const onClose = (): void => over(new Error('closed before its first line'));
    const onError = (e: Error): void => over(e);
    const onData = (b: Buffer): void => {
      got = Buffer.concat([got, b]);
      const end = got.indexOf(10);
      if (end > max || (end < 0 && got.length > max)) return over(new Error('its first line is too long'));
      if (end < 0) return;
      const rest = got.subarray(end + 1);
      over(null, got.toString('utf8', 0, end));
      if (rest.length) s.unshift(rest);
    };
    s.on('data', onData).on('close', onClose).on('error', onError);
  });
}

export const PING_MS = 5_000;
export const PING_DEAD_MS = 15_000;

/** Ends a session whose other end stopped answering: a pulled cable says no goodbye. */
export function watch(session: http2.Http2Session, every = PING_MS, dead = PING_DEAD_MS): void {
  let heard = Date.now();
  const t = setInterval(() => {
    if (Date.now() - heard > dead) return session.destroy();
    try {
      session.ping((err) => {
        if (!err) heard = Date.now();
      });
    } catch {
      // closing already
    }
  }, every);
  session.once('close', () => clearInterval(t));
}

/** One log line a minute per kind, or `most`: anyone who reaches the port can cause these, and must not fill the log. */
export class Seldom {
  private readonly last = new Map<string, { at: number; said: number; more: number }>();
  say(kind: string, text: string, most = 1): void {
    const now = Date.now();
    let l = this.last.get(kind);
    const before = l?.more ?? 0;
    if (!l || now - l.at >= 60_000) this.last.set(kind, (l = { at: now, said: 0, more: 0 }));
    else if (l.said >= most) {
      l.more += 1;
      return;
    }
    l.said += 1;
    console.warn(`[quietus] link: ${text}${l.said === 1 && before ? ` (${before} more like this before)` : ''}`);
  }
}
