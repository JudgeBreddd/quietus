import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

/** U01: a round of the health check that worked is one GET to the heartbeat address; one that did not is none. */
const URL_ = 'https://uptime.example.invalid/api/push/tok-123';

async function rig(t: TestContext, answer: number | 'down' = 200) {
  const r = await protectedRig(t);
  r.db.updateSettings({ heartbeatUrl: URL_ });
  const calls: string[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    if (answer === 'down') throw new TypeError(`fetch failed for ${String(url)}`);
    return new Response(null, { status: answer });
  }) as typeof fetch;
  return { ...r, calls, send };
}

describe('U01: the heartbeat', () => {
  it('a round that worked sends one GET', async (t) => {
    const r = await rig(t);
    await r.monitor.tick(r.send);
    assert.deepEqual(r.calls, [`GET ${URL_}`]);
    assert.equal(r.db.getSettings().heartbeatStatus?.ok, true);
  });

  it('no address, no request', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ heartbeatUrl: '' });
    await r.monitor.tick(r.send);
    assert.deepEqual(r.calls, []);
  });

  it('a Docker that does not answer sends none', async (t) => {
    const r = await rig(t);
    t.mock.method(r.docker, 'listContainers', async () => { throw new Error('Docker is gone'); });
    await r.monitor.tick(r.send);
    assert.deepEqual(r.calls, []);
  });

  it('a check that throws sends none, and the timer lives on', async (t) => {
    const r = await rig(t);
    t.mock.method(r.db, 'listStacks', () => { throw new Error('disk I/O error'); });
    t.mock.method(console, 'warn', () => undefined);
    await r.monitor.tick(r.send);
    assert.deepEqual(r.calls, []);
  });

  it('a ping that fails does not break the round, and its record leaves the address out', async (t) => {
    const r = await rig(t, 'down');
    await r.monitor.tick(r.send);
    assert.equal(r.db.getSettings().heartbeatStatus?.ok, false);
    assert.doesNotMatch(JSON.stringify(r.db.getSettings().heartbeatStatus), /tok-123/);
  });

  it('the result is written when it changes, not every 30 seconds', async (t) => {
    const r = await rig(t);
    await r.monitor.tick(r.send);
    const saves = t.mock.method(r.db, 'updateSettings');
    await r.monitor.tick(r.send);
    assert.equal(r.calls.length, 2);
    assert.equal(saves.mock.callCount(), 0);
  });
});
