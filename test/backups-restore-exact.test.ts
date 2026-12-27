import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { EscalationPayload } from '../src/server/notify.js';
import { StackUpdater } from '../src/server/updater.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * Fake `restic` and `docker` binaries first on PATH. Both append their arguments to `log`. restic keeps each backup's
 * files under `store` by snapshot ID (00000001, 00000002, ...) and restores exactly the ID it is given. docker reads
 * stdin and exits with `FAKE_DOCKER_EXIT` (stderr says why when non-zero).
 */
function fakeBins(t: TestContext, dir: string) {
  const bin = path.join(dir, 'bin');
  const store = path.join(dir, 'restic-store');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(store);
  fs.writeFileSync(
    path.join(bin, 'restic'),
    [
      '#!/bin/sh',
      `echo "restic $*" >> "${log}"`,
      'case "$1" in',
      '  backup)',
      `    n=$(( $(cat "${store}/n" 2>/dev/null || echo 0) + 1 )); echo $n > "${store}/n"; snap=$(printf "%08x" $n)`,
      '    for a; do last=$a; done',
      `    for f in "$last"/*; do cp "$f" "${store}/$snap.$(basename "$f")"; done`,
      '    echo \'{"message_type":"status"}\'',
      '    echo "{\\"message_type\\":\\"summary\\",\\"snapshot_id\\":\\"$snap\\"}" ;;',
      `  restore) mkdir -p "$4" && for f in "${store}/$2."*; do cp "$f" "$4/\${f##*/$2.}"; done ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bin, 'docker'),
    ['#!/bin/sh', `echo "docker $*" >> "${log}"`, `cat > "${path.join(dir, 'docker-stdin.txt')}"`, 'code=${FAKE_DOCKER_EXIT:-0}', '[ "$code" = 0 ] || echo "ERROR: database \\"app\\" is being accessed by other users" >&2', 'exit $code', ''].join('\n'),
    { mode: 0o755 },
  );
  const saved = { PATH: process.env.PATH, RESTIC_PASSWORD: process.env.RESTIC_PASSWORD, FAKE_DOCKER_EXIT: process.env.FAKE_DOCKER_EXIT };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.RESTIC_PASSWORD = 'test-only';
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

describe('R05: a restore gives that exact backup or a clear failure', () => {
  it('Restic: restoring the first of two backups passes its snapshot ID (never latest) and brings back its data', async (t) => {
    const dir = tmpDir(t, 'quietus-r05-');
    const bins = fakeBins(t, dir);
    const vol = path.join(dir, 'vol');
    fs.mkdirSync(vol);
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'myvol', mounts: [{ type: 'bind', source: vol, destination: '/data' }] })]);
    db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(dir, 'repo') });
    const docker = new UnlockedFakeDocker({ listContainers: async () => db.getStack('myvol')?.containers ?? [], containerLifecycle: async (_n, op) => op });
    const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
    const stack = db.getStack('myvol')!;

    fs.writeFileSync(path.join(vol, 'state.txt'), 'Tuesday '.repeat(20));
    const tuesday = await mgr.createBackup(stack, '1.0');
    fs.writeFileSync(path.join(vol, 'state.txt'), 'Wednesday '.repeat(20));
    const wednesday = await mgr.createBackup(stack, '1.1');
    assert.ok(tuesday && wednesday);
    assert.equal(tuesday.location, `restic://${path.join(dir, 'repo')}#00000001`);

    await mgr.restoreBackup(stack, tuesday.id);
    assert.equal(fs.readFileSync(path.join(vol, 'state.txt'), 'utf8'), 'Tuesday '.repeat(20));
    const restores = bins.calls().filter((c) => c.startsWith('restic restore'));
    assert.equal(restores.length, 1);
    assert.match(restores[0] ?? '', /^restic restore 00000001 --target /);
    assert.equal(bins.calls().some((c) => / latest( |$)/.test(c)), false, 'restic was asked for latest');
  });

  it('Restic: a record from before snapshot IDs were kept is refused with a clear message; restic restore never runs', async (t) => {
    const dir = tmpDir(t, 'quietus-r05-');
    const bins = fakeBins(t, dir);
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'myvol', mounts: [{ type: 'bind', source: dir, destination: '/data' }] })]);
    const old: BackupRecord = { id: 'old00001', stackName: 'myvol', driver: 'volume-tar', backend: 'restic', fromTag: '1.0', location: 'restic:///repo#quietus:myvol', sizeBytes: 100, createdAt: '2026-01-01T00:00:00Z', verified: true };
    db.addBackup(old);
    const mgr = new BackupManager(db, new UnlockedFakeDocker(), path.join(dir, 'backups'));
    await assert.rejects(mgr.restoreBackup(db.getStack('myvol')!, old.id), /before Quietus kept Restic snapshot IDs/);
    assert.deepEqual(bins.calls(), []);
    assert.ok(db.listWorkLogs().some((w) => w.outcome === 'error' && /Restore of backup old00001 \(1\.0\) FAILED/.test(w.summary)));
    assert.equal(db.listWorkLogs().some((w) => w.outcome === 'rolled-back'), false, 'a failed restore was logged as restored');
  });

  /** Stack `pg`: database `pg-db` and app `pg-app`, both running, with one plain SQL backup. */
  function pgStack(t: TestContext) {
    const dir = tmpDir(t, 'quietus-r05-');
    const bins = fakeBins(t, dir);
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16', envHints: { POSTGRES_USER: 'app' } }),
      makeContainer({ name: 'pg-app', stackName: 'pg', serviceName: 'app', image: 'example/app:1' }),
    ]);
    const sql = path.join(dir, 'dump.sql');
    fs.writeFileSync(sql, 'DROP DATABASE IF EXISTS app;\nCREATE DATABASE app;\n');
    db.addBackup({ id: 'pgb00001', stackName: 'pg', driver: 'postgres', backend: 'zstd', fromTag: '1', location: sql, sizeBytes: 50, createdAt: '2026-01-01T00:00:00Z', verified: true });
    const lifecycle: string[] = [];
    const docker = new UnlockedFakeDocker({
      listContainers: async () => db.getStack('pg')?.containers ?? [],
      containerLifecycle: async (name, op) => {
        lifecycle.push(`${op} ${name}`);
        return op;
      },
    });
    return { db, bins, dir, sql, lifecycle, mgr: new BackupManager(db, docker, path.join(dir, 'backups')), stack: db.getStack('pg')! };
  }

  it('Postgres: psql exiting non-zero is a failure in the result and the work log; the app stays stopped', async (t) => {
    const { db, bins, lifecycle, mgr, stack } = pgStack(t);
    process.env.FAKE_DOCKER_EXIT = '3';
    await assert.rejects(mgr.restoreBackup(stack, 'pgb00001'), /exit 3.*being accessed by other users.*Left stopped.*pg-app/s);
    const psql = bins.calls().find((c) => c.startsWith('docker exec'));
    assert.match(psql ?? '', /^docker exec -i pg-db psql -v ON_ERROR_STOP=1 -U app -d postgres$/);
    // The database is stopped too once its load failed, so a psql still running in it dies with it (R05 third review).
    assert.deepEqual(lifecycle, ['stop pg-app', 'stop pg-db'], 'the app was started on a partly restored database');
    const log = db.listWorkLogs().find((w) => w.stackName === 'pg');
    assert.equal(log?.outcome, 'error');
    assert.match(log?.summary ?? '', /Restore of backup pgb00001 \(1\) FAILED/);
  });

  it('Postgres: a restore that applies stops the app first and starts it after', async (t) => {
    const { db, lifecycle, mgr, stack } = pgStack(t);
    process.env.FAKE_DOCKER_EXIT = '0';
    await mgr.restoreBackup(stack, 'pgb00001');
    assert.deepEqual(lifecycle, ['stop pg-app', 'start pg-app']);
    assert.equal(db.listWorkLogs().find((w) => w.stackName === 'pg')?.outcome, 'rolled-back');
  });

  it('an update whose rollback restore fails: outcome rollback-failed, one escalation, the stack stopped and never started again', async (t) => {
    const dir = tmpDir(t, 'quietus-r05-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  app:\n    image: example/app:1.0\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath })]);
    const record = db.updateStack('app', {
      tier: 'auto-minor',
      tags: ['window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: { serviceName: 'app', containerName: 'app', currentTag: '1.0', newTag: '1.1', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
    })!;
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      composeUp: async () => 'up',
      composeStop: async () => 'stopped',
      listContainers: async () => [{ ...makeContainer({ name: 'app' }), state: 'exited', health: 'unhealthy', exitCode: 1 }],
    });
    class FailingRestore extends BackupManager {
      override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
        const b: BackupRecord = { id: 'bk000001', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '1.0', location: '', sizeBytes: 1, createdAt: '', verified: true };
        db.addBackup(b);
        return b;
      }
      override async restoreBackup(): Promise<void> {
        throw new Error('Database restore failed (exit 3): ERROR: relation "users" already exists');
      }
    }
    const updater = new StackUpdater(db, docker, new FailingRestore(db, docker, path.join(dir, 'backups')), stacksDir);
    const escalations: string[] = [];
    // Object.assign, not `updater.escalate =`, so the same test typechecks against the code from before R05 (red run).
    Object.assign(updater, {
      escalate: async (p: EscalationPayload) => {
        escalations.push(`${p.stackName}: ${p.reason}`);
      },
    });
    assert.ok(record.pendingUpdate);
    assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0)), 1);
    assert.equal(escalations.length, 1, 'one escalation');
    assert.match(escalations[0] ?? '', /^app: Rollback of app after failed update to 1\.1 FAILED/);

    assert.equal(docker.called().filter((m) => m === 'composeUp').length, 1, 'the stack was started again after the failed restore');
    // After the stop only the round-5 restart-policy pinning runs (it reads the project's containers and sets policies).
    assert.equal(docker.called().filter((m) => !['listContainers', 'composeProjectMembers', 'restartPolicy', 'setRestartPolicy'].includes(m)).at(-1), 'composeStop');
    const failed = db.listWorkLogs().filter((w) => w.outcome === 'rollback-failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0]?.summary ?? '', /backup bk000001 did not restore; the stack is stopped/);
    assert.equal(db.listWorkLogs().some((w) => w.outcome === 'rolled-back'), false);
    // R05 FIX: no agent item for a failed rollback; the stack is held and the escalation is the alert.
    assert.deepEqual(db.listQueue().filter((q) => q.stackName === 'app'), [], 'an agent item was queued for a failed rollback');
    assert.match(db.getStack('app')?.hold?.reason ?? '', /^Rollback of app after failed update to 1\.1 FAILED/);
  });

  it('Postgres: the dump is loaded without the DROP/CREATE lines of the role psql restores as; every other line goes in', async (t) => {
    const { dir, sql, mgr, stack } = pgStack(t);
    process.env.FAKE_DOCKER_EXIT = '0';
    const dump = [
      'DROP DATABASE IF EXISTS app;',
      'DROP ROLE IF EXISTS app;',
      'DROP ROLE IF EXISTS "app";',
      'DROP ROLE IF EXISTS other;',
      'CREATE ROLE app;',
      'ALTER ROLE app WITH SUPERUSER LOGIN;',
      'CREATE ROLE other;',
      "INSERT INTO t VALUES ('DROP ROLE IF EXISTS app;');",
      'CREATE DATABASE app;',
    ];
    fs.writeFileSync(sql, `${dump.join('\n')}\n`);
    await mgr.restoreBackup(stack, 'pgb00001');
    const sent = fs.readFileSync(path.join(dir, 'docker-stdin.txt'), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(sent, [dump[0], dump[3], dump[5], dump[6], dump[7], dump[8]]);
  });
});
