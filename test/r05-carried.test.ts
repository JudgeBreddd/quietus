import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk, writeJailedStackFile } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { StackUpdater } from '../src/server/updater.js';
import { INTERRUPTED } from '../src/shared/failed-update.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** Stack `app` (service web on example/app:1.0) on disk, with a backup-swap update to 2.0 that comes up healthy. */
function healthyUpdate(dir: string) {
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath })]);
  db.updateStack('app', { startupGraceSec: 1 });
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    composeUp: async () => 'up',
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
  return { stacksDir, composePath, db, docker };
}

describe('R05 carried P3s from the R04 review', () => {
  it('P3-1: a prune that throws after a healthy update neither rolls it back nor hides its error; the .bak is gone', async (t) => {
    const dir = tmpDir(t, 'quietus-r05c-');
    const { stacksDir, composePath, db, docker } = healthyUpdate(dir);
    const restored: string[] = [];
    class PruneFailsOnce extends BackupManager {
      failed = false;
      override async createBackup(stack: StackRecord, fromTag: string): Promise<BackupRecord | null> {
        const b: BackupRecord = { id: 'bk000001', stackName: stack.name, driver: 'none', backend: 'zstd', fromTag, location: '', sizeBytes: 0, createdAt: '', verified: false };
        db.addBackup(b);
        return b;
      }
      override async restoreBackup(_stack: StackRecord, backupId: string): Promise<void> {
        restored.push(backupId);
      }
      override async pruneRetention(): Promise<number> {
        if (this.failed) return 0;
        this.failed = true;
        throw new Error('EIO: disk gave up while pruning');
      }
    }
    const updater = new StackUpdater(db, docker, new PruneFailsOnce(db, docker, path.join(dir, 'backups')), stacksDir);
    // Settled either way, so the code from before R05 (which rejects) fails on the assertions, not on a throw.
    const out = await updater.executeUpdate(db.getStack('app')!, 'web', '2.0').then(
      (res) => ({ res, err: null }),
      (err: unknown) => ({ res: null, err: err instanceof Error ? err.message : String(err) }),
    );
    assert.equal(out.err, null, `the healthy update threw: ${out.err}`);
    assert.equal(out.res?.ok, true);
    assert.deepEqual(restored, [], 'a healthy update was rolled back');
    assert.match(fs.readFileSync(composePath, 'utf8'), /image: example\/app:2\.0/);
    assert.deepEqual(db.getStack('app')?.failedUpdates ?? [], [], 'a healthy update was recorded as failed');
    const logs = db.listWorkLogs().filter((w) => w.stackName === 'app');
    assert.ok(logs.some((w) => w.outcome === 'updated'));
    assert.ok(logs.some((w) => w.outcome === 'error' && w.details === 'EIO: disk gave up while pruning'), 'the prune error is not in the work log');
    assert.deepEqual(fs.readdirSync(path.dirname(composePath)).filter((n) => n.endsWith('.bak')), [], 'the tag edit .bak was left behind');
  });

  it('P3-2: a new .env written by Quietus is 0600; any other new stack file follows the umask', (t) => {
    const dir = tmpDir(t, 'quietus-r05c-');
    const stackDir = path.join(dir, 'app');
    fs.mkdirSync(stackDir);
    const reference = path.join(dir, 'reference.txt');
    fs.writeFileSync(reference, 'x');
    const umaskMode = fs.statSync(reference).mode & 0o777;
    const { target: conf } = writeJailedStackFile(stackDir, 'config/app.yml', 'a: 1\n');
    assert.equal((fs.statSync(conf).mode & 0o777).toString(8), umaskMode.toString(8), 'a new stack file did not follow the umask');
    const { target: env } = writeJailedStackFile(stackDir, '.env', 'A=1\n');
    assert.equal((fs.statSync(env).mode & 0o777).toString(8), '600');
  });

  it('P3-4: an update cut off by a stop names the .bak files its tag edit left beside the compose file, not older ones', (t) => {
    const dir = tmpDir(t, 'quietus-r05c-');
    const { stacksDir, composePath, db, docker } = healthyUpdate(dir);
    const stackDir = path.dirname(composePath);
    const old = path.join(stackDir, 'docker-compose.yml.2026-01-01T00-00-00-000Z.bak');
    fs.writeFileSync(old, 'x');
    fs.utimesSync(old, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    // The cut-off update started at 2026-01-02T00:00:00Z (before this process started): only exact names stamped
    // between then and the process start count. Later stamps (an operator's save after the restart) and other names do not.
    const failedAt = '2026-01-02T00:00:00.000Z';
    fs.writeFileSync(path.join(stackDir, '.env.2026-01-02T00-00-05-000Z.bak'), 'TAG=1.0\n');
    fs.writeFileSync(path.join(stackDir, 'docker-compose.yml.2026-01-02T00-00-05-000Z.bak'), 'services: {}\n');
    fs.writeFileSync(path.join(stackDir, 'notes.txt.2026-01-02T00-00-05-000Z.bak'), 'x');
    fs.writeFileSync(path.join(stackDir, 'docker-compose.yml.2026-01-02T00-00-05-000Z.bak.old'), 'x');
    fs.writeFileSync(path.join(stackDir, 'my-docker-compose.yml.2026-01-02T00-00-05-000Z.bak'), 'x');
    fs.writeFileSync(path.join(stackDir, 'docker-compose.yml.2099-01-01T00-00-00-000Z.bak'), 'x');
    db.updateStack('app', { failedUpdates: [{ serviceName: 'web', tag: '2.0', failedAt, message: INTERRUPTED }] });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    assert.equal(updater.reportInterruptedUpdates(), 1);
    const summary = db.listQueue().find((q) => q.stackName === 'app')?.summary ?? '';
    assert.match(summary, /is (?:docker-compose\.yml\.2026-01-02T00-00-05-000Z\.bak, \.env|\.env\.2026-01-02T00-00-05-000Z\.bak, docker-compose)/);
    assert.match(summary, /restore it by hand/);
    assert.doesNotMatch(summary, /2026-01-01|2099|notes\.txt|\.bak\.old|my-docker/);
  });
});
