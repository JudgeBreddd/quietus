import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import type { BackupRecord } from '../src/shared/types.js';
import type { DockerApi } from '../src/server/docker.js';
import { protectedRig } from './helpers/protected-rig.js';

// R22: the server refuses to delete an image that is pinned, in use, or a stack's previous image (what a rollback
// starts). One check for both delete routes and the dangling prune.

const UNUSED = { id: 'sha256:aaaa1111', repoTags: ['redis:7.2'], sizeBytes: 1, createdAt: new Date(0).toISOString() };
const OLD_BUSYBOX = { id: 'sha256:0bb0', repoTags: ['busybox:1.35'], sizeBytes: 1, createdAt: new Date(0).toISOString() };
const LAYER_A = { id: 'sha256:da1a', repoTags: [], sizeBytes: 1, createdAt: new Date(0).toISOString() };
const LAYER_B = { id: 'sha256:db1b', repoTags: [], sizeBytes: 1, createdAt: new Date(0).toISOString() };

async function rig(t: TestContext, overrides: Partial<DockerApi> = {}) {
  const removed: string[] = [];
  const r = await protectedRig(t, {
    listImages: async () => [
      { id: 'sha256:b0b0', repoTags: ['busybox:1.36'], sizeBytes: 1, createdAt: new Date(0).toISOString() },
      UNUSED,
      OLD_BUSYBOX,
      LAYER_A,
      LAYER_B,
    ],
    listImageUsage: async () => new Map([['sha256:b0b0', ['plain-app']]]),
    removeImage: async (ref: string) => {
      removed.push(ref);
      return `Deleted: ${ref}`;
    },
    pruneDanglingImages: async () => 'Total reclaimed space: 2B',
    ...overrides,
  });
  r.resetCalls();
  /** Both delete routes for `ref`, the stack route under `plain`. */
  const deleteBoth = async (ref: string) => {
    const enc = encodeURIComponent(ref);
    return [await r.ui('DELETE', `/api/images/${enc}`), await r.ui('DELETE', `/api/stacks/plain/images/${enc}`)];
  };
  const backup = (fromTag: string, createdAt: string): BackupRecord => ({
    id: `b-${fromTag}`, stackName: 'plain', driver: 'volume-tar', backend: 'zstd', fromTag, location: '/nowhere', sizeBytes: 1, createdAt, verified: true,
  });
  return { ...r, removed, deleteBoth, backup };
}

async function refusedWith(res: Response, code: string) {
  assert.equal(res.status, 409);
  const body = (await res.json()) as { code?: string; error?: string };
  assert.equal(body.code, code);
  assert.ok((body.error ?? '').length > 0, 'a sentence for the UI');
}

describe('R22: image delete refuses pinned, in-use and previous images', () => {
  it('an unused image is deleted: 200', async (t) => {
    const r = await rig(t);
    const res = await r.ui('DELETE', '/api/images/redis%3A7.2');
    assert.equal(res.status, 200);
    assert.deepEqual(r.removed, ['redis:7.2']);
  });

  it('an unused image through the stack route: 200', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('DELETE', '/api/stacks/plain/images/redis%3A7.2')).status, 200);
    assert.deepEqual(r.removed, ['redis:7.2']);
  });

  it('a pinned image (by tag): 409 image-pinned on both routes, nothing removed', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ pinnedImages: ['redis:7.2'] });
    for (const res of await r.deleteBoth('redis:7.2')) await refusedWith(res, 'image-pinned');
    assert.deepEqual(r.sideEffects(), []);
  });

  it('a pinned image named by its id: 409 image-pinned', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ pinnedImages: ['redis:7.2'] });
    for (const res of await r.deleteBoth('aaaa1111')) await refusedWith(res, 'image-pinned');
    assert.deepEqual(r.sideEffects(), []);
  });

  it('an image a container uses: 409 image-in-use on both routes', async (t) => {
    const r = await rig(t);
    for (const res of await r.deleteBoth('busybox:1.36')) await refusedWith(res, 'image-in-use');
    assert.deepEqual(r.sideEffects(), []);
  });

  // Round 1: the previous image is the one the update recorded (test/r22-previous-image-flow.test.ts drives real
  // updates); a backup's tag no longer stands in for it.
  it('the image recorded as a service\'s previous one: 409 image-previous on both routes', async (t) => {
    const r = await rig(t);
    r.db.setPreviousImage('plain', 'app', OLD_BUSYBOX.id);
    for (const res of await r.deleteBoth('busybox:1.35')) await refusedWith(res, 'image-previous');
    assert.deepEqual(r.sideEffects(), []);
  });

  it('a backup that left a tag no longer keeps that tag\'s image (no guessing from backups)', async (t) => {
    const r = await rig(t);
    r.db.addBackup(r.backup('1.35', '2026-12-01T00:00:00Z'));
    r.db.addBackup({ ...r.backup('scheduled-1.36', '2026-12-05T00:00:00Z'), id: 'b-sched' });
    assert.equal((await r.ui('DELETE', '/api/images/busybox%3A1.35')).status, 200);
    assert.deepEqual(r.removed, ['busybox:1.35']);
  });

  it('the image a removed service last ran (by id): 409 image-previous', async (t) => {
    const r = await rig(t);
    r.db.setServiceImage('plain', 'worker', OLD_BUSYBOX.id, 'busybox:1.35');
    await refusedWith(await r.ui('DELETE', '/api/images/0bb0'), 'image-previous');
  });

  it('an older version than the previous one is not kept', async (t) => {
    const r = await rig(t, { listImages: async () => [OLD_BUSYBOX, { ...OLD_BUSYBOX, id: 'sha256:0bb4', repoTags: ['busybox:1.34'] }] });
    r.db.setPreviousImage('plain', 'app', OLD_BUSYBOX.id);
    assert.equal((await r.ui('DELETE', '/api/images/busybox%3A1.34')).status, 200);
    assert.deepEqual(r.removed, ['busybox:1.34']);
  });

  it('a kept image of a protected stack answers with the keep reason before asking for the typed name', async (t) => {
    const r = await rig(t);
    // nginx:1.25.0 is in use by vault-web; vault is protected, so the typed-name guard would ask for "vault" first.
    await refusedWith(await r.ui('DELETE', '/api/images/nginx%3A1.25.0'), 'image-in-use');
  });
});

describe('R22: prune of dangling layers keeps protected ones', () => {
  it('no protected dangling layer: one docker image prune, as before', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('POST', '/api/images/prune-dangling')).status, 200);
    assert.deepEqual(r.sideEffects(), ['pruneDanglingImages']);
  });

  it('a pinned dangling layer is kept: the others are removed one by one and the kept one is named', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ pinnedImages: [LAYER_B.id] });
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.equal(res.status, 200);
    assert.deepEqual(r.removed, [LAYER_A.id]);
    assert.ok(!r.sideEffects().includes('pruneDanglingImages'));
    const body = (await res.json()) as { kept?: string[] };
    assert.deepEqual(body.kept, [LAYER_B.id]);
  });

  it('a dangling layer that is a removed service\'s last image is kept', async (t) => {
    const r = await rig(t);
    r.db.setServiceImage('plain', 'worker', LAYER_A.id, 'busybox:old');
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.equal(res.status, 200);
    assert.deepEqual(r.removed, [LAYER_B.id]);
  });

  it('a dangling layer a container still uses is left to docker prune (it skips it), not counted as kept', async (t) => {
    const r = await rig(t, { listImageUsage: async () => new Map([['sha256:b0b0', ['plain-app']], [LAYER_A.id, ['old-app']]]) });
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.deepEqual(r.sideEffects(), ['pruneDanglingImages']);
    assert.deepEqual(((await res.json()) as { kept?: string[] }).kept, []);
  });

  it('an update that starts while the prune lists images stops it before anything is removed (409)', async (t) => {
    let startUpdate = () => undefined as unknown;
    const r = await rig(t, {
      listImages: async () => {
        startUpdate();
        return [LAYER_A, LAYER_B];
      },
    });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    startUpdate = () => {
      startUpdate = () => undefined;
      return r.locks.withStackLock('plain', 'update', () => held);
    };
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /plain has an operation running/);
    assert.deepEqual(r.removed, []);
    assert.ok(!r.sideEffects().includes('pruneDanglingImages'));
    finish();
  });

  it('with a pinned layer, an in-use dangling layer is not removed one by one either', async (t) => {
    const r = await rig(t, { listImageUsage: async () => new Map([['sha256:b0b0', ['plain-app']], [LAYER_A.id, ['old-app']]]) });
    r.db.updateSettings({ pinnedImages: [LAYER_B.id] });
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.deepEqual(r.removed, []);
    assert.deepEqual(((await res.json()) as { kept?: string[] }).kept, [LAYER_B.id]);
  });
});
