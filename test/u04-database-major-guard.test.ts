import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { databaseHold } from '../src/server/database-guard.js';
import { recordFloatingChecks } from '../src/server/registry.js';
import { classifySemverDiff, decideUpdateAction, type NormalizedWatcherEvent } from '../src/server/watchers.js';
import type { PendingUpdate, UpdateTier } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/** U04: nothing automatic installs a database's new major version, on any tier; the owner's click sends it to the agent. */

const DB_IMAGES = ['postgres', 'pgvector/pgvector', 'ghcr.io/immich-app/postgres', 'mysql', 'lscr.io/linuxserver/mariadb', 'mongo', 'redis', 'valkey/valkey'];

function stackOn(image: string, tier: UpdateTier) {
  return makeStack({ name: 'db', tier, containers: [makeContainer({ name: 'db', image })] });
}

/** `image` '' as the scheduler and the click pass it: the stored pending update has none. */
function ev(currentTag: string, newTag: string, image = ''): NormalizedWatcherEvent {
  return { containerName: 'db', image, currentTag, newTag, semverDiff: classifySemverDiff(currentTag, newTag), watcher: 'wud' };
}

describe('U04: tier x data-store image x step', () => {
  for (const image of DB_IMAGES) {
    it(`${image}: a major never runs by itself; a minor and a patch do`, () => {
      for (const tier of ['auto-all', 'auto-minor'] as const) {
        const s = stackOn(`${image}:16.2`, tier);
        // 0.3.0: a Postgres on auto-all is moved by Quietus; it is still never installed by swapping the image.
        const moves = tier === 'auto-all' && /postgres|pgvector/.test(image);
        assert.equal(decideUpdateAction(s, ev('16.2', '17.0')), moves ? 'move' : 'queue-agent', `${tier} major`);
        assert.equal(decideUpdateAction(s, ev('16.2', 'latest')), 'queue-agent', `${tier} unknown`);
        assert.equal(decideUpdateAction(s, ev('16.2', '16.3')), 'auto-update', `${tier} minor`);
        assert.equal(decideUpdateAction(s, ev('16.2.1', '16.2.2')), 'auto-update', `${tier} patch`);
      }
      assert.equal(decideUpdateAction(stackOn(`${image}:16.2`, 'unassigned'), ev('16.2', '17.0')), 'notify-only');
      assert.equal(decideUpdateAction(stackOn(`${image}:16.2`, 'pinned'), ev('16.2', '17.0')), 'ignore');
      assert.equal(decideUpdateAction(stackOn(`${image}:16.2`, 'agent-only'), ev('16.2', '16.3')), 'queue-agent');
    });
  }

  it('an app, and a database exporter, still take majors on auto-all', () => {
    for (const image of ['example/app:1.0.0', 'prometheuscommunity/postgres-exporter:0.15.0']) {
      assert.equal(decideUpdateAction(stackOn(image, 'auto-all'), ev('1.0.0', '2.0.0')), 'auto-update', image);
      assert.equal(decideUpdateAction(stackOn(image, 'auto-all'), ev('latest', 'latest')), 'auto-update', image);
    }
  });

  it('an image whose name says nothing is a database by where its data is mounted', () => {
    const c = makeContainer({ name: 'db', image: 'postgis/postgis:16', mounts: [{ type: 'volume', source: 'x', destination: '/var/lib/postgresql/data' }] });
    assert.equal(decideUpdateAction(makeStack({ name: 'db', tier: 'auto-all', containers: [c] }), ev('16.2', '17.0')), 'move');
  });

  it('without its container the image decides; without either, a major is held', () => {
    const s = makeStack({ name: 'db', tier: 'auto-all', containers: [] });
    assert.equal(decideUpdateAction(s, ev('16.2', '17.0', 'postgres')), 'queue-agent');
    assert.equal(decideUpdateAction(s, ev('1.0.0', '2.0.0', 'example/app')), 'auto-update');
    assert.equal(decideUpdateAction(s, ev('16.2', '17.0')), 'queue-agent');
    assert.equal(decideUpdateAction(s, ev('16.2', '16.3')), 'auto-update');
  });

  it('a pending update whose container is gone is held only when the stack has a database', () => {
    const gone = { ...ev('16.2', '17.0'), containerName: 'gone' };
    assert.equal(decideUpdateAction(stackOn('example/app:1.0.0', 'auto-all'), gone), 'auto-update');
    assert.equal(decideUpdateAction(stackOn('postgres:16.2', 'auto-all'), gone), 'queue-agent');
  });
});

describe('U04: what the tags say about the major', () => {
  const rows: Array<[string, string, ReturnType<typeof databaseHold>]> = [
    ['17-alpine', '17-alpine', null],
    ['17', '17', null],
    ['v1.5', 'v1.5', null],
    ['pg16', 'pg16', null],
    ['latest-pg16', 'latest-pg16', null],
    ['latest', 'latest', 'unproven'],
    ['alpine', 'alpine', 'unproven'],
    ['pg16', 'pg17', 'major'],
    ['0.8.0-pg16', '0.8.1-pg17', 'major'],
    ['0.8.0-pg16', '0.8.1-pg16', null],
    ['0.8.0-pg16', '0.8.1', 'unproven'],
    ['16', '17', 'major'],
    ['14-vectorchord0.4.3-pgvectors0.2.0', '14-vectorchord0.4.3-pgvectors0.3.0', null],
    ['14-vectorchord0.4.3-pgvectors0.2.0', '15-vectorchord0.4.3-pgvectors0.2.0', 'major'],
  ];
  for (const [from, to, want] of rows) {
    it(`${from} -> ${to}: ${want ?? 'may run'}`, () => assert.equal(databaseHold(stackOn('postgres:x', 'auto-all'), ev(from, to)), want));
  }
});

describe('U04: the update waits where the owner sees it', () => {
  async function rig(t: TestContext, image: string, pending: Pick<PendingUpdate, 'currentTag' | 'newTag'>) {
    const r = await protectedRig(t, { composeConfigValidate: async () => ({ ok: true }), pullImage: async () => 'pulled', serviceShape: async () => new Map(), composeUp: async () => 'up' });
    fs.writeFileSync(r.plainPath, `services:\n  app:\n    image: ${image}\n`);
    const c = makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image, currentTag: pending.currentTag, composeFile: r.plainPath });
    r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, c]);
    r.db.updateStack('plain', {
      tier: 'auto-all', tags: ['blue-green'], startupGraceSec: 1,
      pendingUpdate: { serviceName: 'app', containerName: 'plain-app', ...pending, semverDiff: classifySemverDiff(pending.currentTag, pending.newTag), watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    r.resetCalls();
    return r;
  }

  it('auto-all: with moves off, the scheduler leaves a Postgres major alone, and the click sends it to the agent', async (t) => {
    const r = await rig(t, 'postgres:16.2', { currentTag: '16.2', newTag: '17.0' });
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    const res = await r.ui('POST', '/api/stacks/plain/update', {});
    const body = (await res.json()) as { queuedAgent?: boolean; message?: string };
    assert.equal(res.status, 200);
    assert.equal(body.queuedAgent, true);
    assert.match(body.message ?? '', /new major version/);
    assert.deepEqual(r.sideEffects(), []);
  });

  it('0.3.0: with moves on, a webhook leaves a Postgres major to the move and asks no agent; the page says why it waits', async (t) => {
    for (const moves of [true, false]) {
      const r = await rig(t, 'postgres:16.2', { currentTag: '16.2', newTag: '17.0' });
      r.db.updateSettings({ watcherWebhookSecret: 's3cret', rehearsalDir: moves ? r.dir : '' });
      const hook = await r.built.app.request('/api/webhooks/watcher/wud', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': 's3cret' },
        body: JSON.stringify({ name: 'plain-app', image: { name: 'postgres', tag: { value: '16.2' } }, result: { tag: '17.0' } }),
      });
      assert.equal(((await hook.json()) as { decision: string }).decision, 'move');
      assert.equal(r.db.listQueue().filter((q) => q.kind === 'major-update').length, moves ? 0 : 1, `moves ${moves}`);
      const { stacks } = (await (await r.ui('GET', '/api/stacks')).json()) as { stacks: ReturnType<typeof makeStack>[] };
      const wait = stacks.find((x) => x.name === 'plain')?.pendingUpdate?.wait;
      if (moves) assert.equal(wait, undefined, 'nothing holds it: the next check moves it');
      else assert.match(wait?.why ?? '', /moves are off/);
      assert.deepEqual(r.sideEffects(), []);
    }
  });

  it('auto-all: pg16 -> pg17 goes to the agent on a click too; the tags prove it', async (t) => {
    const r = await rig(t, 'pgvector/pgvector:pg16', { currentTag: 'pg16', newTag: 'pg17' });
    const body = (await (await r.ui('POST', '/api/stacks/plain/update', {})).json()) as { queuedAgent?: boolean };
    assert.equal(body.queuedAgent, true);
  });

  it('auto-all: a new image of postgres:latest is applied by the click, never by the scheduler', async (t) => {
    const r = await rig(t, 'postgres:latest', { currentTag: 'latest', newTag: 'latest' });
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    const body = (await (await r.ui('POST', '/api/stacks/plain/update', {})).json()) as { queuedAgent?: boolean };
    assert.equal(body.queuedAgent, undefined);
    assert.notDeepEqual(r.sideEffects(), [], 'the click did nothing');
  });

  it('the stack list says which containers are databases and which update waits, and stores neither', async (t) => {
    const r = await rig(t, 'postgres:16.2', { currentTag: '16.2', newTag: '17.0' });
    const { stacks } = (await (await r.ui('GET', '/api/stacks')).json()) as { stacks: ReturnType<typeof makeStack>[] };
    const s = stacks.find((x) => x.name === 'plain')!;
    assert.equal(s.containers[0]?.database, true);
    assert.equal(s.pendingUpdate?.databaseHold, 'major');
    assert.equal(r.db.getStack('plain')!.pendingUpdate?.databaseHold, undefined);
  });

  it("Quietus's own registry check asks the agent about a database on latest, and not about an app", async (t) => {
    for (const [image, jobs] of [['postgres:latest', 1], ['example/app:latest', 0]] as const) {
      const r = await rig(t, image, { currentTag: 'latest', newTag: 'latest' });
      r.db.updateStack('plain', { pendingUpdate: null });
      recordFloatingChecks(r.db, [{ stackName: 'plain', serviceName: 'app', containerName: 'plain-app', image, tag: 'latest', state: 'floating-behind', runningDigest: `sha256:${'1'.repeat(64)}`, remoteDigest: `sha256:${'2'.repeat(64)}` }], new Set());
      assert.equal(r.db.listQueue(10).filter((q) => q.kind === 'major-update').length, jobs, image);
    }
  });
});
