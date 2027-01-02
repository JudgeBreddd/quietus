import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import tls from 'node:tls';
import { createAdaptorServer } from '@hono/node-server';
import { door, type DoorLimits } from '../src/server/link/door.js';
import { type HelperDeps, joinKey, LinkHelper } from '../src/server/link/helper.js';
import { identity } from '../src/server/link/identity.js';
import { KEY_HOURS, MachineStore } from '../src/server/link/machines.js';
import { LinkMain, TIMES } from '../src/server/link/main.js';
import { type Hello, newSecret, readKey, readLine, STATE_PATH, writeKey, writeLine } from '../src/server/link/wire.js';
import type { DockerApi } from '../src/server/docker.js';
import type { MachinesResponse } from '../src/shared/api.js';
import type { MachineLevel } from '../src/shared/machine-levels.js';
import { tmpDir } from './helpers/tmp.js';
import { wholeApp } from './helpers/whole-app.js';

const HOUR = 3600_000;

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) assert.fail(`never happened: ${what}`);
    await wait(20);
  }
}

/** Everything this process writes to its log while the test runs. */
function logged(t: TestContext): string[] {
  const lines: string[] = [];
  for (const m of ['log', 'warn', 'error', 'info'] as const) t.mock.method(console, m, (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  return lines;
}

/** A main Quietus on a real port, with its owner signed in. */
async function mainOne(t: TestContext, opts: { before?: (dir: string) => void; limits?: DoorLimits; http?: { headersTimeout: number; requestTimeout: number; connectionsCheckingInterval: number }; times?: Partial<typeof TIMES> } = {}) {
  const whole = wholeApp(t, {}, '', 'app', { ...TIMES, ...opts.times });
  opts.before?.(whole.dir);
  whole.db.createAdminUserIfEmpty('owner', 'x');
  const cookie = `quietus_session=${whole.db.createSession('owner')}`;
  let link = whole.link;
  const screen = createAdaptorServer({ fetch: whole.built.app.fetch, ...(opts.http ? { serverOptions: opts.http } : {}) }) as net.Server;
  const open = door(screen, () => link.take(), opts.limits);
  link.joining = open.joining;
  const listen = (port: number) => new Promise<void>((r) => screen.listen(port, '127.0.0.1', () => r()));
  await listen(0);
  const { port } = screen.address() as net.AddressInfo;
  t.after(() => {
    link.close();
    screen.close();
  });
  const ask = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}${url}`, { method, redirect: 'manual', headers: { Cookie: cookie, Connection: 'close', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
  assert.equal((await ask('PUT', '/api/machines/addresses', { addresses: [`127.0.0.1:${port}`] })).status, 200);
  const list = async () => (await (await ask('GET', '/api/machines')).json()) as MachinesResponse;
  return {
    ...whole,
    port,
    ask,
    list,
    door: () => open,
    add: async (name: string, level: MachineLevel = 'everything') => {
      const res = await ask('POST', '/api/machines', { name, level });
      assert.equal(res.status, 201);
      return (await res.json()) as { id: string; key: string };
    },
    // Of the link that runs now: after a restart the app above still holds the one from before.
    stateOf: async (id: string) => link.list().find((m) => m.id === id)?.state,
    /** The process goes away and another one starts on the same data and port. */
    restart: async () => {
      screen.close();
      link.close();
      link = new LinkMain(new MachineStore(whole.db.sqlite), whole.dir);
      await link.open();
      link.joining = open.joining;
      await listen(port);
    },
  };
}

/** A helper with a real app, or with `fetch` as its app. */
function helperOn(t: TestContext, key: string, o: { dataDir?: string; fetch?: HelperDeps['fetch']; stack?: string; ping?: [number, number]; docker?: Partial<DockerApi>; linked?: (on: boolean) => void } = {}) {
  const whole = o.fetch ? null : wholeApp(t, { helper: true }, '', o.stack, undefined, o.docker);
  const dataDir = o.dataDir ?? whole?.dir ?? tmpDir(t, 'quietus-helper-');
  const parsed = joinKey({ QUIETUS_JOIN: key }, dataDir);
  assert.ok(parsed);
  const helper = new LinkHelper({ key: parsed, dataDir, version: '0.4.0', fetch: o.fetch ?? ((r) => whole!.built.app.fetch(r)), changed: () => whole?.events.broadcast('state', {}), ...(o.ping ? { ping: o.ping } : {}), ...(o.linked ? { linked: o.linked } : {}) });
  t.after(() => helper.close());
  void helper.dial();
  return { helper, dataDir, db: whole?.db, whole };
}

const hello = (key: string, lasting = newSecret()): Hello => {
  const k = readKey(key)!;
  return { machine: k.m, once: k.s, lasting, version: '0.4.0' };
};

/** Connects as a helper would and sends `text`; gives back what came. */
function raw(port: number, text: string | Buffer, alpn = ['h2']): Promise<string> {
  return new Promise((resolve) => {
    let got = '';
    const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: alpn }, () => s.write(text));
    s.on('data', (b: Buffer) => (got += b.toString('utf8')));
    s.on('error', () => undefined);
    s.once('close', () => resolve(got));
    void wait(15_000, undefined, { ref: false }).then(() => resolve(`${got} STILL OPEN`));
  });
}

/** A helper that is let in and then does with the link what the test says. */
async function oddHelper(t: TestContext, port: number, key: string, then: (s: tls.TLSSocket) => void): Promise<tls.TLSSocket> {
  const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: ['h2'] });
  t.after(() => void s.destroy());
  s.on('error', () => undefined);
  await new Promise<void>((r) => s.once('secureConnect', () => r()));
  await writeLine(s, hello(key));
  assert.match(await readLine(s), /^\{"ok":true/);
  then(s);
  return s;
}

/** True when `s` closed within `ms`. */
const closes = (s: net.Socket, ms: number): Promise<boolean> => (s.destroyed ? Promise.resolve(true) : Promise.race([new Promise<boolean>((r) => s.once('close', () => r(true))), wait(ms).then(() => false)]));

describe('the key', () => {
  it('joins one machine; the lasting key works after a restart of either side, a day later, with the old key still there', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('attic');
    assert.equal(await m.stateOf(id), 'waiting');
    const first = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    assert.equal((await m.ask('GET', `/api/m/${id}/api`)).status, 403, 'an address the helper does not know');
    const { stacks } = (await (await m.ask('GET', `/api/m/${id}/stacks`)).json()) as { stacks: Array<{ name: string }> };
    assert.deepEqual(stacks.map((s) => s.name), ['app']);

    first.helper.close();
    await until('it is off', async () => (await m.stateOf(id)) === 'off');
    m.db.sqlite.prepare('UPDATE machines SET once_until = 1').run();
    helperOn(t, key, { dataDir: first.dataDir });
    await until('it is back', async () => (await m.stateOf(id)) === 'connected');
    await m.restart();
    await until('it finds the restarted main one', async () => (await m.stateOf(id)) === 'connected');
  });

  it('the helper notes that its link stands only once it was let in, and that it ended', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('attic');
    const said: boolean[] = [];
    helperOn(t, key, { linked: (on) => void said.push(on) });
    await until('the helper notes it', async () => (await m.stateOf(id)) === 'connected' && said.length === 1);
    assert.deepEqual(said, [true]);
    m.link.close();
    await until('the helper notes the end', () => said.length > 1);
    assert.deepEqual(said, [true, false]);
  });
  it('of two machines that use one key at the same moment, one joins and the other is told why', async (t) => {
    const log = logged(t);
    const m = await mainOne(t);
    const { id, key } = await m.add('twins');
    const seen: string[] = [];
    for (const who of ['a', 'b'])
      helperOn(t, key, {
        fetch: () => {
          seen.push(who);
          return Response.json({ who });
        },
      });
    await until('one is refused', () => log.some((l) => /already used by another machine, or this machine lost its data folder.*make a new key/.test(l)));
    await until('the other joined', async () => (await m.stateOf(id)) === 'connected');
    for (let i = 0; i < 3; i++) assert.equal((await m.ask('GET', `/api/m/${id}/stacks`)).status, 200);
    assert.equal(new Set(seen).size, 1);
  });

  it('ends after 24 hours by the clock of the main one, and can be joined again when only the answer got lost', (t) => {
    const { link } = wholeApp(t, {});
    const now = Date.now();
    const made = (name: string) => {
      const { id, once } = link.store.add(name, 'watch', now);
      return { machine: id, once, lasting: newSecret(), version: '1' };
    };
    const late = made('late');
    assert.equal(link.store.join(late, now + KEY_HOURS * HOUR), 'expired');
    assert.equal(KEY_HOURS, 24);
    const ok = made('ok');
    assert.equal(typeof link.store.join(ok, now + 24 * HOUR - 1), 'object');
    assert.equal(typeof link.store.join(ok, now + 9000 * HOUR), 'object', 'the same pair again');
    assert.equal(link.store.join({ ...ok, lasting: newSecret() }, now), 'used');
    assert.equal(link.store.join({ ...ok, lasting: newSecret(), once: newSecret() }, now), 'unknown');
    assert.equal(link.store.join({ ...made('wrong'), once: newSecret() }, now), 'unknown');
    assert.equal(link.store.join({ ...ok, machine: 'f'.repeat(32) }, now), 'unknown');
  });

  it('a helper that lost its data cannot come back with the used key; a new key lets it in and ends the old one', async (t) => {
    const log = logged(t);
    const m = await mainOne(t);
    const { id, key } = await m.add('lost');
    const before = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    before.helper.close();
    await until('it is off', async () => (await m.stateOf(id)) === 'off');
    const empty = helperOn(t, key);
    await until('it is refused', () => log.some((l) => l.includes('lost its data folder')));
    empty.helper.close();
    const { key: next } = (await (await m.ask('POST', `/api/machines/${id}/key`)).json()) as { key: string };
    helperOn(t, next, { dataDir: empty.dataDir });
    await until('the new key joins', async () => (await m.stateOf(id)) === 'connected');
    assert.match(await raw(m.port, `${JSON.stringify(hello(key))}\n`), /"ok":false/);
  });

  it('removing a machine ends its open link, a running answer and its lasting key at once', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('gone');
    const h = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const events = (await m.ask('GET', `/api/m/${id}/events`)).body!.getReader();
    assert.match(new TextDecoder().decode((await events.read()).value), /connected/, 'a stream comes through as it is written');
    assert.equal((await m.ask('DELETE', `/api/machines/${id}`)).status, 200);
    await assert.rejects(async () => {
      while (!(await events.read()).done);
      throw new Error('ended');
    });
    assert.equal((await m.ask('GET', `/api/m/${id}/stacks`)).status, 404);
    const { lasting } = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'link', 'helper.json'), 'utf8')) as { lasting: string };
    assert.equal(await raw(m.port, `${JSON.stringify(hello(key, lasting))}\n`), '{"ok":false,"why":"unknown"}\n');
  });
});

describe('between the yes and the link', () => {
  it('a new key ends the link that is up, and the old key does not bring it back', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('renewed');
    const s = await oddHelper(t, m.port, key, (sock) => sock.resume());
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    assert.equal((await m.ask('POST', `/api/machines/${id}/key`)).status, 200);
    assert.ok(await closes(s, 1_000));
    assert.notEqual(await m.stateOf(id), 'connected');
    assert.match(await raw(m.port, `${JSON.stringify(hello(key))}\n`), /"ok":false/);
  });

  for (const what of ['remove', 'renew'] as const)
    it(`a machine that was ${what === 'remove' ? 'removed' : 'given a new key'} in that moment is not let in`, async (t) => {
      const m = await mainOne(t);
      const { id, key } = await m.add('brief');
      const { store } = m.link;
      const join = store.join.bind(store);
      let asked = 0;
      t.mock.method(store, 'join', (h: Hello) => {
        const row = join(h);
        // After the first answer, while the yes is being written.
        if (asked++ === 0) queueMicrotask(() => void store[what](id));
        return row;
      });
      const s = await oddHelper(t, m.port, key, (sock) => sock.resume());
      assert.ok(await closes(s, 2_000));
      assert.equal(asked, 2);
      assert.notEqual(await m.stateOf(id), 'connected');
    });
});

describe('two machines with one key', () => {
  it('are said to be so, once, and do not fill the log', async (t) => {
    const log = logged(t);
    const m = await mainOne(t);
    const { id, key } = await m.add('twin');
    const first = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const copy = tmpDir(t, 'quietus-copied-');
    fs.cpSync(path.join(first.dataDir, 'link'), path.join(copy, 'link'), { recursive: true });
    helperOn(t, key, { dataDir: copy, fetch: () => Response.json({}) });
    const said = () => log.filter((l) => l.includes('two machines use the key of twin'));
    await until('it is said', () => said().length > 0, 15_000);
    await wait(4_000);
    assert.equal(said().length, 1);
    assert.ok(log.filter((l) => /twin is (connected|off)/.test(l)).length <= 6);
  });
});

describe('the certificate', () => {
  it('a helper tells an impostor nothing', async (t) => {
    const log = logged(t);
    const other = await identity(tmpDir(t, 'quietus-impostor-'));
    let heard = 0;
    let met = false;
    const impostor = tls.createServer({ key: other.key, cert: other.cert, ALPNProtocols: ['h2'] }, (s) => {
      s.on('data', (b: Buffer) => (heard += b.length)).on('error', () => undefined);
    });
    impostor.on('connection', () => (met = true));
    await new Promise<void>((r) => impostor.listen(0, '127.0.0.1', () => r()));
    t.after(() => impostor.close());
    const m = await mainOne(t);
    const { id, key } = await m.add('careful');
    const k = readKey(key)!;
    // The impostor's address comes first, the real one second.
    helperOn(t, writeKey({ ...k, a: [`127.0.0.1:${(impostor.address() as net.AddressInfo).port}`, ...k.a] }));
    await until('it joins the real one', async () => (await m.stateOf(id)) === 'connected');
    assert.ok(met);
    assert.equal(heard, 0);
    assert.ok(!log.some((l) => l.includes(k.s)));
  });

  it('one whose last day has passed still works: only its fingerprint counts', async (t) => {
    const m = await mainOne(t, {
      before: (dir) => {
        const home = path.join(dir, 'link', 'identity');
        fs.mkdirSync(home, { recursive: true });
        const at = (f: string) => path.join(home, f);
        fs.writeFileSync(at('ca.cnf'), `[ca]\ndefault_ca = d\n[d]\nnew_certs_dir = ${home}\ndatabase = ${at('index')}\nserial = ${at('serial')}\ndefault_md = sha256\npolicy = p\n[p]\ncommonName = supplied\n`);
        fs.writeFileSync(at('index'), '');
        fs.writeFileSync(at('serial'), '01');
        execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=quietus', '-keyout', at('key.pem'), '-out', at('csr')], { stdio: 'ignore' });
        execFileSync('openssl', ['ca', '-batch', '-selfsign', '-notext', '-config', at('ca.cnf'), '-keyfile', at('key.pem'), '-in', at('csr'), '-out', at('cert.pem'), '-startdate', '20200101000000Z', '-enddate', '20210101000000Z'], { stdio: 'ignore' });
      },
    });
    const { id, key } = await m.add('late');
    const { cert } = await identity(m.dir);
    assert.ok(Date.parse(new crypto.X509Certificate(cert).validTo) < Date.now());
    helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
  });

  it('is made once, for 100 years, and only its owner can read its key', async (t) => {
    const dir = tmpDir(t, 'quietus-identity-');
    const [a, b] = [await identity(dir), await identity(dir)];
    assert.equal(a.fingerprint, b.fingerprint);
    assert.ok(Date.parse(new crypto.X509Certificate(a.cert).validTo) > Date.now() + 99 * 365 * 24 * HOUR);
    assert.equal(fs.statSync(path.join(dir, 'link', 'identity', 'key.pem')).mode & 0o077, 0);
  });
});

describe('levels and machines over the link', () => {
  it('a lower level holds from the moment the change is answered', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('levelled');
    const h = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const pin = (ref: string) => m.ask('POST', `/api/m/${id}/images/pin`, { ref, pinned: true });
    assert.equal((await pin('a:1')).status, 200);
    assert.equal((await m.ask('PATCH', `/api/machines/${id}`, { level: 'watch' })).status, 200);
    const no = await pin('b:1');
    assert.equal(no.status, 403);
    assert.match(await no.text(), /Only watch.*Everyday work/);
    assert.deepEqual(h.db?.getSettings().pinnedImages, ['a:1']);
    assert.equal((await m.ask('GET', `/api/m/${id}/stacks`)).status, 200);
  });

  it('a helper that does not take its new level is cut off before the change is answered', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('deaf');
    const s = await oddHelper(t, m.port, key, (sock) => {
      const server = http2.createServer((req, res) => void res.writeHead(req.url === STATE_PATH ? 400 : 200).end());
      server.on('sessionError', () => undefined);
      server.emit('connection', sock);
    });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    assert.equal((await m.ask('PATCH', `/api/machines/${id}`, { level: 'watch' })).status, 200);
    assert.ok(await closes(s, 1_000));
    assert.equal(await m.stateOf(id), 'off');
  });

  it('a read that gets no answer ends with a 504; an action waits, a stream that began goes on, and the main one works', { timeout: 10_000 }, async (t) => {
    assert.equal(TIMES.answer, 30_000);
    const m = await mainOne(t, { times: { answer: 500, ping: 5_000, dead: 15_000 } });
    const { id, key } = await m.add('slow');
    helperOn(t, key, {
      fetch: async (r) => {
        const p = new URL(r.url).pathname;
        if (p === '/api/never') return new Promise<Response>(() => undefined);
        if (p === '/api/stream') return new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('one ')), void wait(1_200).then(() => (c.enqueue(new TextEncoder().encode('two')), c.close()))) }), { headers: { 'Content-Type': 'text/plain' } });
        await wait(1_200);
        return Response.json({ done: true });
      },
    });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const [never, action, stream, own] = await Promise.all([m.ask('GET', `/api/m/${id}/never`), m.ask('POST', `/api/m/${id}/act`, {}), m.ask('GET', `/api/m/${id}/stream`).then((r) => r.text()), m.ask('GET', '/api/health')]);
    assert.equal(never.status, 504);
    assert.deepEqual(await never.json(), { error: 'machine-slow', message: 'slow is connected but did not answer in time.' });
    assert.deepEqual(await action.json(), { done: true });
    assert.equal(stream, 'one two');
    assert.equal(own.status, 200);
  });

  it('a link whose other end stopped answering is given up, by either end', async (t) => {
    const m = await mainOne(t, { times: { answer: 30_000, ping: 50, dead: 300 } });
    const { id, key } = await m.add('unplugged');
    const s = await oddHelper(t, m.port, key, (sock) => sock.resume());
    assert.ok(await closes(s, 3_000), 'the main one ends it');
    assert.equal(await m.stateOf(id), 'off');

    const silent = await identity(tmpDir(t, 'quietus-silent-'));
    let ended = false;
    const main = tls.createServer({ key: silent.key, cert: silent.cert, ALPNProtocols: ['h2'] }, (sock) => {
      sock.on('error', () => undefined).once('close', () => (ended = true));
      void readLine(sock).then(async () => {
        await writeLine(sock, { ok: true, level: 'watch', addresses: [] });
        sock.resume();
      });
    });
    await new Promise<void>((r) => main.listen(0, '127.0.0.1', () => r()));
    t.after(() => main.close());
    helperOn(t, writeKey({ ...readKey(key)!, a: [`127.0.0.1:${(main.address() as net.AddressInfo).port}`], f: silent.fingerprint }), { fetch: () => Response.json({}), ping: [50, 300] });
    await until('the helper ends it', () => ended, 4_000);
  });

  it('a helper answers nothing but /api/', async (t) => {
    const m = await mainOne(t);
    m.link.changed = () => undefined; // the main one's own first look at a new machine
    const { id, key } = await m.add('narrow');
    const reached: string[] = [];
    helperOn(t, key, { fetch: (r) => (reached.push(new URL(r.url).pathname), Response.json({})) });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    for (const p of ['/', '/assets/x.js', '/apix', '/__link/other']) assert.equal((await m.link.pass(id, new Request('http://main/'), p)).status, 404, p);
    assert.equal((await m.link.pass(id, new Request('http://main/'), '/api/x')).status, 200);
    assert.deepEqual(reached, ['/api/x']);
  });

  it('one machine is never reached through the address of another, whatever is in it', async (t) => {
    const m = await mainOne(t);
    m.link.changed = () => undefined; // the main one's own first look at a new machine
    const [a, b] = [await m.add('a'), await m.add('b')];
    const reached: string[] = [];
    for (const [who, k] of [['a', a.key], ['b', b.key]] as const)
      helperOn(t, k, {
        fetch: (r) => {
          reached.push(`${who} ${new URL(r.url).pathname}`);
          return Response.json({ who });
        },
      });
    await until('both join', async () => (await m.stateOf(a.id)) === 'connected' && (await m.stateOf(b.id)) === 'connected');
    // fetch tidies an address before it sends it, so these go out as they are.
    const send = (p: string) =>
      new Promise<number>((resolve) => {
        const s = net.connect(m.port, '127.0.0.1', () => s.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nCookie: quietus_session=${m.db.createSession('owner')}\r\nConnection: close\r\n\r\n`));
        let text = '';
        s.on('data', (d: Buffer) => (text += d.toString('utf8')));
        s.once('close', () => resolve(Number(text.split(' ')[1])));
      });
    for (const p of [`/api/m/${a.id}/../${b.id}/stacks`, `/api/m/${a.id}/%2e%2e/${b.id}/stacks`, `/api/m/${a.id}/..%2f${b.id}/stacks`, '/api/m/a/stacks', `/api/m/${'0'.repeat(32)}/stacks`, '/api/m/../../etc/passwd', `/api/m/${a.id.toUpperCase()}/stacks`]) {
      const before = reached.length;
      const status = await send(p);
      const who = reached.slice(before);
      assert.ok(who.every((w) => w.startsWith(p.startsWith(`/api/m/${a.id}/../`) || p.includes('%2e%2e') ? 'b ' : 'a ')), `${p} reached ${who.join()}`);
      // The one that climbs out of /api altogether gets the screen's page, as any unknown address does.
      if (!p.startsWith(`/api/m/${a.id}`)) assert.ok(status === 404 || p.includes('passwd'), p);
    }
    assert.ok(reached.every((r) => / \/api\//.test(r)), 'nothing but /api/ goes down the link');
  });

  it('only the three headers go down, and a helper answers with data, never a page, a cookie, a redirect or a sign-out', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('hostile');
    let asked: Record<string, string> = {};
    helperOn(t, key, {
      fetch: (r) => {
        asked = Object.fromEntries(r.headers);
        const p = new URL(r.url).pathname;
        if (p === '/api/redirect') return new Response(null, { status: 302, headers: { Location: 'https://example.invalid' } });
        if (p === '/api/signout') return new Response('{}', { status: 401 });
        return new Response('<script>1</script>', { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'quietus_session=x', 'Access-Control-Allow-Origin': '*', 'Clear-Site-Data': '"*"' } });
      },
    });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const res = await m.ask('GET', `/api/m/${id}/page`, undefined, { Authorization: 'Bearer secret', 'X-Confirm-Name': 'app', 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    for (const h of ['set-cookie', 'access-control-allow-origin', 'clear-site-data']) assert.equal(res.headers.get(h), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.deepEqual(Object.keys(asked).filter((k) => !k.startsWith(':') && k !== 'host').sort(), ['content-type', 'x-confirm-name']);
    for (const p of ['redirect', 'signout']) assert.equal((await m.ask('GET', `/api/m/${id}/${p}`)).status, 502, p);
  });

  it('carries a large body whole in both directions while other requests go on, and stops at the source when the reader leaves', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('big');
    const big = crypto.randomBytes(8 * 1024 * 1024);
    const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
    let stopped = false;
    helperOn(t, key, {
      fetch: async (r) => {
        const p = new URL(r.url).pathname;
        if (p === '/api/up') return Response.json({ sha: sha(new Uint8Array(await r.arrayBuffer())) });
        if (p === '/api/down') return new Response(big, { headers: { 'Content-Type': 'application/octet-stream' } });
        if (p === '/api/endless')
          return new Response(new ReadableStream({ pull: (c) => wait(5).then(() => c.enqueue(new Uint8Array(1000))), cancel: () => void (stopped = true) }), { headers: { 'Content-Type': 'text/plain' } });
        return Response.json({ ok: true });
      },
    });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const text = JSON.stringify({ data: big.toString('base64') });
    const [down, up, ...small] = await Promise.all([m.ask('GET', `/api/m/${id}/down`), m.ask('POST', `/api/m/${id}/up`, JSON.parse(text)), ...Array.from({ length: 10 }, () => m.ask('GET', `/api/m/${id}/small`))]);
    assert.equal(sha(new Uint8Array(await down.arrayBuffer())), sha(big));
    assert.equal(((await up.json()) as { sha: string }).sha, sha(Buffer.from(text)));
    assert.ok(small.every((r) => r.status === 200));
    const leave = new AbortController();
    const endless = await m.ask('GET', `/api/m/${id}/endless`, undefined, {}, leave.signal);
    await endless.body!.getReader().read();
    leave.abort();
    await until('the source stopped', () => stopped);
  });

  it('a machine that is off says so, with when it was last there', async (t) => {
    const m = await mainOne(t);
    const { id } = await m.add('never');
    const res = await m.ask('GET', `/api/m/${id}/stacks`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'machine-off', message: 'never is not connected.', lastSeenAt: null });
  });
});

describe('the list of machines', () => {
  it('refuses what it should, in words', async (t) => {
    const m = await mainOne(t);
    await m.add('attic');
    for (const [method, url, body, status] of [
      ['POST', '/api/machines', { name: ' ATTIC ' }, 409],
      ['POST', '/api/machines', { name: '' }, 400],
      ['POST', '/api/machines', { name: 'x', level: 'root' }, 400],
      ['POST', '/api/machines', { name: 'x', once_hash: 'y' }, 400],
      ['PUT', '/api/machines/addresses', { addresses: ['https://quietus.example.com'] }, 400],
      ['PUT', '/api/machines/addresses', { addresses: [] }, 400],
      ['PATCH', `/api/machines/${'0'.repeat(32)}`, { level: 'watch' }, 404],
      ['POST', '/api/machines/nope/key', {}, 404],
      ['DELETE', '/api/machines/nope', undefined, 404],
    ] as const)
      assert.equal((await m.ask(method, url, body)).status, status, `${method} ${url} ${JSON.stringify(body)}`);
  });

  it('a new list of addresses reaches the helper, which keeps it', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('mover');
    const h = helperOn(t, key);
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const addresses = ['quietus.example.invalid:9000', `127.0.0.1:${m.port}`];
    assert.equal((await m.ask('PUT', '/api/machines/addresses', { addresses })).status, 200);
    assert.deepEqual((JSON.parse(fs.readFileSync(path.join(h.dataDir, 'link', 'helper.json'), 'utf8')) as { addresses: string[] }).addresses, addresses);
  });
});

it('no key, in any form, is in a log, the work log, the database or an answer after the first', async (t) => {
  const log = logged(t);
  const m = await mainOne(t);
  const { id, key } = await m.add('secretive');
  const h = helperOn(t, key);
  await until('it joins', async () => (await m.stateOf(id)) === 'connected');
  const { lasting } = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'link', 'helper.json'), 'utf8')) as { lasting: string };
  // A second machine with the same key, a broken first line with the key in it, and a key that was cut short.
  helperOn(t, key);
  await raw(m.port, `{"machine":"${key}\n`);
  assert.throws(() => joinKey({ QUIETUS_JOIN: key.slice(0, -9) }, h.dataDir), (e: Error) => !e.message.includes(key.slice(0, 20)));
  await until('the second is refused', () => log.some((l) => l.includes('already used')));
  const rows = (db: typeof m.db) => (db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((x) => JSON.stringify(db.sqlite.prepare(`SELECT * FROM "${x.name}"`).all())).join();
  const everywhere = [log.join('\n'), rows(m.db), rows(h.db!), JSON.stringify(await m.list()), await (await m.ask('GET', '/api/config/export')).text()].join('\n');
  for (const s of [key, readKey(key)!.s, lasting]) assert.ok(!everywhere.includes(s));
  assert.ok(!JSON.stringify(await m.list()).includes('hash'));
  assert.equal(fs.statSync(path.join(h.dataDir, 'link', 'helper.json')).mode & 0o077, 0);
});

describe('QUIETUS_JOIN', () => {
  it('unset is a main Quietus; empty, or anything that is not a whole key, refuses to start and says why', (t) => {
    const dir = tmpDir(t, 'quietus-env-');
    assert.equal(joinKey({}, dir), null);
    for (const empty of ['', '  ', '\n']) assert.throws(() => joinKey({ QUIETUS_JOIN: empty }, dir), /set but empty, so Quietus does not start/);
    for (const bad of ['x', 'eyJ2IjoxfQ', Buffer.from('{"v":2}').toString('base64url')]) assert.throws(() => joinKey({ QUIETUS_JOIN: bad }, dir), /not a whole key/);
  });

  it("without it, a helper's data folder does not open as a new main Quietus", (t) => {
    const dir = tmpDir(t, 'quietus-env-');
    fs.mkdirSync(path.join(dir, 'link'));
    fs.writeFileSync(path.join(dir, 'link', 'helper.json'), '{}');
    assert.throws(() => joinKey({}, dir), /belongs to a helper/);
  });
});

describe('the shared port', () => {
  const limits: DoorLimits = { silent: [3, 400], joining: [3, 400] };
  const quick = async (m: Awaited<ReturnType<typeof mainOne>>) => {
    const t0 = Date.now();
    assert.equal((await m.ask('GET', '/api/health')).status, 200);
    return Date.now() - t0;
  };
  const closedAfter = (s: net.Socket) => {
    const t0 = Date.now();
    s.on('error', () => undefined).resume();
    return Promise.race([new Promise<number>((r) => s.once('close', () => r(Date.now() - t0))), wait(15_000, 15_000, { ref: false })]);
  };

  it('silent connections are few and short, and the screen stays quick beside them', async (t) => {
    const m = await mainOne(t, { limits });
    await m.add('any');
    const all = Array.from({ length: 6 }, () => net.connect(m.port, '127.0.0.1')).map(closedAfter);
    await until('only the allowed ones are held', () => m.door().silent.size === 3);
    assert.ok((await quick(m)) < 200);
    assert.ok((await Promise.all(all)).every((ms) => ms < 1500));
    await until('none is left', () => m.door().silent.size === 0);
  });

  it('a connection that starts as a helper and stops, sends rubbish or sends too much is closed', async (t) => {
    const log = logged(t);
    const m = await mainOne(t, { limits });
    const { id, key } = await m.add('real');
    const stuck = Array.from({ length: 6 }, () => net.connect(m.port, '127.0.0.1', function (this: net.Socket) {
      this.write(Buffer.from([0x16]));
    })).map(closedAfter);
    await until('only the allowed ones are held', () => m.door().joining.size === 3);
    assert.ok((await quick(m)) < 200);
    assert.ok((await Promise.all(stuck)).every((ms) => ms < 1500));
    const t0 = Date.now();
    const answers = await Promise.all([raw(m.port, 'x'.repeat(100_000)), raw(m.port, '{"machine":1}\n'), raw(m.port, 'not json\n'), raw(m.port, 'never ends'), raw(m.port, 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')]);
    assert.ok(Date.now() - t0 < 2000);
    assert.ok(answers.every((a) => a === '' || a === '{"ok":false,"why":"unknown"}\n'));
    await until('none is left', () => m.door().joining.size === 0);
    assert.ok(log.filter((l) => l.includes('link:')).length <= 4, 'such connections must not fill the log');
    helperOn(t, key);
    await until('a real helper still joins', async () => (await m.stateOf(id)) === 'connected');
    await wait(600);
    assert.equal(await m.stateOf(id), 'connected', 'the limit for strangers does not reach one that joined');
  });

  it('a first line over 4 KB is not read to its end', async (t) => {
    const m = await mainOne(t);
    const { key } = await m.add('long');
    const t0 = Date.now();
    const answers = await Promise.all([raw(m.port, 'x'.repeat(5_000)), raw(m.port, `${JSON.stringify(hello(key))}${' '.repeat(5_000)}\n`)]);
    assert.deepEqual(answers, ['', '']);
    assert.ok(Date.now() - t0 < 3_000, 'at once, not at the time limit');
  });

  for (const machines of [false, true])
    it(`half a request is closed by the time limits of Node's http server, ${machines ? 'with a machine' : 'with no machine ever added'}`, async (t) => {
      const m = await mainOne(t, { http: { headersTimeout: 500, requestTimeout: 1_000, connectionsCheckingInterval: 100 } });
      if (machines) await m.add('any');
      const half = (text: string) =>
        net.connect(m.port, '127.0.0.1', function (this: net.Socket) {
          this.write(text);
        });
      const ms = await Promise.all([closedAfter(half('GET / HTTP/1.1\r\nHost: x\r\n')), closedAfter(half('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n{'))]);
      assert.ok(ms.every((x) => x < 2_000), ms.join());
      assert.equal((await m.ask('GET', '/api/health')).status, 200);
    });

  it('with no machine ever added, every connection goes to the screen as in 0.3.1', async (t) => {
    const m = await mainOne(t, { limits });
    const s = net.connect(m.port, '127.0.0.1');
    await wait(600);
    assert.equal(m.door().silent.size, 0);
    assert.equal(s.destroyed, false, 'no time limit of the link');
    s.destroy();
    const answer = await new Promise<string>((r) => {
      let got = '';
      const c = net.connect(m.port, '127.0.0.1', () => c.write(Buffer.from([0x16, 3, 1, 0, 5, 1, 2, 3, 4, 5])));
      c.on('data', (b: Buffer) => (got += b.toString('utf8')));
      c.once('close', () => r(got));
    });
    assert.match(answer, /^HTTP\/1\.1 400/);
    assert.ok(!fs.existsSync(path.join(m.dir, 'link')), 'no certificate is made either');
  });
});

describe('removing a machine and its helper', () => {
  const place = { container: 'quietus', dataFolder: '/srv/quietus/data' };
  const quick = { leave: 1_500, gone: 300 };

  /** A main one and a connected helper whose Docker answers `start`. */
  async function two(t: TestContext, start: DockerApi['startOwnRemoval'], level: MachineLevel = 'everything', times = quick) {
    const m = await mainOne(t, { times });
    const { id, key } = await m.add('attic', level);
    const h = helperOn(t, key, { docker: { startOwnRemoval: start, ownPlace: async () => place } });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const leave = async () => {
      const res = await m.ask('POST', `/api/machines/${id}/leave`, { container: 'somebody-else', id: 'f'.repeat(64) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { m, id, h, leave };
  }

  it('the helper says it started, its link ends, and only then is it forgotten', async (t) => {
    let listed: boolean | undefined;
    const { m, id, h, leave } = await two(t, async () => {
      listed = (await m.stateOf(id)) === 'connected';
      setTimeout(() => h.helper.close(), 200);
      return place;
    });
    const res = await leave();
    assert.deepEqual([res.status, res.body, listed], [200, place, true]);
    assert.deepEqual((await m.list()).machines, []);
    assert.deepEqual(h.whole!.docker.calls.filter((c) => c.method === 'startOwnRemoval').map((c) => c.args.map((a) => typeof a)), [['number']], 'nothing from the request reaches it');
  });

  it('a helper that says it started and stays is not forgotten, and the answer says so', async (t) => {
    const { m, id, leave } = await two(t, async () => place);
    const res = await leave();
    assert.equal(res.status, 502);
    assert.match(String(res.body.message), /still there.*stays in the list/);
    assert.equal(await m.stateOf(id), 'connected');
  });

  it('a link that only breaks off and comes back is not a removal', async (t) => {
    const { m, id, leave } = await two(t, async () => {
      setTimeout(() => m.link.close(), 100);
      return place;
      // Longer than a helper waits before it dials again (about a second).
    }, 'everything', { leave: 4_000, gone: 2_500 });
    assert.equal((await leave()).status, 502);
    assert.equal(await m.stateOf(id), 'connected');
  });

  it('a yes that cannot be read is no promise that the helper stays', async (t) => {
    const m = await mainOne(t);
    const { id, key } = await m.add('attic');
    helperOn(t, key, { dataDir: tmpDir(t, 'quietus-helper-'), fetch: () => Response.json({ another: 'answer' }) });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const res = await m.ask('POST', `/api/machines/${id}/leave`);
    assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [502, 'helper-unsure']);
    assert.equal(await m.stateOf(id), 'connected', 'it stays in the list');
  });

  it('a link that is away for 6 seconds and comes back is not a removal either, with the real time it must stay away', async (t) => {
    const m = await mainOne(t, { times: { leave: 12_000 } });
    const { id, key } = await m.add('attic');
    const dataDir = tmpDir(t, 'quietus-helper-');
    let again: NodeJS.Timeout | undefined;
    t.after(() => clearTimeout(again));
    const first: ReturnType<typeof helperOn> = helperOn(t, key, {
      dataDir,
      fetch: (r) => {
        // The main one also asks for the apps of a machine that joins.
        if (r.method !== 'POST') return Response.json({});
        setTimeout(() => first.helper.close(), 100);
        again = setTimeout(() => helperOn(t, key, { dataDir, fetch: () => Response.json({}) }), 6_000);
        return Response.json(place);
      },
    });
    await until('it joins', async () => (await m.stateOf(id)) === 'connected');
    const res = await m.ask('POST', `/api/machines/${id}/leave`);
    assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [502, 'helper-still-there']);
    assert.equal(await m.stateOf(id), 'connected');
  });

  it('a page that is open for a helper hears that its level changed, and nothing when it did not', async (t) => {
    const { m, id } = await two(t, async () => place);
    const stop = new AbortController();
    t.after(() => stop.abort());
    const res = await m.ask('GET', `/api/m/${id}/events`, undefined, {}, stop.signal);
    let got = '';
    const reader = res.body!.getReader();
    void (async () => {
      for (let b = await reader.read(); !b.done; b = await reader.read()) got += Buffer.from(b.value).toString('utf8');
    })().catch(() => undefined);
    await until('the line is open', () => got !== '' || res.ok);
    await m.ask('PUT', '/api/machines/addresses', { addresses: [`127.0.0.1:${m.port}`] });
    await wait(300);
    assert.doesNotMatch(got, /event: state/);
    assert.equal((await m.ask('PATCH', `/api/machines/${id}`, { level: 'watch' })).status, 200);
    await until('the state event', () => /event: state/.test(got), 3_000);
  });

  it('a helper that cannot start it says why, stays in the list and works on', async (t) => {
    const { m, id, h, leave } = await two(t, async () => {
      throw new Error('it reaches Docker by another way than a mounted socket');
    });
    const res = await leave();
    assert.equal(res.status, 409);
    assert.match(String(res.body.message), /could not start its removal: it reaches Docker/);
    assert.equal(await m.stateOf(id), 'connected');
    assert.equal(h.whole!.locks.paused(), false);
  });

  it('is refused below "Everything", and nothing starts', async (t) => {
    const { m, id, h, leave } = await two(t, async () => place, 'everyday');
    assert.equal((await leave()).body.error, 'machine-level');
    assert.equal(await m.stateOf(id), 'connected');
    assert.ok(!h.whole!.docker.called().includes('startOwnRemoval'));
  });

  it('a machine that is off is not asked, and stays in the list', async (t) => {
    const { m, id, h, leave } = await two(t, async () => place);
    h.helper.close();
    await until('it is off', async () => (await m.stateOf(id)) === 'off');
    const res = await leave();
    assert.deepEqual([res.status, res.body.error], [502, 'machine-off']);
    assert.equal((await m.list()).machines.length, 1);
    assert.equal((await m.ask('POST', `/api/machines/${'0'.repeat(32)}/leave`)).status, 404);
  });

  it('what a helper answers is only passed on in the shape this version knows, also when it then goes', async (t) => {
    for (const say of [{ container: 'a; reboot', dataFolder: '/x' }, { container: 'a' }, 'x'.repeat(70_000)]) {
      const m = await mainOne(t, { times: quick });
      const { id, key } = await m.add('attic');
      const h: ReturnType<typeof helperOn> = helperOn(t, key, { fetch: () => (setTimeout(() => h.helper.close(), 200), Response.json(say)) });
      await until('it joins', async () => (await m.stateOf(id)) === 'connected');
      const res = await m.ask('POST', `/api/machines/${id}/leave`);
      assert.equal(res.status, 502);
      assert.doesNotMatch(await res.text(), /reboot|xxx/);
      assert.equal((await m.list()).machines.length, 1);
    }
  });

  it('a new machine with the name of a removed one is another machine', async (t) => {
    const m = await mainOne(t);
    const old = await m.add('attic');
    helperOn(t, old.key);
    await until('the first joins', async () => (await m.stateOf(old.id)) === 'connected');
    assert.equal((await m.ask('DELETE', `/api/machines/${old.id}`)).status, 200);
    const fresh = await m.add('attic');
    const second = helperOn(t, fresh.key);
    await until('the second joins', async () => (await m.stateOf(fresh.id)) === 'connected');
    for (const [method, url] of [['GET', `/api/m/${old.id}/stacks`], ['POST', `/api/m/${old.id}/stacks/app/backup`], ['PATCH', `/api/machines/${old.id}`], ['POST', `/api/machines/${old.id}/leave`], ['DELETE', `/api/machines/${old.id}`]] as const)
      assert.equal((await m.ask(method, url, method === 'GET' ? undefined : {})).status, 404, url);
    assert.equal(await m.stateOf(fresh.id), 'connected');
    assert.deepEqual(second.whole!.docker.calls, []);
  });
});
