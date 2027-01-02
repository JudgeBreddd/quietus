import http2 from 'node:http2';
import type net from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { setTimeout as wait } from 'node:timers/promises';
import tls from 'node:tls';
import type { MachineLevel, MachineView } from '../../shared/machine-levels.js';
import type { Strangers } from './door.js';
import { type Identity, identity } from './identity.js';
import type { MachineRow, MachineStore } from './machines.js';
import { helloShape, type LinkState, PING_DEAD_MS, PING_MS, readLine, type Refusal, Seldom, SESSION_WINDOW, STATE_PATH, STREAM_WINDOW, watch, writeKey, writeLine } from './wire.js';

/** The only headers that go down the link: no cookie, no login, no address of the person asking. */
const ASK_HEADERS = ['content-type', 'x-confirm-name', 'idempotency-key'];
/** The only headers a helper's answer keeps. */
const ANSWER_HEADERS = ['retry-after', 'cache-control'];
/** What a helper sends is data, never a page: anything else is offered as a file. */
const ANSWER_TYPES = ['application/json', 'text/plain', 'text/event-stream'];
const ACK_MS = 3_000;
/**
 * How long a read may wait for the first word of its answer, and when a link that stopped answering is given up. How long a
 * helper that said it goes may take, and how long its link must stay away before it counts as gone.
 */
export const TIMES = { answer: 30_000, ping: PING_MS, dead: PING_DEAD_MS, leave: 45_000, gone: 15_000 };
/** Lines a minute about one machine coming and going. */
const COMINGS = 6;

/** The main Quietus's end of the link: who is connected, and requests to them. */
export class LinkMain {
  private readonly live = new Map<string, http2.ClientHttp2Session>();
  private readonly seldom = new Seldom();
  private context: { id: Identity; server: tls.Server } | null = null;
  private opening: Promise<Identity> | null = null;
  /** When a machine joined while its link was still up, in the last minute. */
  private readonly pushed = new Map<string, number[]>();
  /** Set by index.ts: who is at the door and not let in yet. */
  joining: Pick<Strangers, 'release'> | null = null;
  /** Set by app.ts: a machine came or went. */
  changed: (id: string) => void = () => undefined;

  constructor(
    readonly store: MachineStore,
    private readonly dataDir: string,
    private readonly times = TIMES,
  ) {}

  /** Takes a TLS connection from the door; null while no machine was ever added. */
  readonly take = (): ((sock: net.Socket) => void) | null => {
    const { context } = this;
    return context ? (sock) => void context.server.emit('connection', sock) : null;
  };

  /** Makes or reads the certificate and starts answering helpers. Called at start when there are machines, else by the first key. */
  open(): Promise<Identity> {
    this.opening ??= identity(this.dataDir).then((id) => {
      const server = tls.createServer({ key: id.key, cert: id.cert, minVersion: 'TLSv1.3', ALPNProtocols: ['h2'], handshakeTimeout: 10_000 });
      server.on('secureConnection', (s) => void this.welcome(s));
      server.on('tlsClientError', () => this.seldom.say('tls', 'a connection that started as a helper broke off'));
      this.context = { id, server };
      return id;
    });
    this.opening.catch(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async welcome(s: tls.TLSSocket): Promise<void> {
    s.on('error', () => undefined);
    let line: string;
    try {
      line = await readLine(s);
    } catch {
      this.seldom.say('hello', 'a connection that started as a helper did not say who it is');
      return void s.destroy();
    }
    let hello: ReturnType<typeof helloShape.safeParse>;
    try {
      hello = helloShape.safeParse(JSON.parse(line));
    } catch {
      hello = helloShape.safeParse(null);
    }
    const may = (): MachineRow | Refusal => (hello.success ? this.store.join(hello.data) : 'unknown');
    let row = may();
    if (typeof row === 'string') {
      this.seldom.say(row, { used: 'a helper came with a key another machine already used', expired: 'a helper came with a key that has ended', unknown: 'a helper came without a key this Quietus knows' }[row]);
      // The door's time limit closes it when the other end does not.
      return void s.end(`${JSON.stringify({ ok: false, why: row })}\n`);
    }
    const told = JSON.stringify(this.stateOf(row));
    try {
      await writeLine(s, { ok: true, ...this.stateOf(row) });
    } catch {
      return void s.destroy();
    }
    // Asked again after the wait: the machine may have been removed, or got a new key. From here to the end nothing waits.
    row = may();
    if (typeof row === 'string' || s.destroyed) return void s.destroy();
    const { id, name } = row;
    this.joining?.release(s);
    const session = http2.connect('https://helper', { createConnection: () => s, settings: { enablePush: false, initialWindowSize: STREAM_WINDOW } });
    session.on('error', () => undefined);
    session.once('connect', () => session.setLocalWindowSize(SESSION_WINDOW));
    if (this.live.has(id)) this.pushedOff(id, name);
    this.live.get(id)?.destroy();
    this.live.set(id, session);
    session.once('close', () => {
      s.destroy();
      if (this.live.get(id) !== session) return;
      this.live.delete(id);
      this.store.seen(id);
      this.seldom.say(id, `${name} is off`, COMINGS);
      this.changed(id);
    });
    watch(session, this.times.ping, this.times.dead);
    this.seldom.say(id, `${name} is connected, version ${row.version || 'unknown'}`, COMINGS);
    this.changed(id);
    if (JSON.stringify(this.stateOf(row)) !== told) void this.tell(id);
  }

  /** One machine joins again only after its link ended. Again and again before that, and two of them share one key. */
  private pushedOff(id: string, name: string): void {
    const now = Date.now();
    const times = [...(this.pushed.get(id) ?? []).filter((at) => now - at < 60_000), now].slice(-3);
    this.pushed.set(id, times);
    if (times.length === 3) this.seldom.say(`twice ${id}`, `two machines use the key of ${name} and keep ending each other's connection. Add the second one as a machine of its own and put its new key in QUIETUS_JOIN there`);
  }

  private stateOf(row: MachineRow): LinkState {
    return { level: row.level, addresses: this.store.addresses() };
  }

  list(): MachineView[] {
    const now = Date.now();
    return this.store.list().map((m) => ({ ...m, state: this.live.has(m.id) ? 'connected' : m.joinedAt ? 'off' : now < Date.parse(m.keyUntil) ? 'waiting' : 'key-expired' }));
  }

  /** A new machine and its key. The key is in this answer only. */
  async add(name: string, level: MachineLevel): Promise<{ id: string; key: string }> {
    const { fingerprint } = await this.open();
    const { id, once } = this.store.add(name, level);
    return { id, key: writeKey({ a: this.store.addresses(), m: id, s: once, f: fingerprint }) };
  }

  /** A new key for a machine whose helper lost its data. Its old lasting key and its link end now. */
  async renew(id: string): Promise<string> {
    const { fingerprint } = await this.open();
    const once = this.store.renew(id);
    this.live.get(id)?.destroy();
    return writeKey({ a: this.store.addresses(), m: id, s: once, f: fingerprint });
  }

  /** Forgets a machine. Nothing happens there, except that its helper is not let in any more. */
  remove(id: string): void {
    this.store.remove(id);
    this.live.get(id)?.destroy();
    this.changed(id);
  }

  /** True once the link of a helper that removes itself is gone and stays away. A helper that only lost it dials again after about a second,
   * and then after up to 30, so one that is away longer than `gone` while its removal failed is taken for gone as well. */
  async left(id: string): Promise<boolean> {
    const end = Date.now() + this.times.leave;
    for (let since = 0; Date.now() < end; await wait(100)) {
      if (this.live.has(id)) since = 0;
      else if (Date.now() - (since ||= Date.now()) >= this.times.gone) return true;
    }
    return false;
  }

  async change(id: string, patch: { name?: string; level?: MachineLevel }): Promise<void> {
    this.store.change(id, patch);
    this.changed(id);
    if (patch.level !== undefined) await this.tell(id);
  }

  async setAddresses(list: string[]): Promise<void> {
    this.store.setAddresses(list);
    await Promise.all([...this.live.keys()].map((id) => this.tell(id)));
  }

  /** The helper hears its new level before this returns. One that does not answer is cut off and hears it when it joins again. */
  private async tell(id: string): Promise<void> {
    const [session, row] = [this.live.get(id), this.store.get(id)];
    if (!session || !row) return;
    try {
      const res = await this.send(session, 'POST', STATE_PATH, { 'content-type': 'application/json' }, JSON.stringify(this.stateOf(row)), AbortSignal.timeout(ACK_MS));
      if (res.status !== 200) throw new Error('refused');
      await res.body?.cancel();
    } catch {
      session.destroy();
    }
  }

  /** A request of the signed-in owner, to the app of one machine. `path` starts with /api/. */
  async pass(id: string, req: Request, path: string): Promise<Response> {
    const row = this.store.get(id);
    if (!row) return Response.json({ error: 'machine-not-found' }, { status: 404 });
    const session = this.live.get(id);
    if (!session) return Response.json({ error: 'machine-off', message: `${row.name} is not connected.`, lastSeenAt: row.lastSeenAt }, { status: 503 });
    const headers = Object.fromEntries(ASK_HEADERS.flatMap((h) => (req.headers.has(h) ? [[h, req.headers.get(h) ?? '']] : [])));
    let res: Response;
    // Only a read: an action may take long, and what came of it must be known. A stream that began has no limit.
    const late = new AbortController();
    const timer = req.method === 'GET' ? setTimeout(() => late.abort(), this.times.answer) : undefined;
    try {
      res = await this.send(session, req.method, path, headers, req.body, AbortSignal.any([req.signal, late.signal]));
    } catch {
      if (late.signal.aborted) return Response.json({ error: 'machine-slow', message: `${row.name} is connected but did not answer in time.` }, { status: 504 });
      return Response.json({ error: 'link-failed', message: `The link to ${row.name} broke before it answered. What you asked may still have been done there.` }, { status: 502 });
    } finally {
      clearTimeout(timer);
    }
    // A 401 would sign the owner out of this Quietus, and a redirect would lead the browser away.
    if (res.status !== 401 && !(res.status >= 300 && res.status < 400 && res.status !== 304)) return res;
    await res.body?.cancel();
    return Response.json({ error: 'machine-refused', message: `${row.name} refused this.` }, { status: 502 });
  }

  /** The answer's body is a stream; a reader that goes away stops it at its source. */
  private send(session: http2.ClientHttp2Session, method: string, path: string, headers: Record<string, string>, body: ReadableStream | string | null, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
      const st = session.request({ ...headers, ':method': method, ':path': path }, { endStream: body === null, signal });
      st.on('error', reject);
      st.once('close', () => reject(new Error('closed before an answer')));
      st.once('response', (h) => {
        const status = Number(h[':status']);
        const type = String(h['content-type'] ?? '');
        const known = ANSWER_TYPES.includes(type.split(';')[0]!.trim().toLowerCase());
        const out = new Headers({ 'content-type': known ? type : 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" });
        for (const k of ANSWER_HEADERS) if (typeof h[k] === 'string') out.set(k, h[k]);
        const empty = status === 204 || status === 304 || method === 'HEAD';
        if (empty) st.resume();
        // Node's own web stream type and the global one differ only in name.
        resolve(new Response(empty ? null : (Readable.toWeb(st) as ReadableStream), { status, headers: out }));
      });
      if (typeof body === 'string') st.end(body);
      else if (body) pipeline(Readable.fromWeb(body as WebStream), st).catch(() => st.destroy());
    });
  }

  /** Ends every link; a test uses it, and a stop does not need it. */
  close(): void {
    for (const s of this.live.values()) s.destroy();
  }
}
