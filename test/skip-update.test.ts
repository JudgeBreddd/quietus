import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it, type TestContext } from 'node:test';
import { sameVersion } from '../src/server/skips.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/**
 * 0.2.2, the owner's case: PostgreSQL 19.0 is skipped with a reason, the 16.16 fix it hid shows up, and 19.1 is offered when
 * it comes out under the same tag. The registry and WUD are faked at fetch; everything else is the real app.
 */
const RUNNING = `sha256:${'a'.repeat(64)}`;

async function rig(t: TestContext) {
  const db1 = makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: 'postgres:16-alpine', currentTag: '16-alpine' });
  const r = await protectedRig(t, { listContainers: async () => [db1], imageRepoDigests: async () => [`postgres@${RUNNING}`] });
  r.db.upsertDiscoveredContainers([db1]);
  /** tag -> the version the registry has behind it (null: its index states none). */
  const tags: Record<string, { version: string | null; build?: number }> = { '16-alpine': { version: '16.16-alpine3.23' }, '19-alpine': { version: '19.0-alpine3.25' } };
  let wud = '19-alpine';
  let registryDown = false;
  const index = (tag: string) => {
    const { version, build = 0 } = tags[tag]!;
    return JSON.stringify({ build, manifests: ['amd64', 'arm64'].map((architecture) => ({ digest: RUNNING, platform: { architecture }, ...(version ? { annotations: { 'org.opencontainers.image.version': version } } : {}) })) });
  };
  const digest = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('/manifests/')) {
      return new Response(JSON.stringify([{ name: 'plain-app', image: { name: 'postgres', tag: { value: '16-alpine' } }, result: { tag: wud }, updateAvailable: true }]));
    }
    if (registryDown) return new Response('gone', { status: 404 });
    const ref = url.split('/manifests/')[1]!;
    const body = ref.startsWith('sha256:') ? Object.keys(tags).map(index).find((b) => digest(b) === ref)! : index(ref);
    return new Response(body, { headers: { 'Docker-Content-Digest': digest(body) } });
  });
  const sync = () => r.built.syncWudFromApi('http://wud.test');
  const waiting = () => (r.db.getStack('plain')?.pendingUpdates ?? []).map((p) => p.newTag);
  const skip = (over: Record<string, unknown> = {}) =>
    r.ui('POST', '/api/stacks/plain/skip', { serviceName: 'app', newTag: '19-alpine', reason: 'needs a data move', reviewOn: '2999-02-01', ...over });
  return { ...r, tags, sync, waiting, skip, check: () => r.built.checkFloatingTags(), report: (tag: string) => (wud = tag), down: (on: boolean) => (registryDown = on), skips: () => r.db.getStack('plain')?.skippedUpdates ?? [] };
}

describe('0.2.2: skip an update', () => {
  it('a skipped 19.0 stays away, the 16.16 it hid is offered, and 19.1 comes back with the reason', async (t) => {
    const r = await rig(t);
    await r.sync();
    assert.deepEqual(r.waiting(), ['19-alpine']);
    const res = await r.skip();
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(((await res.json()) as { version: string }).version, '19.0-alpine3.25');
    await r.check();
    assert.deepEqual(r.waiting(), ['16-alpine'], 'the fix within 16 is offered');
    await r.sync();
    assert.deepEqual(r.waiting(), ['16-alpine'], 'WUD brought the skipped jump back');

    // 19.0 rebuilt on a newer base is still 19.0.
    r.tags['19-alpine'] = { version: '19.0-alpine3.26', build: 1 };
    r.db.updateStack('plain', { pendingUpdates: [] });
    await r.sync();
    assert.deepEqual(r.waiting(), []);
    assert.equal(r.skips()[0]?.ended, undefined);

    r.tags['19-alpine'] = { version: '19.1-alpine3.26' };
    await r.sync();
    assert.deepEqual(r.waiting(), ['19-alpine']);
    assert.equal(r.skips()[0]?.ended?.by, 'newer-version');
    assert.equal(r.skips()[0]?.reason, 'needs a data move');
  });

  it('a fix within the major takes the place of the jump, and the next sync does not undo that', async (t) => {
    const r = await rig(t);
    await r.sync();
    await r.check();
    assert.deepEqual(r.waiting(), ['16-alpine']);
    await r.sync();
    assert.deepEqual(r.waiting(), ['16-alpine']);
  });

  it('a webhook for a skipped update stores and starts nothing, on auto-all too', async (t) => {
    const r = await rig(t);
    await r.sync();
    assert.equal((await r.skip()).status, 200);
    await r.check();
    r.db.updateStack('plain', { tier: 'auto-all', pendingUpdates: [] });
    r.db.updateSettings({ watcherWebhookSecret: 'hook-secret' });
    const res = await r.built.app.request('/api/webhooks/watcher/wud', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': 'hook-secret' },
      body: JSON.stringify({ name: 'plain-app', image: { name: 'postgres', tag: { value: '16-alpine' } }, result: { tag: '19-alpine' }, updateAvailable: true }),
    });
    assert.equal(((await res.json()) as { decision?: string }).decision, 'skipped-by-owner');
    assert.deepEqual(r.waiting(), []);
    assert.equal(r.db.listActiveQueueForStack('plain').length, 0);
  });

  it('a rebuild under the running tag can be skipped, and the next build is offered', async (t) => {
    const r = await rig(t);
    r.tags['16-alpine'] = { version: null };
    await r.check();
    assert.equal((await r.skip({ newTag: '16-alpine' })).status, 200);
    await r.check();
    assert.deepEqual(r.waiting(), []);
    r.tags['16-alpine'] = { version: null, build: 2 };
    await r.check();
    assert.deepEqual(r.waiting(), ['16-alpine']);
  });

  it('a tag that names only a Postgres major is not one version: the next image under it is offered', async (t) => {
    const r = await rig(t);
    r.tags.pg17 = { version: null };
    r.report('pg17');
    await r.sync();
    assert.equal((await r.skip({ newTag: 'pg17' })).status, 200);
    await r.sync();
    assert.deepEqual(r.waiting().includes('pg17'), false);
    r.tags.pg17 = { version: null, build: 2 };
    await r.sync();
    assert.ok(r.waiting().includes('pg17'));
  });

  it('skipping an update drops the job that waited to install it, and no other', async (t) => {
    const r = await rig(t);
    await r.sync();
    const job = (serviceName: string, kind: 'major-update' | 'manual-task') => r.db.enqueue({ actor: 'watcher', stackName: 'plain', containerName: 'plain-app', kind, summary: `${serviceName} ${kind}`, payload: { serviceName, newTag: '19-alpine' } })!;
    const [mine, others] = [job('app', 'major-update'), job('web', 'manual-task')];
    assert.equal((await r.skip()).status, 200);
    assert.equal(r.db.getQueueItem(mine.id)?.status, 'cancelled');
    assert.equal(r.db.getQueueItem(others.id)?.status, 'pending');
  });

  it('with the registry silent the skip stands, and the answer says it covers the whole tag', async (t) => {
    const r = await rig(t);
    await r.sync();
    r.down(true);
    assert.match(((await (await r.skip()).json()) as { message: string }).message, /could not read which version/);
    r.down(false);
    await r.sync();
    assert.equal(r.waiting().includes('19-alpine'), false);
  });

  it('offering it again puts it back; a second try has nothing to end', async (t) => {
    const r = await rig(t);
    r.tags['16-alpine'] = { version: null };
    await r.sync();
    await r.skip();
    await r.check();
    r.db.updateStack('plain', { pendingUpdates: [] });
    const end = () => r.ui('POST', '/api/stacks/plain/skip/end', { serviceName: 'app', newTag: '19-alpine' });
    assert.equal((await end()).status, 200);
    assert.deepEqual(r.waiting(), ['19-alpine']);
    assert.equal(r.skips()[0]?.ended?.by, 'owner');
    assert.equal((await end()).status, 409);
  });

  it('refuses a skip with no reason, a past date, no waiting update, or a running operation', async (t) => {
    const r = await rig(t);
    await r.sync();
    assert.equal((await r.skip({ reason: '  ' })).status, 400);
    assert.equal((await r.skip({ reviewOn: '2020-01-01' })).status, 400);
    assert.equal((await r.skip({ newTag: '18-alpine' })).status, 409);
    await r.locks.withStackLock('plain', 'update', async () => assert.equal((await r.skip()).status, 409));
    assert.deepEqual(r.skips(), []);
  });

  it('compares versions without their base image', () => {
    assert.equal(sameVersion('19.0-alpine3.25', '19.0-alpine3.26'), true);
    assert.equal(sameVersion('19.0', '19.1'), false);
    assert.equal(sameVersion('1.0-rc1', '1.0'), false);
  });
});
