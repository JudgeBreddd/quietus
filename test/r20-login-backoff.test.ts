import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { LoginThrottle, loginPace } from '../src/server/auth.js';
import { protectedRig } from './helpers/protected-rig.js';

// R20: a hard lock holds the client address, for every username. The address is the socket's unless
// QUIETUS_TRUST_PROXY_HOPS names a trusted proxy chain (round 2: header text never picks a key). 5 failures lock for 1 minute,
// each later one doubles it, up to 15 minutes; 15 quiet minutes after the last failure the count starts over. The
// username alone never locks: past 5 failures each attempt waits 1 s more, up to 5 s, so the owner can always get in.

const RIGHT = 'correct-horse-battery';

async function rig(t: TestContext) {
  const r = await protectedRig(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') });
  const slept: number[] = [];
  t.mock.method(loginPace, 'sleep', async (ms: number) => {
    slept.push(ms);
  });
  /** One login attempt from socket address `ip`, with any extra headers (a proxy's). */
  const login = (username: string, password: string, ip = '10.0.0.1', headers: Record<string, string> = {}) =>
    r.built.app.request(
      '/api/auth/login',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ username, password }) },
      { incoming: { socket: { remoteAddress: ip } } },
    );
  const failTimes = async (n: number, username = 'admin', ip?: string, headers?: Record<string, string>) => {
    for (let i = 0; i < n; i++) assert.equal((await login(username, `wrong-${i}`, ip, headers)).status, 401, `failure ${i + 1}`);
  };
  const wait = (seconds: number) => t.mock.timers.tick(seconds * 1000);
  return { ...r, login, failTimes, wait, slept };
}

describe('R20: login backoff', () => {
  it('the sixth wrong login within a minute answers 429 with Retry-After and a readable sentence', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    const res = await r.login('admin', 'wrong-6');
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('Retry-After'), '60');
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Too many failed logins\. Try again in 60 seconds\./);
  });

  it('while locked, even the right password is refused from that address', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    assert.equal((await r.login('admin', RIGHT)).status, 429);
  });

  it('a correct login after the wait works', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    r.wait(60);
    assert.equal((await r.login('admin', RIGHT)).status, 200);
  });

  it('each failure after a lock doubles it: 1, 2, 4 minutes', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    r.wait(60);
    assert.equal((await r.login('admin', 'still-wrong')).status, 401);
    assert.equal((await r.login('admin', RIGHT)).headers.get('Retry-After'), '120');
    r.wait(120);
    assert.equal((await r.login('admin', 'still-wrong')).status, 401);
    assert.equal((await r.login('admin', RIGHT)).headers.get('Retry-After'), '240');
  });

  it('the lock stops doubling at 15 minutes', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    for (const minutes of [1, 2, 4, 8]) {
      r.wait(minutes * 60);
      assert.equal((await r.login('admin', 'still-wrong')).status, 401);
    }
    assert.equal((await r.login('admin', RIGHT)).headers.get('Retry-After'), String(15 * 60));
  });

  it('the lock ends: after a 15-minute lock with no failure since, one more wrong login does not lock again', async (t) => {
    const r = await rig(t);
    await r.failTimes(5);
    for (const minutes of [1, 2, 4, 8]) {
      r.wait(minutes * 60);
      await r.login('admin', 'still-wrong');
    }
    r.wait(15 * 60 + 1);
    assert.equal((await r.login('admin', 'one-more-wrong')).status, 401);
    assert.equal((await r.login('admin', RIGHT)).status, 200);
  });

  it('a stranger failing on admin from one address cannot stop admin logging in from another', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 20; i++) await r.login('admin', `stranger-${i}`, '10.0.0.66');
    assert.equal((await r.login('admin', RIGHT, '10.0.0.66')).status, 429, 'the stranger address is locked');
    assert.equal((await r.login('admin', RIGHT, '10.0.0.2')).status, 200);
  });

  it('one address is locked for every username it tries', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 5; i++) assert.equal((await r.login(`guess-${i}`, 'x', '10.0.0.9')).status, 401);
    assert.equal((await r.login('admin', RIGHT, '10.0.0.9')).status, 429);
  });

  it('another user from another address is not affected', async (t) => {
    const r = await rig(t);
    await r.failTimes(5, 'admin', '10.0.0.1');
    assert.equal((await r.login('someone-else', 'x', '10.0.0.2')).status, 401);
  });

  it('ten guesses sent at once: only the first five reach the password check', async (t) => {
    const r = await rig(t);
    const statuses = (await Promise.all(Array.from({ length: 10 }, (_, i) => r.login('admin', `burst-${i}`)))).map((res) => res.status);
    assert.deepEqual(statuses.sort(), [401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  });

  it('a correct login clears the failure count', async (t) => {
    const r = await rig(t);
    await r.failTimes(4);
    assert.equal((await r.login('admin', RIGHT)).status, 200);
    await r.failTimes(4);
    assert.equal((await r.login('admin', RIGHT)).status, 200);
  });

  it('failures older than 15 minutes are forgotten', async (t) => {
    const r = await rig(t);
    await r.failTimes(4);
    r.wait(15 * 60 + 1);
    await r.failTimes(4);
    assert.equal((await r.login('admin', RIGHT)).status, 200);
  });

  it('the username alone only slows: past 5 failures each attempt waits 1 s more, up to 5 s, and none is refused', async (t) => {
    const r = await rig(t);
    for (let i = 1; i <= 11; i++) assert.equal((await r.login('admin', 'wrong', `10.0.1.${i}`)).status, 401);
    assert.deepEqual(r.slept, [1000, 2000, 3000, 4000, 5000, 5000]);
    assert.equal((await r.login('admin', RIGHT, '10.0.1.99')).status, 200);
  });

  it('behind an untrusted proxy, every client shares the proxy address: one client failing locks them all (set QUIETUS_TRUST_PROXY_HOPS)', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 5; i++) assert.equal((await r.login('admin', `guess-${i}`, '172.18.0.2', { 'X-Forwarded-For': '203.0.113.5' })).status, 401);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '198.51.100.7' })).status, 429);
    assert.equal((await r.login('bob', 'x', '172.18.0.2', { 'X-Forwarded-For': '198.51.100.8' })).status, 429);
  });

  it('behind a trusted proxy, the forwarded client address is locked for every username it tries', async (t) => {
    const r = await rig(t);
    r.cfg.trustProxyHops = 1;
    const via = { 'X-Forwarded-For': '203.0.113.5' };
    for (let i = 0; i < 5; i++) assert.equal((await r.login(`guess-${i}`, 'x', '172.18.0.2', via)).status, 401);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', via)).status, 429);
    assert.equal((await r.login('admin', RIGHT, '172.18.0.2', { 'X-Forwarded-For': '198.51.100.7' })).status, 200);
  });

  it('a username over 256 characters is refused (400) before any count', async (t) => {
    const r = await rig(t);
    assert.equal((await r.login('a'.repeat(257), 'x')).status, 400);
  });

  it('the throttle forgets quiet keys only once it holds many, not on every request', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const th = new LoginThrottle();
    for (let i = 0; i < 10_001; i++) th.fail([`ip:${i}`], `user:u${i}`);
    t.mock.timers.tick(16 * 60_000);
    th.fail(['ip:last'], 'user:last');
    assert.ok((Reflect.get(th, 'entries') as Map<string, unknown>).size < 10, 'quiet keys were not forgotten past the size limit');
  });
});
