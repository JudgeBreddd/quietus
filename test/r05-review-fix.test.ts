import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter } from '../src/server/agent-api.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { decideUpdateAction, parseWatcherPayload } from '../src/server/watchers.js';
import type { BackupRecord, ContainerRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** Settles a promise either way, so code from before the fix fails on the assertions, not on a throw. */
const settle = <T>(p: Promise<T>) =>
  p.then(
    (res) => ({ res, err: null }),
    (err: unknown) => ({ res: null, err: err instanceof Error ? err.message : String(err) }),
  );

/** Sets the stack's hold through the database when the code has one (a seam that typechecks before the fix). */
function hold(db: QuietusDB, stackName: string, reason: string) {
  const set: unknown = Reflect.get(db, 'setStackHold');
  if (typeof set === 'function') set.call(db, stackName, { reason, since: '2026-01-02T00:00:00.000Z' });
}

/**
 * Stack `myvol` (container myvol, bind `vol` at /data) and a backup manager. docker.listContainers answers what the
 * database knows plus `extra` (started since the last scan); each stop and start is logged with whether `probe` existed.
 */
function folderStack(t: TestContext) {
  const dir = tmpDir(t, 'quietus-r05fix-');
  const vol = path.join(dir, 'vol');
  fs.mkdirSync(path.join(vol, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(vol, 'state.json'), '{"v":1}');
  fs.writeFileSync(path.join(vol, 'nested', 'note.txt'), 'kept');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'myvol', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vol, destination: '/data' }] })]);
  const extra: ContainerRecord[] = [];
  const ops: string[] = [];
  const probe = path.join(vol, 'new.txt');
  const docker = new UnlockedFakeDocker({
    listContainers: async () => [...(db.getStack('myvol')?.containers ?? []), ...extra],
    containerLifecycle: async (name, op) => {
      ops.push(`${op} ${name}${fs.existsSync(probe) ? ' (new.txt present)' : ''}`);
      return op;
    },
  });
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  return { dir, vol, db, extra, ops, mgr, stack: () => db.getStack('myvol')! };
}

describe('R05 FIX P1-B: a folder restore empties exactly the recorded folder, after stopping what runs now', () => {
  it('a file and a -wal added after the backup are gone, a changed file is back, and a container started since the scan is stopped before the extract', async (t) => {
    const { vol, extra, ops, mgr, stack } = folderStack(t);
    const rec = await mgr.createBackup(stack(), '3.20');
    assert.ok(rec);
    fs.writeFileSync(path.join(vol, 'new.txt'), 'added after the backup');
    fs.writeFileSync(path.join(vol, 'app.db-wal'), 'wal written after the backup');
    fs.writeFileSync(path.join(vol, 'state.json'), '{"v":2}');
    extra.push(makeContainer({ name: 'late', stackName: 'myvol', serviceName: 'late' }));
    ops.length = 0;

    const out = await settle(mgr.restoreBackup(stack(), rec.id));
    assert.equal(out.err, null);
    assert.equal(fs.existsSync(path.join(vol, 'new.txt')), false, 'a file added after the backup survived the restore');
    assert.equal(fs.existsSync(path.join(vol, 'app.db-wal')), false, 'a -wal added after the backup survived the restore');
    assert.equal(fs.readFileSync(path.join(vol, 'state.json'), 'utf8'), '{"v":1}');
    assert.equal(fs.readFileSync(path.join(vol, 'nested', 'note.txt'), 'utf8'), 'kept');
    assert.ok(ops.includes('stop late (new.txt present)'), `the container started since the scan was not stopped before the extract: ${ops.join('; ')}`);
    assert.ok(ops.includes('start late'), `it was not started again: ${ops.join('; ')}`);
  });

  it('refuses, stopping nothing, when the container now mounts a different folder than the one recorded', async (t) => {
    const { dir, db, ops, mgr, stack } = folderStack(t);
    const rec = await mgr.createBackup(stack(), '3.20');
    assert.ok(rec);
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'precious.txt'), 'not from this backup');
    db.upsertDiscoveredContainers([makeContainer({ name: 'myvol', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: other, destination: '/data' }] })]);
    ops.length = 0;

    const out = await settle(mgr.restoreBackup(stack(), rec.id));
    assert.match(out.err ?? '', /backup came from .*refusing to empty it/);
    assert.deepEqual(ops, []);
    assert.deepEqual(fs.readdirSync(other), ['precious.txt']);
  });

  it('refuses, stopping and emptying nothing, a folder backup taken before the source folder was recorded', async (t) => {
    const { vol, db, ops, mgr, stack } = folderStack(t);
    const rec = await mgr.createBackup(stack(), '3.20');
    assert.ok(rec);
    const old: BackupRecord = { ...rec, id: 'old00001' };
    delete old.target;
    // R07 records list their folders in `mounts`; a record from before R05 had neither.
    Reflect.deleteProperty(old, 'mounts');
    db.addBackup(old);
    fs.writeFileSync(path.join(vol, 'new.txt'), 'added after the backup');
    ops.length = 0;

    const out = await settle(mgr.restoreBackup(stack(), old.id));
    assert.match(out.err ?? '', /Restore it by hand from /);
    assert.deepEqual(ops, []);
    assert.equal(fs.existsSync(path.join(vol, 'new.txt')), true);
  });

  it('never follows a symlink out: a recorded folder that is now a link is refused and its target untouched', async (t) => {
    const { dir, vol, ops, mgr, stack } = folderStack(t);
    const rec = await mgr.createBackup(stack(), '3.20');
    assert.ok(rec);
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'someone else');
    fs.renameSync(vol, path.join(dir, 'vol-moved'));
    fs.symlinkSync(outside, vol);
    ops.length = 0;

    const out = await settle(mgr.restoreBackup(stack(), rec.id));
    assert.match(out.err ?? '', /symlink/);
    assert.deepEqual(ops, []);
    assert.deepEqual(fs.readdirSync(outside), ['precious.txt']);
  });
});

/** Stack `app` (service web on example/app:1.0) on disk, with a backup-swap update to 2.0 that comes up healthy. */
function healthyUpdate(dir: string) {
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath })]);
  db.updateStack('app', { startupGraceSec: 1 });
  const ups: string[] = [];
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    composeUp: async () => {
      ups.push('up');
      return 'up';
    },
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
  const restored: string[] = [];
  class NoneBackups extends BackupManager {
    override async createBackup(stack: StackRecord, fromTag: string): Promise<BackupRecord | null> {
      const b: BackupRecord = { id: 'bk000001', stackName: stack.name, driver: 'none', backend: 'zstd', fromTag, location: '', sizeBytes: 0, createdAt: '', verified: false };
      db.addBackup(b);
      return b;
    }
    override async restoreBackup(_stack: StackRecord, backupId: string): Promise<void> {
      restored.push(backupId);
    }
  }
  const updater = new StackUpdater(db, docker, new NoneBackups(db, docker, path.join(dir, 'backups')), stacksDir);
  return { composePath, db, ups, restored, updater };
}

describe('R05 FIX P2: a stack held after a failed rollback gets no automatic work', () => {
  it('enqueue queues nothing, a watcher event only notifies, and executeUpdate refuses with the reason', async (t) => {
    const { db, ups, updater } = healthyUpdate(tmpDir(t, 'quietus-r05fix-'));
    hold(db, 'app', 'Rollback of web after failed update to 2.0 FAILED');
    assert.equal(db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'x' }), null);
    assert.deepEqual(db.listQueue(), []);

    const ev = parseWatcherPayload('wud', { name: 'app', image: { name: 'example/app', tag: { value: '1.0.0' } }, result: { tag: '1.0.1' } });
    assert.ok(ev);
    assert.equal(decideUpdateAction({ ...db.getStack('app')!, tier: 'auto-all' }, ev), 'notify-only');

    const out = await settle(updater.executeUpdate(db.getStack('app')!, 'web', '2.0'));
    assert.equal(out.res?.ok, false);
    assert.match(out.res?.message ?? '', /on hold .*Rollback of web after failed update to 2\.0 FAILED/);
    assert.deepEqual(ups, [], 'a held stack was brought up');
  });

  it('a watcher event for a held stack built by makeStack only notifies', () => {
    const ev = parseWatcherPayload('wud', { name: 'n8n', image: { name: 'n8nio/n8n', tag: { value: '2.45.7' } }, result: { tag: '3.0.0' } });
    assert.ok(ev);
    assert.equal(decideUpdateAction(makeStack({ name: 'n8n', tier: 'auto-minor', hold: { reason: 'r', since: '2026-01-02T00:00:00.000Z' } }), ev), 'notify-only');
  });

  it("the agent API refuses compose.up and stack.restart on a held stack with the plain reason", async (t) => {
    const dir = tmpDir(t, 'quietus-r05fix-');
    const stacksDir = path.join(dir, 'stacks');
    createStackOnDisk(stacksDir, 'app', 'services:\n  app:\n    image: nginx:1.25\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c10', name: 'app-web', stackName: 'app', serviceName: 'app', image: 'nginx:1.25', currentTag: '1.25', composeFile: path.join(stacksDir, 'app', 'docker-compose.yml') })]);
    db.updateStack('app', { apiTier: 'L3' });
    const touched: string[] = [];
    const docker = new UnlockedFakeDocker({
      restartContainer: async (name: string) => {
        touched.push(`restart ${name}`);
      },
      composeUp: async () => {
        touched.push('up');
        return 'up';
      },
    });
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    const updater = new StackUpdater(db, docker, backups, stacksDir);
    const events = new EventHub();
    class OneTokenWorker extends WorkQueueWorker {
      override validateAgentToken(token: string) {
        return token === 'valid-tok' ? { stackName: 'app', queueId: 'q-test', mode: 'live' as const } : null;
      }
    }
    const worker = new OneTokenWorker(db, docker, updater, events, 'http://127.0.0.1:1', 'http://127.0.0.1:1');
    const app = createAgentApiRouter({ db, docker, backups, updater, worker, events, stacksDir, locks: new OperationLockManager() });
    const action = (body: unknown) =>
      app.request('/action', { method: 'POST', headers: { Authorization: 'Bearer valid-tok', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    hold(db, 'app', 'Rollback of app FAILED');

    for (const [name, params] of [['stack.restart', { container: 'app-web' }], ['compose.up', {}]] as const) {
      const res = await action({ stack: 'app', action: name, params });
      assert.equal(res.status, 409, `${name} was not refused`);
      const body = (await res.json()) as { error?: string; message?: string };
      assert.equal(body.error, 'stack-on-hold');
      assert.match(body.message ?? '', /on hold .*Rollback of app FAILED/);
    }
    assert.deepEqual(touched, []);
  });

  it('the operator API clears the hold (lifecycle-ops) and refuses a hold sent in a stack PATCH', async (t) => {
    const dir = tmpDir(t, 'quietus-r05fix-');
    const stacksDir = path.join(dir, 'stacks');
    createStackOnDisk(stacksDir, 'demo', 'services:\n  demo:\n    image: nginx:alpine\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c3', name: 'demo', image: 'nginx:alpine', currentTag: 'alpine', composeFile: path.join(stacksDir, 'demo', 'docker-compose.yml') })]);
    const locks = new OperationLockManager();
    const app = createOperatorApiRouter({ db, docker: new UnlockedFakeDocker(), events: new EventHub(), stacksDir, locks });
    db.updateSettings({ operatorApiEnabled: true });
    const key = (scope: 'read' | 'lifecycle-ops' | 'full-access') => ({ Authorization: `Bearer ${db.createOperatorApiKey({ name: scope, scope, allowEnvAccess: false }).rawKey}` });
    hold(db, 'demo', 'Rollback of demo FAILED');

    const patch = await app.request('/stacks/demo', { method: 'PATCH', headers: { ...key('full-access'), 'Content-Type': 'application/json' }, body: JSON.stringify({ hold: null }) });
    assert.equal(patch.status, 400);
    assert.equal((await app.request('/stacks/demo/hold/clear', { method: 'POST', headers: key('read') })).status, 403);
    assert.ok(db.getStack('demo')?.hold, 'the hold is gone without a clear');

    // A restore in flight holds the stack lock (and shows a hold): the clear answers 409 and leaves the hold.
    let finish = () => {};
    const restore = locks.withStackLock('demo', 'restore', () => new Promise<void>((resolve) => (finish = resolve)));
    const busy = await app.request('/stacks/demo/hold/clear', { method: 'POST', headers: key('lifecycle-ops') });
    assert.equal(busy.status, 409);
    assert.match(((await busy.json()) as { error: string }).error, /restore in progress/);
    assert.ok(db.getStack('demo')?.hold, 'a clear during a restore removed the hold');
    finish();
    await restore;

    assert.equal((await app.request('/stacks/demo/hold/clear', { method: 'POST', headers: key('lifecycle-ops') })).status, 200);
    assert.equal(db.getStack('demo')?.hold ?? null, null);
    assert.ok(db.listWorkLogs().some((w) => w.stackName === 'demo' && /Hold cleared/.test(w.summary)), 'the clear is not in the work log');
  });
});

describe('R05 FIX P3: bookkeeping after a healthy update', () => {
  it('a database write that throws after a healthy update neither fails nor rolls it back', async (t) => {
    const { composePath, db, restored, updater } = healthyUpdate(tmpDir(t, 'quietus-r05fix-'));
    // R14: the pending update is cleared per service (db.clearPendingUpdate).
    db.clearPendingUpdate = () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    const realLog = db.addWorkLog.bind(db);
    db.addWorkLog = (entry) => {
      if (entry.outcome === 'updated') throw new Error('SQLITE_BUSY: database is locked');
      return realLog(entry);
    };

    const out = await settle(updater.executeUpdate(db.getStack('app')!, 'web', '2.0'));
    assert.equal(out.err, null, `the healthy update threw: ${out.err}`);
    assert.equal(out.res?.ok, true);
    assert.deepEqual(restored, [], 'a healthy update was rolled back');
    assert.match(fs.readFileSync(composePath, 'utf8'), /image: example\/app:2\.0/);
    assert.deepEqual(db.getStack('app')?.failedUpdates ?? [], [], 'a healthy update was recorded as failed');
    const errors = db.listWorkLogs().filter((w) => w.stackName === 'app' && w.outcome === 'error').map((w) => w.summary);
    assert.ok(errors.some((s) => /Clearing the pending update/.test(s)), `the failed write is not in the work log: ${errors.join('; ')}`);
  });
});
