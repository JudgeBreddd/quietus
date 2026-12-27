import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import type { QuietusSettings } from '../src/shared/types.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createRehearsalRoutes } from '../src/server/rehearsal/routes.js';
import { LOCK_KEY, RehearsalRunner } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

// C05 step 5 / gate test 6: the owner starts an agent session for a failed rehearsal; nothing is updated on live.
const NEW = `app@sha256:${'b'.repeat(64)}`;
const REHEARSALS_TABLE =
  "CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)";

function setup(opts: { enabled?: boolean; refuse?: boolean } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(REHEARSALS_TABLE);
  const store = new RehearsalStore(db);
  store.start({ id: 'r-failed', stack: 's1', service: 'app', oldDigest: null, newDigest: NEW, network: 'downloads' });
  store.finish('r-failed', 'failed', ['candidate exited 1'], null, { oldDigest: `app@sha256:${'a'.repeat(64)}`, newDigest: NEW });
  store.start({ id: 'r-nodigest', stack: 's1', service: 'app', oldDigest: null, newDigest: null, network: 'sealed' });
  store.finish('r-nodigest', 'failed', ['candidate exited 1'], null);
  store.start({ id: 'r-passed',stack: 's1', service: 'app', oldDigest: null, newDigest: NEW, network: 'sealed' });
  store.finish('r-passed', 'passed', [], null);
  const locks = new OperationLockManager();
  const runner = new RehearsalRunner({ run: async () => '', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store, locks, stacksDir: '/x', selfImage: async () => 'img', owner: 'me' });
  const started: unknown[] = [];
  const agents = {
    enabled: () => opts.enabled ?? true,
    start: (req: { stack: string; service: string; newDigest?: string; network?: string }) => {
      started.push(req);
      return { id: 'reh-agent', done: Promise.resolve(null) };
    },
  };
  const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
  const routes = createRehearsalRoutes({
    runner, store, locks, agents, getStack: (n) => (n === 's1' ? stack : undefined),
    guard: (c) => (opts.refuse ? c.json({ error: 'protected' }, 403) : null),
  });
  const app = new Hono().route('/api', routes);
  const post = (url: string) => app.request(url, { method: 'POST' });
  return { post, started, locks };
}

describe('C05: the owner starts an agent session for a failed rehearsal', () => {
  it('starts it on the rehearsal service and digest, never on its network (review P1-3), and answers its id and job id', async () => {
    const { post, started } = setup();
    const r = await post('/api/stacks/s1/rehearsals/r-failed/agent');
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { id: 'reh-agent', jobId: 'agent-reh-agent' });
    assert.deepEqual(started, [{ stack: 's1', service: 'app', newDigest: NEW }]);
  });

  it('review P3: a failed rehearsal with no new digest (nothing a recipe could be proven against) starts nothing', async () => {
    const { post, started } = setup();
    const r = await post('/api/stacks/s1/rehearsals/r-nodigest/agent');
    assert.equal(r.status, 409);
    assert.match(JSON.stringify(await r.json()), /rehearsal-no-digest/);
    assert.deepEqual(started, []);
  });

  it('a rehearsal that did not fail, or does not exist, starts nothing', async () => {
    const { post, started } = setup();
    assert.equal((await post('/api/stacks/s1/rehearsals/r-passed/agent')).status, 409);
    assert.equal((await post('/api/stacks/s1/rehearsals/nope/agent')).status, 404);
    assert.deepEqual(started, []);
  });

  it('no provider enabled, or a rehearsal running: 409, nothing started', async () => {
    const off = setup({ enabled: false });
    const r = await off.post('/api/stacks/s1/rehearsals/r-failed/agent');
    assert.equal(r.status, 409);
    assert.match(JSON.stringify(await r.json()), /no-agent-provider/);
    const busy = setup();
    await busy.locks.withGlobalLock(LOCK_KEY, 'rehearsal x', async () => {
      assert.equal((await busy.post('/api/stacks/s1/rehearsals/r-failed/agent')).status, 409);
    });
    assert.deepEqual([...off.started, ...busy.started], []);
  });

  it('the stack-write guard answers first', async () => {
    const { post, started } = setup({ refuse: true });
    assert.equal((await post('/api/stacks/s1/rehearsals/r-failed/agent')).status, 403);
    assert.deepEqual(started, []);
  });
});
