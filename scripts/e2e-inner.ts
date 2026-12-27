/**
 * Checks 1-5 of scripts/e2e-live.ts. They run inside one container of the image under test, against its built
 * server code. This file is typed against the source (`pnpm run typecheck` covers it), so a new required field on
 * StackRecord or ContainerRecord breaks the build here too: the records come from test/helpers/make-stack.ts.
 * e2e-live.ts transpiles it at run time, pointing `../src/server/*.js` at `/app/dist/server/*.js` and the helpers
 * at transpiled copies beside it. Not run by `pnpm test`: it needs a Docker host and the containers e2e-live.ts starts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { DockerClient } from '../src/server/docker.js';
import { fileGuardNote } from '../src/server/guard.js';
import { runShadowDryRun } from '../src/server/shadow.js';
import { StackUpdater } from '../src/server/updater.js';
import { isWithinUpdateWindow } from '../src/server/watchers.js';
import { FakeDocker } from '../test/helpers/fake-docker.js';
import { makeContainer, makeStack } from '../test/helpers/make-stack.js';

const root = '/tmp/quietus-e2e-inner';
const stacksDir = path.join(root, 'stacks');
const backupsDir = path.join(root, 'backups');
fs.mkdirSync(backupsDir, { recursive: true });

const db = new QuietusDB(path.join(root, 'quietus.db'));
const docker = new DockerClient('/var/run/docker.sock', () => db.listStacks(), { declared: db, note: fileGuardNote(db) });
const backups = new BackupManager(db, docker, backupsDir);
const now = () => new Date().toISOString();

// 1. Live Postgres 16 backup -> destructive v2 migration -> clean restore
{
  db.updateSettings({ backupBackend: 'zstd' });
  const pgStack = makeStack({
    name: 'e2e-pg',
    backupDriver: 'postgres',
    startupGraceSec: 30,
    containers: [makeContainer({
      id: 'pg-e2e',
      name: 'quietus-e2e-pg',
      stackName: 'e2e-pg',
      serviceName: 'db',
      image: 'postgres:16-alpine',
      currentTag: '16-alpine',
      exitCode: 0,
      startedAt: now(),
      envHints: { POSTGRES_USER: 'appuser' },
    })],
  });
  db.upsertDiscoveredContainers(pgStack.containers);
  execFileSync('docker', ['exec', 'quietus-e2e-pg', 'psql', '-U', 'appuser', '-d', 'appdb', '-c',
    "CREATE TABLE items (id INT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO items VALUES (1, 'v1-alpha'), (2, 'v1-beta');"]);
  const bkp = await backups.createBackup(pgStack, '16-alpine');
  assert.ok(bkp && bkp.driver === 'postgres' && bkp.sizeBytes > 100);
  execFileSync('docker', ['exec', 'quietus-e2e-pg', 'psql', '-U', 'appuser', '-d', 'appdb', '-c',
    "DELETE FROM items; INSERT INTO items VALUES (99, 'corrupted-v2'); ALTER TABLE items ADD COLUMN broken_v2 TEXT;"]);
  await backups.restoreBackup(pgStack, bkp.id);
  const rows = execFileSync('docker', ['exec', 'quietus-e2e-pg', 'psql', '-U', 'appuser', '-d', 'appdb', '-tAc',
    'SELECT id, name FROM items ORDER BY id;'], { encoding: 'utf8' }).trim();
  assert.equal(rows, '1|v1-alpha\n2|v1-beta');
  console.log('PASS 1 | Live Postgres 16 backup + destructive migration rollback (' + bkp.sizeBytes + ' B)');
}

// 2. Live MariaDB 11 -> Restic encrypted snapshot -> destructive v2 migration -> Restic restore
{
  db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(backupsDir, 'restic') });
  const mysqlStack = makeStack({
    name: 'e2e-mysql',
    backupDriver: 'mysql',
    startupGraceSec: 30,
    containers: [makeContainer({
      id: 'mysql-e2e',
      name: 'quietus-e2e-mariadb',
      stackName: 'e2e-mysql',
      serviceName: 'db',
      image: 'mariadb:11',
      currentTag: '11',
      exitCode: 0,
      startedAt: now(),
    })],
  });
  db.upsertDiscoveredContainers(mysqlStack.containers);
  execFileSync('docker', ['exec', 'quietus-e2e-mariadb', 'mariadb', '-uroot', '-prootpass', '-e',
    "CREATE DATABASE shop; USE shop; CREATE TABLE orders (id INT PRIMARY KEY, sku VARCHAR(50)); INSERT INTO orders VALUES (1, 'v1-widget'), (2, 'v1-gadget');"]);
  const bkp = await backups.createBackup(mysqlStack, '11');
  assert.ok(bkp && bkp.backend === 'restic' && bkp.sizeBytes > 100);
  execFileSync('docker', ['exec', 'quietus-e2e-mariadb', 'mariadb', '-uroot', '-prootpass', '-e',
    "USE shop; DELETE FROM orders; INSERT INTO orders VALUES (77, 'corrupted-v2');"]);
  await backups.restoreBackup(mysqlStack, bkp.id);
  const out = execFileSync('docker', ['exec', 'quietus-e2e-mariadb', 'mariadb', '-N', '-B', '-uroot', '-prootpass', '-e',
    'SELECT id, sku FROM shop.orders ORDER BY id;'], { encoding: 'utf8' }).trim();
  assert.equal(out, '1\tv1-widget\n2\tv1-gadget');
  console.log('PASS 2 | Live MariaDB 11 Restic backup + destructive migration rollback (' + bkp.sizeBytes + ' B)');
}

// 3. Live Named Docker Volume via docker cp | zstd
{
  db.updateSettings({ backupBackend: 'zstd' });
  const volStack = makeStack({
    name: 'e2e-vol',
    backupDriver: 'volume-tar',
    startupGraceSec: 30,
    containers: [makeContainer({
      id: 'vol-e2e',
      name: 'quietus-e2e-vol',
      stackName: 'e2e-vol',
      serviceName: 'app',
      image: 'alpine:latest',
      currentTag: 'latest',
      exitCode: 0,
      startedAt: now(),
      mounts: [{ type: 'volume', source: '/var/lib/docker/volumes/quietus-e2e-vol-data/_data', destination: '/data' }],
    })],
  });
  db.upsertDiscoveredContainers(volStack.containers);
  execFileSync('docker', ['exec', 'quietus-e2e-vol', 'sh', '-c', 'mkdir -p /data/sub && printf "v1-config" > /data/sub/app.conf']);
  const bkp = await backups.createBackup(volStack, 'latest');
  assert.ok(bkp && bkp.sizeBytes > 32);
  execFileSync('docker', ['exec', 'quietus-e2e-vol', 'sh', '-c', 'printf "corrupted-v2" > /data/sub/app.conf']);
  await backups.restoreBackup(volStack, bkp.id);
  const restored = execFileSync('docker', ['exec', 'quietus-e2e-vol', 'cat', '/data/sub/app.conf'], { encoding: 'utf8' });
  assert.equal(restored, 'v1-config');
  console.log('PASS 3 | Live Named-Volume docker cp | zstd backup + restore (' + bkp.sizeBytes + ' B)');
}

// 4. Live Shadow Dry-Run (real isolated internal network + container boot + auto-cleanup)
{
  const shadowStack = makeStack({
    name: 'e2e-shadow',
    tier: 'auto-minor',
    tags: ['shadow-dry-run'],
    backupDriver: 'none',
    startupGraceSec: 10,
    containers: [makeContainer({
      id: 'sh-1',
      name: 'quietus-e2e-vol',
      stackName: 'e2e-shadow',
      serviceName: 'app',
      image: 'alpine:latest',
      currentTag: 'latest',
      exitCode: 0,
      startedAt: now(),
    })],
  });
  const res = await runShadowDryRun(docker, shadowStack, 'app', 'alpine:latest', 3);
  assert.equal(res.ok, true, res.summary);
  const leftover = execFileSync('docker', ['ps', '-a', '--filter', 'name=quietus-shadow-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
  assert.equal(leftover, '', 'Expected zero leftover shadow containers');
  console.log('PASS 4 | Live Shadow Dry-Run verified & cleaned up (' + res.summary + ')');
}

// 5. Update-Window scheduling tag deferral + execution
{
  const composePath = createStackOnDisk(stacksDir, 'e2e-win', 'services:\n  app:\n    image: alpine:3.19\n');
  db.upsertDiscoveredContainers([makeContainer({
    id: 'win-1',
    name: 'e2e-win-app',
    stackName: 'e2e-win',
    serviceName: 'app',
    image: 'alpine:3.19',
    currentTag: '3.19',
    exitCode: 0,
    startedAt: now(),
    composeFile: composePath,
  })]);
  db.updateStack('e2e-win', {
    tier: 'auto-minor',
    tags: ['blue-green', 'window:02-05'],
    startupGraceSec: 1,
    pendingUpdate: {
      serviceName: 'app',
      containerName: 'e2e-win-app',
      currentTag: '3.19',
      newTag: '3.20',
      semverDiff: 'minor',
      watcher: 'wud',
      detectedAt: now(),
    },
  });
  assert.equal(isWithinUpdateWindow(['window:02-05'], new Date(2026, 11, 8, 15, 0)).allowed, false);
  assert.equal(isWithinUpdateWindow(['window:02-05'], new Date(2026, 11, 8, 3, 0)).allowed, true);
  // Strict fake: any Docker call beyond these five throws, as the hand-made object it replaces did.
  const fakeDocker = new FakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'ok',
    composeUp: async () => 'ok',
    serviceShape: async () => new Map(),
    listContainers: async () => {
      const s = db.getStack('e2e-win');
      assert.ok(s, 'stack e2e-win is in the database');
      return s.containers;
    },
  });
  const updater = new StackUpdater(db, fakeDocker, backups, stacksDir);
  assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 15, 0)), 0);
  assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0)), 1);
  // The count is attempts, not successes (executeUpdate turns a failure into a health-fix item): check the result.
  const after = db.getStack('e2e-win');
  assert.ok(after, 'stack e2e-win is in the database');
  assert.equal(after.pendingUpdate, null, 'the pending update was applied, not left pending');
  assert.match(fs.readFileSync(composePath, 'utf8'), /image:\s*alpine:3\.20\b/, 'the compose file now has tag 3.20');
  assert.deepEqual(db.listQueue(200).filter((q) => q.stackName === 'e2e-win' && q.kind === 'health-fix').map((q) => q.summary), [],
    'no health-fix item for e2e-win (that would mean the update failed)');
  console.log('PASS 5 | Update-Window tag deferred at 15:00 & executed at 03:00');
}
