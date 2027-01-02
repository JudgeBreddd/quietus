import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import tls from 'node:tls';
import { getRequestListener } from '@hono/node-server';
import { z } from 'zod';
import { markFromLink } from '../levels.js';
import { addressesShape, answerShape, DEFAULT_PORT, hashOf, type JoinKey, type LinkState, newSecret, readKey, readLine, type Refusal, sameHash, STATE_PATH, stateShape, STREAM_WINDOW, watch, writeLine } from './wire.js';

const CONNECT_MS = 10_000;
const ANSWER_MS = 15_000;
const MAX_WAIT_MS = 30_000;
/** After a no: asking again sooner changes nothing. */
const REFUSED_WAIT_MS = 60_000;

const REFUSED: Record<Refusal, string> = {
  used: 'this key was already used by another machine, or this machine lost its data folder. In the main Quietus make a new key for this machine, put it in QUIETUS_JOIN and start the helper again. The apps here keep running',
  expired: 'this key has ended: it works for 24 hours. In the main Quietus make a new key for this machine, put it in QUIETUS_JOIN and start the helper again',
  unknown: 'the main Quietus does not know this machine or its key. If it was removed there, add it again and use the new key, or stop this helper',
};

const helperFile = (dataDir: string): string => path.join(dataDir, 'link', 'helper.json');

/**
 * QUIETUS_JOIN makes this Quietus a helper. Null: it is not set, so this is a main one. Everything doubtful throws:
 * a helper that starts as a main Quietus by mistake would open its set-up page to whoever comes first.
 */
export function joinKey(env: NodeJS.ProcessEnv, dataDir: string): JoinKey | null {
  const text = env.QUIETUS_JOIN;
  if (text === undefined) {
    if (fs.existsSync(helperFile(dataDir))) throw new Error('This data folder belongs to a helper, and QUIETUS_JOIN is not set. Set it again (the old key is fine). To make this a Quietus of its own, delete link/helper.json in the data folder first.');
    return null;
  }
  if (!text.trim()) throw new Error('QUIETUS_JOIN is set but empty, so Quietus does not start. Put the key from "Add machine" there, or remove the line to run a main Quietus.');
  const key = readKey(text);
  if (!key) throw new Error('QUIETUS_JOIN is not a whole key from "Add machine", so Quietus does not start. Copy the key again.');
  return key;
}

export interface HelperDeps {
  key: JoinKey;
  dataDir: string;
  version: string;
  /** The app's own fetch (app.ts, made with `helper: true`). */
  fetch: (req: Request) => Response | Promise<Response>;
  /** Tells the pages open for this machine that something changed. */
  changed: () => void;
  /** Told when the link stands and when it ended. */
  linked?: (on: boolean) => void;
  /** How often the main one is asked for a sign of life, and after how long without one the link ends; only a test sets it. */
  ping?: [every: number, dead: number];
}

/** The helper's end: dials the main Quietus, and answers only what comes down that one connection. */
export class LinkHelper {
  private readonly server: http2.Http2Server;
  /** The sessions this class opened itself, each with what the main one allows on it. */
  private readonly links = new WeakMap<object, LinkState>();
  private readonly lasting: string;
  private addresses: string[];
  private tries = 0;
  private said = '';
  private closed = false;
  private sock: tls.TLSSocket | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly d: HelperDeps) {
    const saved = this.load();
    // The same one-use key as before: keep its lasting one. A new key gets a new one.
    const same = saved && sameHash(saved.key, hashOf(d.key.s));
    this.lasting = same ? saved.lasting : newSecret();
    this.addresses = same ? saved.addresses : d.key.a;
    // On disk before the first connection: the main one may say yes and the answer get lost.
    this.save();
    const app = getRequestListener(async (req, env) => {
      const link = this.links.get((env as { incoming: http2.Http2ServerRequest }).incoming.stream.session ?? this);
      if (!link) return new Response(null, { status: 403 });
      const res = await d.fetch(markFromLink(req, link.level));
      const headers = new Headers(res.headers);
      // HTTP/1 words about its own connection; a live stream sets them, and HTTP/2 refuses an answer that has one.
      for (const h of ['transfer-encoding', 'connection', 'keep-alive']) headers.delete(h);
      return new Response(res.body, { status: res.status, headers });
    });
    this.server = http2.createServer({ settings: { initialWindowSize: STREAM_WINDOW } }, (req, res) => {
      if (req.url === STATE_PATH) return void this.hear(req, res);
      if (!req.url.startsWith('/api/')) return void res.writeHead(404).end();
      // One answer that goes wrong ends its own stream, never the helper.
      void (async () => app(req, res))().catch(() => res.stream.destroy());
    });
    this.server.on('sessionError', () => undefined);
  }

  private load(): { key: string; lasting: string; addresses: string[] } | null {
    let text: string;
    try {
      text = fs.readFileSync(helperFile(this.d.dataDir), 'utf8');
    } catch {
      return null;
    }
    try {
      return z.object({ key: z.string(), lasting: z.string().length(43), addresses: addressesShape }).parse(JSON.parse(text));
    } catch {
      throw new Error("link/helper.json in the data folder cannot be read. Make a new key for this machine in the main Quietus, put it in QUIETUS_JOIN, delete that file and start the helper again.");
    }
  }

  private save(): void {
    const file = helperFile(this.d.dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.new`, JSON.stringify({ key: hashOf(this.d.key.s), lasting: this.lasting, addresses: this.addresses }), { mode: 0o600, flush: true });
    fs.renameSync(`${file}.new`, file);
  }

  private learn(s: LinkState): void {
    if (!s.addresses.length || s.addresses.join() === this.addresses.join()) return;
    this.addresses = s.addresses;
    this.save();
  }

  /** Each change is one line; the same failure again is none. */
  private say(text: string): void {
    if (text !== this.said) console.log(`[quietus] link: ${text}`);
    this.said = text;
  }

  /** Connects, and again whenever the link ends, until close(). */
  async dial(): Promise<void> {
    let wait = Math.min(MAX_WAIT_MS, 1_000 * 2 ** Math.min(this.tries++, 10));
    const failed: string[] = [];
    // The key's own addresses stay as the last resort: a wrong new list must not lose the machine.
    for (const address of new Set([...this.addresses, ...this.d.key.a])) {
      if (this.closed) return;
      try {
        const s = await this.connect(address);
        const refused = await this.introduce(s);
        if (refused) {
          failed.push(`${address}: ${REFUSED[refused]}`);
          wait = REFUSED_WAIT_MS;
          break;
        }
        this.tries = 1;
        wait = 1_000;
        this.say('connected to the main Quietus');
        this.d.linked?.(true);
        await new Promise<void>((r) => (s.destroyed ? r() : s.once('close', () => r())));
        this.d.linked?.(false);
        this.say('the connection ended; trying again');
        break;
      } catch (e) {
        failed.push(`${address}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (failed.length) this.say(failed.join('; '));
    if (!this.closed) this.timer = setTimeout(() => void this.dial(), wait * (0.8 + Math.random() * 0.4));
  }

  private connect(address: string): Promise<tls.TLSSocket> {
    const u = new URL(`tcp://${address}`);
    return new Promise((resolve, reject) => {
      // No authority signed this certificate, so Node's own check says nothing. The fingerprint is the check: the
      // handshake proved that the other end holds the key to it, and nothing is sent before it is compared.
      const s = tls.connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || DEFAULT_PORT), rejectUnauthorized: false, minVersion: 'TLSv1.3', ALPNProtocols: ['h2'] });
      this.sock = s;
      const late = setTimeout(() => s.destroy(new Error('no answer')), CONNECT_MS);
      s.once('close', () => {
        clearTimeout(late);
        reject(new Error('the connection was closed'));
      });
      s.on('error', reject);
      s.once('secureConnect', () => {
        clearTimeout(late);
        if (s.getPeerX509Certificate()?.fingerprint256 !== this.d.key.f) {
          s.destroy();
          return reject(new Error('refused: this is not the main Quietus named in the key (a reverse proxy, or another machine at that address)'));
        }
        s.setNoDelay(true);
        resolve(s);
      });
    });
  }

  /** Says who this is. Null: let in, and the connection now carries requests. */
  private async introduce(s: tls.TLSSocket): Promise<Refusal | null> {
    const late = setTimeout(() => s.destroy(new Error('connected, but it did not answer')), ANSWER_MS);
    try {
      await writeLine(s, { machine: this.d.key.m, once: this.d.key.s, lasting: this.lasting, version: this.d.version });
      const a = answerShape.parse(JSON.parse(await readLine(s)));
      if (!a.ok) {
        s.destroy();
        return a.why;
      }
      this.learn(a);
      this.server.once('session', (session) => {
        this.links.set(session, { level: a.level, addresses: a.addresses });
        watch(session, ...(this.d.ping ?? []));
      });
      this.server.emit('connection', s);
      return null;
    } catch (e) {
      s.destroy();
      throw e instanceof z.ZodError || e instanceof SyntaxError ? new Error('it answered something this version does not know') : e;
    } finally {
      clearTimeout(late);
    }
  }

  /** The main one changed this machine's level or its own addresses. */
  private async hear(req: http2.Http2ServerRequest, res: http2.Http2ServerResponse): Promise<void> {
    const link = this.links.get(req.stream.session ?? this);
    let text = '';
    try {
      for await (const b of req) {
        text += String(b);
        if (text.length > 16_384) throw new Error('too long');
      }
      const next = stateShape.parse(JSON.parse(text));
      if (!link) throw new Error('no link');
      const level = link.level;
      Object.assign(link, next);
      this.learn(next);
      if (level !== next.level) this.d.changed();
      res.writeHead(200).end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.sock?.destroy();
  }
}
