import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { ARCHIVE_MOUNT_SH, type DockerApi } from '../src/server/docker.js';
import { OperationLockManager } from '../src/server/locks.js';
import { StackUpdater } from '../src/server/updater.js';
import { DEFAULT_API_TIERS } from '../src/shared/api-tiers.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

// R12: an update stops the stack before its backup, and a live SQLite database is archived as a snapshot.

interface RigOpts {
  containers?: Array<Partial<ContainerRecord> & Pick<ContainerRecord, 'name' | 'serviceName'>>;
  stack?: Partial<StackRecord>;
  docker?: (calls: string[], state: Map<string, string>) => Partial<DockerApi>;
}

/** Stack `app` (web with a data folder, plus `worker`), a fake Docker that keeps each container's state and logs every step. */
function rig(t: TestContext, opts: RigOpts = {}) {
  const dir = tmpDir(t, 'quietus-r12-');
  const stacksDir = path.join(dir, 'stacks');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.txt'), 'v1');
  const given = opts.containers ?? [
    { name: 'app-web', serviceName: 'web', image: 'example/web:1.0.0', currentTag: '1.0.0', mounts: [{ type: 'bind' as const, source: data, destination: '/data' }] },
    { name: 'app-worker', serviceName: 'worker', image: 'example/worker:1.0.0', currentTag: '1.0.0' },
  ];
  const composePath = createStackOnDisk(stacksDir, 'app', ['services:', ...given.flatMap((c) => [`  ${c.serviceName}:`, `    image: ${c.image}`])].join('\n') + '\n');
  const started = new Date().toISOString();
  const containers = given.map((c) => makeContainer({ stackName: 'app', composeFile: composePath, startedAt: started, ...c }));
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers(containers);
  const stack = db.updateStack('app', { startupGraceSec: 1, ...opts.stack })!;
  const calls: string[] = [];
  const state = new Map(containers.map((c) => [c.name, c.state as string]));
  const docker = new UnlockedFakeDocker({
    imageId: async () => null,
    composeConfigValidate: async () => (calls.push('validate'), { ok: true }),
    pullImage: async () => (calls.push('pull'), 'pulled'),
    serviceShape: async () => new Map(),
    composeUp: async (_target, service) => {
      calls.push(`up ${service}`);
      for (const c of containers) if (c.serviceName === service) state.set(c.name, 'running');
      return 'up';
    },
    containerLifecycle: async (name, op) => {
      calls.push(`${op} ${name}`);
      state.set(name, op === 'stop' ? 'exited' : 'running');
      return 'ok';
    },
    listContainers: async () => containers.map((c) => ({ ...c, state: state.get(c.name) as ContainerRecord['state'] })),
    archiveMount: async (mount, out) => {
      calls.push(`archive with ${[...state].filter(([, s]) => s === 'running').map(([n]) => n).join('+') || 'nothing'} running`);
      const r = spawnSync('tar', ['--zstd', '-cf', out, '-C', mount.source, '.'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    },
    ...opts.docker?.(calls, state),
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const steps = () => calls.filter((c) => c !== 'validate');
  return { db, stack, docker, backups, updater, locks, calls, steps, state, composePath, data };
}

describe('R12: an update stops the stack, backs it up, swaps, checks', () => {
  it('the order is pull, stop, backup, start the others, up; nothing is left on record', async (t) => {
    const r = rig(t);
    const res = await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.steps(), ['pull', 'stop app-web', 'stop app-worker', 'archive with nothing running', 'start app-worker', 'up web']);
    assert.ok(res.backupId);
    assert.deepEqual(r.db.backupStops(), {});
  });

  it('a container that was already stopped is neither stopped nor started', async (t) => {
    const r = rig(t);
    r.state.set('app-worker', 'exited');
    await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
    assert.ok(!r.calls.some((c) => /^(start|stop) app-worker$/.test(c)), r.calls.join(', '));
  });

  it('a failed pull stops nothing and takes no backup', async (t) => {
    const r = rig(t, { docker: () => ({ pullImage: async () => Promise.reject(new Error('no such image')) }) });
    const res = await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
    assert.equal(res.ok, false);
    assert.equal(res.backupId, null);
    assert.deepEqual(r.steps(), []);
    assert.match(fs.readFileSync(r.composePath, 'utf8'), /example\/web:1\.0\.0/);
  });

  it('a failed backup puts the compose file back and starts everything again', async (t) => {
    const r = rig(t, { docker: () => ({ archiveMount: async () => Promise.reject(new Error('disk full')) }) });
    await assert.rejects(r.updater.executeUpdate(r.stack, 'web', '2.0.0'), /disk full/);
    assert.deepEqual(r.steps(), ['pull', 'stop app-web', 'stop app-worker', 'start app-web', 'start app-worker']);
    assert.match(fs.readFileSync(r.composePath, 'utf8'), /example\/web:1\.0\.0/);
    assert.deepEqual(r.db.backupStops(), {});
  });

  it('a container that shares the updated one\'s network and cannot start is recreated, and the work log says so', async (t) => {
    const r = rig(t, {
      docker: (calls) => ({
        containerLifecycle: async (name, op) => {
          calls.push(`${op} ${name}`);
          if (op === 'start') throw new Error('cannot join network of a non running container');
          return 'ok';
        },
      }),
    });
    const res = await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.steps().slice(-4), ['start app-worker', 'up web', 'start app-worker', 'up worker']);
    assert.ok(r.db.listWorkLogs(50).some((w) => /Recreated worker/.test(w.summary)));
    assert.deepEqual(r.db.backupStops(), {});
  });

  it('a dumped database stays up for its dump; the app beside it is stopped', async (t) => {
    const r = rig(t, {
      containers: [
        { name: 'app-db', serviceName: 'db', image: 'postgres:16', currentTag: '16' },
        { name: 'app-web', serviceName: 'web', image: 'example/web:1.0.0', currentTag: '1.0.0' },
      ],
    });
    Object.assign(r.backups, { createBackup: async () => (r.calls.push('backup'), null) });
    await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
    assert.deepEqual(r.steps(), ['pull', 'stop app-web', 'backup', 'up web']);
  });

  for (const [what, opts] of [
    ['a stack that serves DNS', { containers: [{ name: 'app-web', serviceName: 'web', image: 'example/web:1.0.0', currentTag: '1.0.0', ports: ['53->53/udp'], mounts: [{ type: 'volume', name: 'v', source: 'v', destination: '/data' }] }] }],
    ['a stack with nothing to save', { containers: [{ name: 'app-web', serviceName: 'web', image: 'example/web:1.0.0', currentTag: '1.0.0' }] }],
    ['a custom backup command', { stack: { backupDriver: 'custom', customBackupCmd: 'true' } }],
    ['Quietus itself', { containers: [{ name: 'quietus', serviceName: 'web', image: 'example/web:1.0.0', currentTag: '1.0.0', mounts: [{ type: 'volume', name: 'v', source: 'v', destination: '/data' }] }] }],
    ['a stack tagged blue-green', { stack: { tags: ['blue-green'] } }],
  ] as Array<[string, RigOpts]>) {
    it(`${what} is not stopped`, async (t) => {
      const r = rig(t, opts);
      Object.assign(r.backups, { createBackup: async () => null });
      const res = await r.updater.executeUpdate(r.stack, 'web', '2.0.0');
      assert.equal(res.ok, true, res.message);
      assert.deepEqual(r.steps(), ['pull', 'up web']);
    });
  }
});

describe('R12: a stop Quietus did not live to undo', () => {
  it('is undone at the next start, once, and said in the work log', async (t) => {
    const r = rig(t);
    r.db.setBackupStops('app', ['app-web', 'app-worker']);
    await r.updater.resumeBackupStops();
    assert.deepEqual(r.steps(), ['start app-web', 'start app-worker']);
    assert.deepEqual(r.db.backupStops(), {});
    assert.ok(r.db.listWorkLogs(50).some((w) => /had stopped it for a backup and was cut off/.test(w.summary)));
    await r.updater.resumeBackupStops();
    assert.equal(r.steps().length, 2);
  });

  it('a container the owner stopped stays down, and so does a held stack', async (t) => {
    const r = rig(t);
    r.db.setBackupStops('app', ['app-web', 'app-worker']);
    r.db.markOperatorStopped('app', ['app-worker']);
    await r.updater.resumeBackupStops();
    assert.deepEqual(r.steps(), ['start app-web']);
    r.db.setBackupStops('app', ['app-web']);
    r.db.setStackHold('app', { reason: 'broken', since: new Date().toISOString() });
    await r.updater.resumeBackupStops();
    assert.deepEqual(r.steps(), ['start app-web']);
    assert.deepEqual(r.db.backupStops(), {});
  });

  it('a stack in use is left for the next tick', async (t) => {
    const r = rig(t);
    r.db.setBackupStops('app', ['app-web']);
    await r.locks.withStackLock('app', 'backup', () => r.updater.resumeBackupStops());
    assert.deepEqual(r.steps(), []);
    assert.deepEqual(r.db.backupStops(), { app: ['app-web'] });
  });
});

/** A `sqlite3` for the sandbox (it has none): `.backup <file>` from stdin, through node's own SQLite. */
function shimSqlite(dir: string): string {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'sqlite3'),
    `#!${process.execPath}
const { DatabaseSync } = require('node:sqlite');
const out = /^\\.backup (.+)$/m.exec(require('node:fs').readFileSync(0, 'utf8'))[1];
new DatabaseSync(process.argv.at(-1), { readOnly: true }).exec("VACUUM INTO '" + out + "'");
`,
    { mode: 0o755 },
  );
  return `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}

describe('R12: SQLite in a folder archive', () => {
  function archive(t: TestContext, snapshots: boolean) {
    const dir = fs.realpathSync(tmpDir(t, 'quietus-r12-sql-'));
    const folder = path.join(dir, 'data');
    fs.mkdirSync(path.join(folder, 'a b'), { recursive: true });
    const live = new DatabaseSync(path.join(folder, 'a b', 'live.db'));
    t.after(() => live.close());
    live.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(n); INSERT INTO t VALUES (1), (2), (3);');
    const rest = new DatabaseSync(path.join(folder, 'rest.db'));
    rest.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(n);');
    rest.close();
    fs.writeFileSync(path.join(folder, 'fake.db'), 'not a database');
    fs.writeFileSync(path.join(folder, 'x.txt'), 'x');
    const noTool = path.join(dir, 'none');
    fs.mkdirSync(noTool);
    fs.writeFileSync(path.join(noTool, 'sqlite3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const PATH = snapshots ? shimSqlite(dir) : `${noTool}${path.delimiter}${process.env.PATH ?? ''}`;
    const r = spawnSync('sh', ['-c', ARCHIVE_MOUNT_SH, 'sh', folder], { env: { ...process.env, PATH }, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    // As a restore unpacks it.
    const x = spawnSync('tar', ['-xf', '-', '-C', out, '--strip-components', '1'], { input: r.stdout });
    assert.equal(x.status, 0, x.stderr.toString());
    return { out, stderr: r.stderr.toString() };
  }

  it('a database in use goes in as one snapshot without its -wal; every other file as it is', (t) => {
    const { out, stderr } = archive(t, true);
    assert.equal(stderr, '');
    assert.deepEqual(fs.readdirSync(out).sort(), ['a b', 'fake.db', 'rest.db', 'x.txt']);
    assert.deepEqual(fs.readdirSync(path.join(out, 'a b')), ['live.db']);
    const copy = new DatabaseSync(path.join(out, 'a b', 'live.db'));
    t.after(() => copy.close());
    assert.equal(copy.prepare('SELECT count(*) AS n FROM t').get()?.n, 3);
    assert.equal(fs.readFileSync(path.join(out, 'fake.db'), 'utf8'), 'not a database');
  });

  it('one that cannot be snapshotted goes in as its files and is named', (t) => {
    const { out, stderr } = archive(t, false);
    assert.equal(stderr, 'sqlite copied live: ./a b/live.db\n');
    assert.ok(fs.existsSync(path.join(out, 'a b', 'live.db-wal')));
  });

  it('the work log names it', async (t) => {
    const r = rig(t, { docker: () => ({ archiveMount: async (mount, out) => {
      assert.equal(spawnSync('tar', ['--zstd', '-cf', out, '-C', mount.source, '.']).status, 0);
      return ['live.db'];
    } }) });
    await r.backups.createBackup(r.stack, '1.0.0');
    assert.match(JSON.stringify(r.db.listWorkLogs(50)), /copied as plain files, not as a snapshot.*live\.db/);
  });
});

describe('R12: no tier offers an action nothing carries out', () => {
  it('every default action has a handler', async (t) => {
    const actions = [...new Set(DEFAULT_API_TIERS.flatMap((p) => p.allowedActions))].filter((a) => !a.startsWith('context.'));
    assert.ok(actions.length >= 8);
    const r = await protectedRig(t);
    r.db.sqlite.exec("UPDATE stacks SET tags_json = '[]' WHERE name = 'vault'"); // the guard answers a protected stack before any handler
    for (const action of actions) {
      const res = await Promise.resolve(r.agent({ stack: 'vault', action })).catch(() => null); // a handler that fails on the fake Docker is still a handler
      if (res) assert.notEqual(((await res.json().catch(() => ({}))) as { error?: string }).error, 'unsupported-action', action);
    }
  });
});
