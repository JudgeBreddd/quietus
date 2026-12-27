import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// p17 review round 1: Retry says when the 24-hour limit deferred it and writes a work-log row (d), an escalated job sorts
// before finished history (f), the Overview says whether an agent provider can run (c), and the metrics carry no dead fields.

type Rig = Awaited<ReturnType<typeof protectedRig>>;

async function escalated(r: Rig, stack = 'plain') {
  const item = r.db.enqueue({ stackName: stack, kind: 'health-fix', summary: `${stack} is unhealthy`, actor: 'admin' });
  assert.ok(item);
  r.db.updateQueueItem(item.id, { status: 'escalated', lastError: 'did not recover', finishedAt: new Date().toISOString() });
  return item.id;
}

describe('p17 (d): Retry', () => {
  it('writes a work-log row when it queues the job', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r);
    const res = await r.ui('POST', `/api/queue/${id}/retry`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { item: { id: string }; deferred?: boolean };
    assert.notEqual(body.deferred, true, 'nothing deferred it');
    assert.ok(r.db.listWorkLogs(20).some((l) => l.stackName === 'plain' && /retr/i.test(l.summary)), 'a work-log row says it was retried');
  });

  it('says deferred, in the reply and in the work log, when the 24-hour attempt limit holds the new job', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r);
    // the limit counts attempts per (stack, kind): one attempt just now fills the default allowance
    r.db.sqlite.prepare('INSERT INTO circuit_breakers (stack_name, attempted_at, kind) VALUES (?, ?, ?)').run('plain', new Date().toISOString(), 'health-fix');
    const res = await r.ui('POST', `/api/queue/${id}/retry`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { item: { id: string; status: string; deferredUntil?: string }; deferred?: boolean };
    assert.equal(body.item.status, 'deferred');
    assert.equal(body.deferred, true, 'the reply says deferred, not plain ok');
    assert.ok(body.item.deferredUntil, 'and when it may run');
    assert.ok(r.db.listWorkLogs(20).some((l) => l.stackName === 'plain' && /defer/i.test(l.summary)), 'the work log says deferred');
  });
});

describe('p17 (f): an escalated job is listed before finished history', () => {
  it('a short list still holds the escalated job when newer finished jobs exist', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r);
    await new Promise((res) => setTimeout(res, 15));
    for (let i = 0; i < 3; i++) {
      const done = r.db.enqueue({ stackName: 'plain', kind: 'manual-task', summary: `done ${i}`, actor: 'admin' });
      assert.ok(done);
      r.db.updateQueueItem(done.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
      await new Promise((res) => setTimeout(res, 5));
    }
    assert.equal(r.db.listQueue(1)[0]?.id, id);
  });
});

describe('p17 (c): the Overview says whether an agent can run', () => {
  const overview = async (r: Rig) => ((await (await r.ui('GET', '/api/overview')).json()) as { metrics: { providerReady?: boolean } }).metrics;

  it('providerReady follows the key of an enabled provider', async (t) => {
    const keep = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
    t.after(() => {
      for (const [k, v] of [['ANTHROPIC_API_KEY', keep.a], ['OPENAI_API_KEY', keep.o]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const r = await protectedRig(t);
    assert.equal((await overview(r)).providerReady, false, 'no key set');
    process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
    assert.equal((await overview(r)).providerReady, true, 'an enabled provider has its key');
    r.db.updateSettings({ providerChain: r.db.getSettings().providerChain.map((p) => ({ ...p, enabled: false })) });
    assert.equal((await overview(r)).providerReady, false, 'every provider is switched off');
  });

  it('the metrics carry no dead fields', async (t) => {
    const r = await protectedRig(t);
    const m = await overview(r);
    for (const k of ['escalatedCount', 'unhealthyContainers', 'healthyContainers', 'totalStacks', 'activeQueueCount']) assert.equal(k in m, false, k);
  });
});
