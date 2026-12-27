import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { LoginThrottle, loginPace } from '../src/server/auth.js';
import { protectedRig } from './helpers/protected-rig.js';

// R20 round 2: header text from the client never goes in a lock key. With no trusted proxy (QUIETUS_TRUST_PROXY_HOPS
// unset) the socket address is the client, whatever forwarding headers say; only one slowed attempt per username runs
// at a time; and the throttle's map has a hard size cap.

const RIGHT = 'correct-horse-battery';
/** auth.ts's LOGIN_THROTTLE_CAP. */
const CAP = 20_000;

async function rig(t: TestContext) {
  const r = await protectedRig(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') });
  /** Slowed attempts wait here until `release()`. */
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slept: number[] = [];
  let gated = false;
  t.mock.method(loginPace, 'sleep', async (ms: number) => {
    slept.push(ms);
    if (gated) await gate;
  });
  const login = (username: string, password: string, ip = '10.0.0.1', headers: Record<string, string> = {}) =>
    r.built.app.request(
      '/api/auth/login',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ username, password }) },
      { incoming: { socket: { remoteAddress: ip } } },
    );
  const throttleSize = () => r.built.loginThrottle.size;
  return { ...r, login, slept, throttleSize, holdSlowed: () => (gated = true), release: () => release() };
}

describe('R20 round 2: forwarding headers never pick the lock key', () => {
  it('a direct client that changes X-Forwarded-For, Forwarded or X-Real-IP on every request is still locked after 5 failures', async (t) => {
    const r = await rig(t);
    const spoofs: Record<string, string>[] = [
      { 'X-Forwarded-For': '203.0.113.1' },
      { Forwarded: 'for=203.0.113.2' },
      { 'X-Real-IP': '203.0.113.3' },
      { 'X-Forwarded-For': '203.0.113.4, 198.51.100.4' },
      { 'X-Forwarded-For': '203.0.113.5' },
    ];
    for (const [i, h] of spoofs.entries()) assert.equal((await r.login('admin', `wrong-${i}`, '10.0.0.1', h)).status, 401, `failure ${i + 1}`);
    const res = await r.login('admin', RIGHT, '10.0.0.1', { 'X-Forwarded-For': '192.0.2.200' });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('Retry-After'), '60');
  });

  it('the address lock covers every username even when each request names a new forwarded client', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 5; i++) assert.equal((await r.login(`guess-${i}`, 'x', '10.0.0.1', { 'X-Forwarded-For': `203.0.113.${i}` })).status, 401);
    assert.equal((await r.login('admin', RIGHT, '10.0.0.1', { 'X-Forwarded-For': '203.0.113.99' })).status, 429);
  });

  it('a proxy-login header setting alone does not make the forwarded address trusted (its own setting, QUIETUS_TRUST_PROXY_HOPS)', async (t) => {
    const r = await rig(t);
    Reflect.set(r.db, 'trustProxyHeader', 'Remote-User');
    for (let i = 0; i < 5; i++) assert.equal((await r.login('admin', `wrong-${i}`, '172.18.0.2', { 'X-Forwarded-For': `203.0.113.${i}` })).status, 401);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '198.51.100.7' })).status, 429);
  });

  it('with one trusted proxy, a client-sent X-Forwarded-For prefix is ignored: the last entry is the client', async (t) => {
    const r = await rig(t);
    r.cfg.trustProxyHops = 1;
    for (let i = 0; i < 5; i++) assert.equal((await r.login('admin', `wrong-${i}`, '172.18.0.2', { 'X-Forwarded-For': `10.9.9.${i}, 203.0.113.5` })).status, 401);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '203.0.113.5' })).status, 429);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '198.51.100.7' })).status, 200);
  });

  it('with two trusted proxies, the client is the second entry from the end, not the inner proxy', async (t) => {
    const r = await rig(t);
    r.cfg.trustProxyHops = 2;
    for (let i = 0; i < 5; i++) assert.equal((await r.login('admin', `wrong-${i}`, '172.18.0.2', { 'X-Forwarded-For': '203.0.113.5, 172.18.0.9' })).status, 401);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '203.0.113.5, 172.18.0.9' })).status, 429);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '198.51.100.7, 172.18.0.9' })).status, 200, 'another client of the same inner proxy');
  });
});

describe('R20 round 2: one slowed attempt per username at a time', () => {
  it('5 parallel attempts on a slowed username: 1 waits and reaches the password check, the other 4 get 429 at once', async (t) => {
    const r = await rig(t);
    for (let i = 1; i <= 5; i++) assert.equal((await r.login('admin', 'wrong', `10.0.1.${i}`)).status, 401);
    r.holdSlowed();
    const pending = Array.from({ length: 5 }, (_, i) => r.login('admin', `burst-${i}`, `10.0.2.${i}`));
    const early: number[] = [];
    // The 4 refusals answer while the slowed one is still held at the gate.
    for (const p of pending) void Promise.resolve(p).then((res) => early.push(res.status));
    for (let i = 0; i < 50 && early.length < 4; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(early, [429, 429, 429, 429]);
    assert.equal(r.slept.length, 1, 'exactly one attempt slowed');
    r.release();
    assert.deepEqual((await Promise.all(pending)).map((res) => res.status).sort(), [401, 429, 429, 429, 429]);
  });

  it('after the slowed attempt answers, the next one may wait its turn (the owner still gets in)', async (t) => {
    const r = await rig(t);
    for (let i = 1; i <= 5; i++) await r.login('admin', 'wrong', `10.0.1.${i}`);
    assert.equal((await r.login('admin', 'wrong', '10.0.3.1')).status, 401);
    assert.equal((await r.login('admin', RIGHT, '10.0.3.2')).status, 200);
  });
});

describe('R20 round 2: the throttle map is capped', () => {
  it('a header flood from one client adds a handful of keys, not one per request', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 300; i++) await r.login(`u${i}`, 'x', '10.0.0.1', { 'X-Forwarded-For': `203.0.${i >> 8}.${i & 255}` });
    const size = r.throttleSize();
    assert.ok(size <= 11, `throttle holds ${size} keys`);
  });

  it('fresh keys past the cap drop the oldest: the map never holds more than the cap', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const th = new LoginThrottle();
    for (let i = 0; i < CAP; i++) th.fail([`ip:${i}`], 'user:x');
    assert.ok(th.size <= CAP, `size ${th.size}`);
    th.fail(['ip:newest'], 'user:x');
    assert.ok(th.size <= CAP, `size ${th.size}`);
    assert.equal(Reflect.get(th, 'entries').has('ip:0'), false, 'the oldest key was dropped');
    assert.equal(Reflect.get(th, 'entries').has('ip:newest'), true);
  });
});
