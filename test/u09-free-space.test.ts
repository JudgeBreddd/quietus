import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { EscalationPayload } from '../src/server/notify.js';
import { StackUpdater } from '../src/server/updater.js';
import type { PendingUpdate, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** U09: an auto-all stack with a data folder and a waiting update, on a disk with `free` bytes left. */
function rig(t: TestContext, free: number, patch: Partial<StackRecord> = {}) {
  const dir = tmpDir(t, 'quietus-u09-');
  const stacksDir = path.join(dir, 'stacks');
  const composeFile = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0.0\n');
  const db = new QuietusDB(path.join(dir, 'q.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile, mounts: [{ type: 'bind', source: dir, destination: '/data' }] }),
  ]);
  const pendingUpdate: PendingUpdate = { serviceName: 'web', containerName: 'app', currentTag: '1.0.0', newTag: '1.1.0', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() };
  db.updateStack('app', { tier: 'auto-all', startupGraceSec: 1, backupDriver: 'volume-tar', pendingUpdate, ...patch });
  const acts: string[] = [];
  const act = (name: string) => async () => (acts.push(name), name);
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: act('pull'),
    containerLifecycle: act('lifecycle'),
    composeUp: act('up'),
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
  const disk = { free };
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  backups.freeBytes = () => disk.free;
  backups.createBackup = async () => null;
  const updater = new StackUpdater(db, docker, backups, stacksDir);
  const alerts: EscalationPayload[] = [];
  updater.escalate = async (p) => void alerts.push(p);
  const backedUp = (sizeBytes: number) =>
    db.addBackup({ id: 'b1', stackName: 'app', driver: 'volume-tar', backend: 'zstd', fromTag: '0.9.0', location: '/x', sizeBytes, verified: true, createdAt: new Date().toISOString() });
  const stack = () => db.getStack('app')!;
  return { db, updater, acts, alerts, disk, backedUp, stack, pendingUpdate };
}

describe('U09: free space is checked before an update starts', () => {
  it('too little: nothing is pulled or stopped, one alert names the disk, the update stays pending and is not a failure', async (t) => {
    const r = rig(t, GB - 1);
    await r.updater.runDueWindowedUpdates();
    await r.updater.runDueWindowedUpdates();
    // A watcher that reports the update again stores it afresh, without the hold's reason: still one alert.
    r.db.updateStack('app', { pendingUpdate: r.pendingUpdate });
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.acts.join(), '');
    assert.equal(r.alerts.length, 1, JSON.stringify(r.alerts));
    assert.match(r.alerts[0]!.reason, /disk that holds the backups/);
    assert.match(r.stack().pendingUpdate?.recipeHold?.reason ?? '', /disk that holds the backups/);
    assert.deepEqual(r.stack().failedUpdates ?? [], []);
    assert.deepEqual(r.db.listQueue(10), []);
  });

  it('it runs by itself once there is room, and the next full disk is news again', async (t) => {
    const r = rig(t, 0);
    await r.updater.runDueWindowedUpdates();
    r.disk.free = GB;
    await r.updater.runDueWindowedUpdates();
    assert.ok(r.acts.includes('up'), r.acts.join(', '));
    assert.equal(r.stack().pendingUpdate ?? null, null);
    r.disk.free = 0;
    r.db.updateStack('app', { pendingUpdate: { ...r.pendingUpdate, newTag: '1.2.0' } });
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.alerts.length, 2);
  });

  it('with a backup on record the need is twice its size', async (t) => {
    const r = rig(t, 199 * MB);
    r.backedUp(100 * MB);
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.acts.join(), '');
    r.disk.free = 200 * MB;
    await r.updater.runDueWindowedUpdates();
    assert.ok(r.acts.includes('up'));
  });

  it("the owner's click gets the reason back and sends no alert", async (t) => {
    const r = rig(t, 0);
    const res = await r.updater.executeUpdate(r.stack(), 'web', '1.1.0', undefined, { clicked: true });
    assert.match(res.held ?? '', /disk that holds the backups/);
    assert.deepEqual([r.acts, r.alerts], [[], []]);
  });

  it('a stack that takes no backup is not held', async (t) => {
    for (const patch of [{ backupDriver: 'none' }, { tags: ['blue-green'] }] as Partial<StackRecord>[]) {
      const r = rig(t, 0, patch);
      await r.updater.runDueWindowedUpdates();
      assert.ok(r.acts.includes('up'), JSON.stringify(patch));
    }
  });

  it('the free space is read before the backup folder exists', (t) => {
    const dir = tmpDir(t, 'quietus-u09-dir-');
    const b = new BackupManager(new QuietusDB(path.join(dir, 'q.db')), new UnlockedFakeDocker({}), path.join(dir, 'not', 'yet'));
    assert.equal(b.hasRoom(1), true);
    assert.equal(b.hasRoom(Number.MAX_SAFE_INTEGER), false);
  });
});
