import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationConflictError, OperationLockManager, StoppingError } from '../src/server/locks.js';
import { STOP_WAIT_MS, stopper } from '../src/server/stop.js';
import { StackUpdater } from '../src/server/updater.js';
import { INTERRUPTED, INTERRUPTED_REPORTED } from '../src/shared/failed-update.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
};

describe('when Docker asks Quietus to stop', () => {
  it('idle: it goes at once, and only once', () => {
    const said: string[] = [];
    const stop = stopper({ locks: new OperationLockManager(), quiet: () => said.push('quiet'), exit: () => said.push('exit') });
    stop();
    stop();
    assert.deepEqual(said, ['quiet', 'exit']);
  });

  it('in the middle of work: nothing new starts, the work finishes, then it goes', async () => {
    const locks = new OperationLockManager();
    const g = gate();
    const done: string[] = [];
    const work = locks.withStackLock('app', 'update', async () => {
      await g.opened;
      // What the running work itself needs is still given: its own stack again, another stack, the host lock.
      await locks.withStackLockHeld('app', 'compose-up', async () => done.push('own'));
      await locks.withStackLock('other', 'wake', async () => done.push('other'));
      await locks.withGlobalLock('rehearsal', 'move', async () => done.push('host'));
    });
    stopper({ locks, quiet: () => done.push('quiet'), exit: () => done.push('exit') })();
    await assert.rejects(locks.withStackLock('new', 'update', async () => done.push('new')), (e) => e instanceof StoppingError && e instanceof OperationConflictError && e.status === 409);
    await assert.rejects(locks.withGlobalLock('prune', 'prune', async () => done.push('new')), StoppingError);
    await wait(150);
    assert.deepEqual(done, ['quiet'], 'it left while the update ran');
    g.open();
    await work;
    await wait(150);
    assert.deepEqual(done, ['quiet', 'own', 'other', 'host', 'exit']);
  });

  it('a scheduled backup counts as work, though it takes no lock', async () => {
    let busy = true;
    let gone = false;
    stopper({ locks: new OperationLockManager(), quiet: () => undefined, busy: () => busy, exit: () => (gone = true) })();
    await wait(150);
    assert.equal(gone, false);
    busy = false;
    await wait(150);
    assert.equal(gone, true);
  });

  it('no scheduled backup begins after it', async (t) => {
    const dir = tmpDir(t, 'quietus-stop-');
    const db = new QuietusDB(path.join(dir, 'q.db'));
    db.upsertDiscoveredContainers(['one', 'two'].map((n) => makeContainer({ name: n, stackName: n, serviceName: n, composeFile: path.join(dir, n, 'docker-compose.yml') })));
    for (const n of ['one', 'two']) db.updateStack(n, { backupSchedule: 'every-12h' });
    const begun = (stop: boolean) => {
      const docker = new UnlockedFakeDocker();
      const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
      const tried: string[] = [];
      t.mock.method(backups, 'createBackup', async (s: { name: string }) => {
        tried.push(s.name);
        // Docker asks in the middle of the first one.
        if (stop) backups.stopScheduler();
        throw new Error('not in this test');
      });
      t.mock.method(console, 'error', () => undefined);
      return backups.runDueScheduledBackups().then(() => tried);
    };
    assert.deepEqual(await begun(true), ['one']);
    for (const n of ['one', 'two']) db.updateStack(n, { lastScheduledBackupAt: null });
    assert.deepEqual(await begun(false), ['one', 'two']);
  });

  it("the longest wait is inside Docker's 10 seconds", () => assert.ok(STOP_WAIT_MS <= 8_000));

  it('an update that takes longer is cut, and the next start finds it marked as cut off, never as done', async (t) => {
    const dir = tmpDir(t, 'quietus-stop-');
    const stacksDir = path.join(dir, 'stacks');
    const composeFile = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0.0\n');
    const file = path.join(dir, 'q.db');
    const start = (docker: UnlockedFakeDocker) => {
      const db = new QuietusDB(file);
      const locks = new OperationLockManager();
      return { db, locks, updater: new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir, undefined, locks) };
    };
    const pulling = gate();
    const never = gate();
    t.after(never.open);
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      pullImage: async () => {
        pulling.open();
        await never.opened;
        throw new Error('the process was gone by now');
      },
      listContainers: async () => first.db.getStack('app')?.containers ?? [],
    });
    const first = start(docker);
    first.db.upsertDiscoveredContainers([makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile })]);
    first.db.updateStack('app', { tier: 'auto-all' });
    void first.locks.withStackLock('app', 'update', () => first.updater.executeUpdate(first.db.getStack('app')!, 'web', '2.0.0')).catch(() => undefined);
    await pulling.opened;

    // Docker may kill Quietus at any moment, so the record is there before the stop is even asked for.
    const onDisk = () => new QuietusDB(file).getStack('app')?.failedUpdates?.map((f) => f.message);
    assert.deepEqual(onDisk(), [INTERRUPTED]);
    const asked = Date.now();
    await new Promise<void>((exit) => stopper({ locks: first.locks, quiet: () => undefined, exit, waitMs: 300 })());
    assert.ok(Date.now() - asked >= 300, 'it did not wait for the update');
    assert.deepEqual(onDisk(), [INTERRUPTED]);

    const next = start(docker);
    assert.equal(next.updater.reportInterruptedUpdates(), 1);
    assert.match(next.db.listQueue().find((q) => q.stackName === 'app')?.summary ?? '', /web to 2\.0\.0 was cut off by a Quietus stop/);
    assert.deepEqual(next.db.getStack('app')?.failedUpdates?.map((f) => f.message), [INTERRUPTED_REPORTED]);
    // The new tag may be in the file by then; the old file is beside it, and the real start names it (leftoverEditBackups).
    const bak = fs.readdirSync(path.dirname(composeFile)).find((f) => f.endsWith('.bak'));
    assert.match(fs.readFileSync(path.join(path.dirname(composeFile), bak ?? 'none'), 'utf8'), /example\/app:1\.0\.0/);
  });
});
