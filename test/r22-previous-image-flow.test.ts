import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import type { ContainerRecord, HostImageInfo, StackImageInfo } from '../src/shared/types.js';
import { protectedRig } from './helpers/protected-rig.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';
import { stacksViewSource } from './helpers/stacks-view-source.js';

// R22 round 1: the previous image is a fact the update records (the image the service ran before it), stored per
// service, never guessed from backup tags. These drive real updates through the updater with fake Docker.

const ID: Record<string, string> = { '1.35': 'sha256:0bb0', '1.36': 'sha256:b0b0', '1.37': 'sha256:c0c0' };
const at = new Date(0).toISOString();

async function rig(t: TestContext, opts: { failHealthOn?: string; tagMoves?: boolean } = {}) {
  let running = 'busybox:1.35';
  let hold: Promise<void> | null = null;
  const removed: string[] = [];
  const r = await protectedRig(t, {
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    serviceShape: async () => new Map(),
    listContainers: async () => {
      // Held only once the new image runs: the update's health wait, not its earlier looks.
      if (hold && running !== 'busybox:1.35') await hold;
      return [app()];
    },
    composeUp: async () => {
      running = /image: (\S+)/.exec(fs.readFileSync(r.plainPath, 'utf8'))?.[1] ?? '';
      return 'up';
    },
    imageId: async (ref: string) => ID[ref.split(':')[1] ?? ''] ?? null,
    // A floating tag that moved leaves the old image with no tag: a dangling layer.
    listImages: async () =>
      Object.entries(ID).map(([tag, id]) => ({ id, repoTags: opts.tagMoves && tag === '1.35' && running !== 'busybox:1.35' ? [] : [`busybox:${tag}`], sizeBytes: 1, createdAt: at })),
    listImageUsage: async () => new Map([[ID[running.split(':')[1] ?? ''] ?? '', ['plain-app']]]),
    removeImage: async (ref: string) => {
      removed.push(ref);
      return `Deleted: ${ref}`;
    },
    pruneDanglingImages: async () => 'pruned',
  });
  const app = (): ContainerRecord => {
    const tag = running.split(':')[1] ?? '';
    const failed = opts.failHealthOn === running;
    return makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: running, currentTag: tag, imageId: ID[tag], composeFile: r.plainPath, state: failed ? 'exited' : 'running', exitCode: failed ? 1 : null });
  };
  fs.writeFileSync(r.plainPath, 'services:\n  app:\n    image: busybox:1.35\n');
  r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, app()]);
  // blue-green: no pre-update backup (this stack has no data); startupGraceSec 1: one health look.
  r.db.updateStack('plain', { tier: 'auto-all', tags: ['blue-green'], startupGraceSec: 1 });
  const update = async (newTag: string) => {
    const res = await r.ui('POST', '/api/stacks/plain/update', { serviceName: 'app', newTag, force: true });
    const stack = r.db.getStack('plain')!;
    r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, ...stack.containers.filter((c) => c.name !== 'plain-app'), app()]);
    return res;
  };
  const deleteBoth = async (ref: string) => {
    const enc = encodeURIComponent(ref);
    return [await r.ui('DELETE', `/api/images/${enc}`), await r.ui('DELETE', `/api/stacks/plain/images/${enc}`)];
  };
  const holdHealth = () => {
    let release!: () => void;
    hold = new Promise<void>((resolve) => (release = resolve));
    return () => {
      hold = null;
      release();
    };
  };
  return { ...r, update, deleteBoth, removed, holdHealth, running: () => running };
}

async function refused(res: Response, code: string): Promise<string> {
  assert.equal(res.status, 409);
  const body = (await res.json()) as { code?: string; error?: string };
  assert.equal(body.code, code);
  return body.error ?? '';
}

describe('R22: the previous image is recorded by the update', () => {
  it('after an update, the image the service ran before is refused on both routes with a sentence naming it and the way out', async (t) => {
    const r = await rig(t);
    assert.equal((await r.update('1.36')).status, 200);
    assert.equal(r.running(), 'busybox:1.36');
    for (const res of await r.deleteBoth('busybox:1.35')) {
      const said = await refused(res, 'image-previous');
      assert.match(said, /plain\/app's previous image/);
      assert.match(said, /released after plain's next successful update, or when the stack is deleted/);
    }
    assert.deepEqual(r.removed, []);
  });

  it('the next successful update releases it, and the new previous is kept', async (t) => {
    const r = await rig(t);
    assert.equal((await r.update('1.36')).status, 200);
    assert.equal((await r.update('1.37')).status, 200);
    assert.equal((await r.ui('DELETE', '/api/images/busybox%3A1.35')).status, 200);
    assert.deepEqual(r.removed, ['busybox:1.35']);
    await refused(await r.ui('DELETE', '/api/images/busybox%3A1.36'), 'image-previous');
  });

  it('an update that fails and rolls back does not make the failed image the previous one', async (t) => {
    const r = await rig(t, { failHealthOn: 'busybox:1.37' });
    assert.equal((await r.update('1.36')).status, 200);
    await r.update('1.37');
    assert.equal(r.running(), 'busybox:1.36', 'the update did not roll back');
    // The kept previous is still 1.35 (what a rollback of 1.36 would start), not the failed 1.37.
    await refused(await r.ui('DELETE', '/api/images/busybox%3A1.35'), 'image-previous');
    assert.equal((await r.ui('DELETE', '/api/images/busybox%3A1.37')).status, 200);
  });

  it('deleting the stack releases its previous image', async (t) => {
    const r = await rig(t);
    assert.equal((await r.update('1.36')).status, 200);
    r.db.forgetStackImagesAndRecipes('plain');
    assert.equal((await r.ui('DELETE', '/api/images/busybox%3A1.35')).status, 200);
  });

  it('a prune while an update waits for health is refused (409, naming the stack); nothing removed', async (t) => {
    const r = await rig(t, { tagMoves: true });
    const release = r.holdHealth();
    const updating = r.update('1.36');
    // Let the update reach its health wait (the held listContainers).
    for (let i = 0; i < 200 && r.running() !== 'busybox:1.36'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(r.running(), 'busybox:1.36');
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /plain/);
    assert.deepEqual(r.removed, []);
    assert.ok(!r.sideEffects().includes('pruneDanglingImages'));
    release();
    assert.equal((await updating).status, 200);
  });

  it('a prune after the update keeps the previous image when its tag moved away (a dangling layer)', async (t) => {
    const r = await rig(t, { tagMoves: true });
    assert.equal((await r.update('1.36')).status, 200);
    const res = await r.ui('POST', '/api/images/prune-dangling');
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { kept: string[] }).kept, [ID['1.35']]);
    assert.ok(!r.removed.includes(ID['1.35']!));
  });

  it('GET /images and the stack image list show it Reserved with the reason', async (t) => {
    const r = await rig(t);
    assert.equal((await r.update('1.36')).status, 200);
    const host = ((await (await r.ui('GET', '/api/images')).json()) as { images: HostImageInfo[] }).images.find((i) => i.id === ID['1.35']);
    assert.equal(host?.status, 'reserved');
    assert.match(String(host?.reservedReason), /plain\/app's previous image/);
    const listed = ((await (await r.ui('GET', '/api/stacks/plain/images')).json()) as { images: StackImageInfo[] }).images;
    assert.match(String(listed.find((i) => i.id === ID['1.35'])?.reservedReason), /plain\/app's previous image/);
    assert.equal(listed.find((i) => i.id === ID['1.37'])?.reservedReason ?? null, null);
  });
});

describe('R22: storage and UI', () => {
  it('a database from before the previous-image column still loads and records one', (t) => {
    const dbPath = path.join(tmpDir(t, 'quietus-old-db-'), 'quietus.db');
    const old = new DatabaseSync(dbPath);
    old.exec('CREATE TABLE service_images (stack TEXT NOT NULL, service TEXT NOT NULL, image_id TEXT NOT NULL, image_ref TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (stack, service))');
    old.prepare('INSERT INTO service_images VALUES (?, ?, ?, ?, ?)').run('plain', 'app', ID['1.35']!, 'busybox:1.35', at);
    old.close();
    const db = new QuietusDB(dbPath, '');
    assert.deepEqual(db.serviceImage('plain', 'app'), { imageId: ID['1.35'], ref: 'busybox:1.35' });
    db.setPreviousImage('plain', 'app', ID['1.35']!);
    assert.deepEqual(db.keptServiceImages().find((k) => k.previous), { stack: 'plain', service: 'app', imageId: ID['1.35'], previous: true });
  });

  it('a previous image for a service with no row yet is still recorded, and the service still reads as no last-run record', (t) => {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-prev-norow-'), 'quietus.db'), '');
    db.setPreviousImage('plain', 'app', ID['1.35']!);
    assert.deepEqual(db.keptServiceImages(), [{ stack: 'plain', service: 'app', imageId: ID['1.35'], previous: true }]);
    assert.equal(db.serviceImage('plain', 'app'), null);
    // A guarded write of the image seen running still lands over the placeholder row.
    db.setServiceImage('plain', 'app', ID['1.36']!, 'busybox:1.36', at);
    assert.deepEqual(db.serviceImage('plain', 'app'), { imageId: ID['1.36'], ref: 'busybox:1.36' });
    assert.equal(db.previousImage('plain', 'app'), ID['1.35']);
  });

  it('the stack image list shows a kept image as Reserved with no Delete; the kept prune notice is an info box', () => {
    const view = stacksViewSource();
    assert.match(view, /data-testid="stack-image-reserved"/);
    assert.match(view, /const unused = img\.inUseBy\.length === 0 && !img\.reservedReason;/);
    assert.match(view, /data-testid="prune-kept-note"/);
    assert.doesNotMatch(view, /setHostImageError\(`Kept /);
  });
});
