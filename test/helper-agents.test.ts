import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { wireAskAgent } from '../src/server/agent-session.js';
import { markFromLink } from '../src/server/levels.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import type { PendingUpdate, ProviderEntry } from '../src/shared/types.js';
import { wholeApp } from './helpers/whole-app.js';

/** Runs without a key of its own. */
const PROVIDER: ProviderEntry = { id: 'p', provider: 'claude', model: 'm', effort: 'low', enabled: true, authMode: 'api-key', authPathOrEnv: '', sandboxImage: 'agent:1' };
const ON = { providerChain: [PROVIDER], briefBigUpdates: true, agentOnFailedUpdate: true };
const DIGEST = (c: string) => `app@sha256:${c.repeat(64)}`;

function rig(t: TestContext, helper: boolean) {
  t.mock.method(globalThis, 'fetch', async () => new Response('no', { status: 403 }));
  let sandboxes = 0;
  const w = wholeApp(t, { helper }, '', 'app', undefined, { inspectContainer: async () => ({ Config: { Env: [] } }) as never }, {
    briefingSandbox: async () => (sandboxes++, { ok: true, providerId: 'claude/m', sessionId: 's', stdout: '', stderr: '', providerError: false }),
  });
  w.db.createAdminUserIfEmpty('owner', 'x');
  const cookie = `quietus_session=${w.db.createSession('owner')}`;
  const post = async (url: string, body: unknown = {}) => {
    const req = new Request(`http://q${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(helper ? {} : { Cookie: cookie }) }, body: JSON.stringify(body) });
    const res = await w.built.app.fetch(helper ? markFromLink(req, 'everything') : req);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const pending: PendingUpdate = { serviceName: 'web', containerName: 'app-web', currentTag: '1.0.0', newTag: '2.0.0', semverDiff: 'major', watcher: 'wud', detectedAt: new Date().toISOString() };
  w.db.updateStack('app', { pendingUpdate: pending, tier: 'auto-minor' });
  return { ...w, post, sandboxes: () => sandboxes };
}

describe('no agent starts on a helper, whatever its settings say', () => {
  for (const helper of [true, false])
    it(helper ? 'a helper refuses each of them' : 'the same settings start them on a main Quietus', async (t) => {
      const w = rig(t, helper);
      w.db.updateSettings(ON);
      // The hourly look.
      await w.built.briefings.tick();
      for (let i = 0; !helper && w.built.briefings.now('app'); i++) {
        assert.ok(i < 200, 'the briefing never ended');
        await wait(20);
      }
      assert.equal(w.sandboxes(), helper ? 0 : 1);
      // The owner asks for a briefing.
      assert.equal((await w.post('/api/stacks/app/briefing', { serviceName: 'web' })).status, helper ? 409 : 202);
      // After a failed update.
      let started = 0;
      const updater: Parameters<typeof wireAskAgent>[0] = { askAgent: null };
      const sessions = w.built.agentSessions;
      wireAskAgent(updater, { enabled: () => sessions.enabled(), start: () => (started++, { id: 'x', done: Promise.resolve(null) }) }, w.built.recipes, w.db);
      assert.equal(await updater.askAgent!(w.db.getStack('app')!, 'web'), undefined);
      assert.equal(started, helper ? 0 : 1);
      // A move of an app's data.
      assert.equal(w.built.moveScheduler['deps'].providers(true).length, helper ? 0 : 1);
    });

  it('a failed rehearsal gets no agent there, and nothing is started', async (t) => {
    const w = rig(t, true);
    w.db.updateSettings(ON);
    const store = new RehearsalStore(w.db.sqlite);
    store.start({ id: 'r1', stack: 'app', service: 'web', oldDigest: null, newDigest: DIGEST('b'), network: 'sealed' });
    store.finish('r1', 'failed', ['x'], null, { oldDigest: DIGEST('a'), newDigest: DIGEST('b') });
    const r = await w.post('/api/stacks/app/rehearsals/r1/agent');
    assert.deepEqual([r.status, r.body.error], [409, 'no-agent-provider']);
    assert.throws(() => w.built.agentSessions.start({ stack: 'app', service: 'web' }), /no agent provider/);
  });

  it('a helper leaves the agent settings out of an import, and says which; a main Quietus takes them', async (t) => {
    for (const helper of [true, false]) {
      const w = rig(t, helper);
      const before = w.db.getSettings();
      const doc = { settings: { ...ON, maxBatchSize: 5 } };
      const look = await w.post('/api/config/import/preview', doc);
      assert.equal(look.status, 200, JSON.stringify(look.body));
      const res = await w.post('/api/config/import', doc);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const now = w.db.getSettings();
      assert.equal(now.maxBatchSize, 5);
      assert.equal(now.briefBigUpdates, !helper);
      assert.equal(now.agentOnFailedUpdate, !helper);
      assert.deepEqual(now.providerChain, helper ? before.providerChain : [PROVIDER]);
      for (const r of [look, res]) assert.deepEqual(r.body.droppedSettings, helper ? ['providerChain', 'agentOnFailedUpdate', 'briefBigUpdates'] : []);
    }
  });
});
