import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { NestedMountError, type DockerApi } from '../src/server/docker.js';
import type { Recipe } from '../src/server/rehearsal/recipe.js';
import { StackUpdater, type UpdateExecutionResult } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// The review of R33: which folders of a database stack are copied, and what one bad folder does to the backup.
const GB = 1024 ** 3;
const DUMP = 'CREATE TABLE `t` (id int);\nINSERT INTO `t` VALUES (1);\n-- Dump completed on 2026-12-11\n';

/**
 * Stack `s`: `app` binds /conf, a MySQL `db` binds its data folder, and `cache` binds /data (its image is `cacheImage`,
 * a database engine unless a test says otherwise). `alias`: app also mounts that folder at /dbfiles. The fake `docker`
 * on PATH stands for the restore's mysql client; it fails while the file `fail` exists.
 */
function setup(t: TestContext, o: { cacheImage?: string; cacheDest?: string; alias?: 'dir' | 'symlink'; appRoot?: boolean } = {}) {
  const dir = tmpDir(t, 'quietus-r33r-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${dir}/calls.log"\ncat > "${dir}/fed"\n[ -f "${dir}/fail" ] && { echo "ERROR 1049: load refused" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  t.after(() => void (process.env.PATH = savedPath));

  const at = (name: string) => path.join(dir, name);
  for (const f of ['conf', 'dbdata', 'cachedata']) fs.mkdirSync(at(f));
  fs.writeFileSync(path.join(at('conf'), 'app.env'), 'conf v1');
  fs.writeFileSync(path.join(at('dbdata'), 'ibdata1'), 'engine files');
  fs.writeFileSync(path.join(at('cachedata'), 'dump.rdb'), 'cache v1');
  if (o.alias === 'dir') {
    fs.mkdirSync(at('alias'));
    fs.writeFileSync(path.join(at('alias'), 'note.txt'), 'alias v1');
  }
  if (o.alias === 'symlink') fs.symlinkSync(at('dbdata'), at('alias'));
  const stacksDir = at('stacks');
  const composePath = createStackOnDisk(stacksDir, 's', 'services:\n  app:\n    image: example/app:1.0\n  db:\n    image: mysql:8\n  cache:\n    image: redis:7\n');
  const db = new QuietusDB(at('quietus.db'));
  const state = { cacheImage: o.cacheImage ?? 'redis:7', cacheAlso: null as string | null };
  fs.mkdirSync(at('pgdata'));
  const containers = () => [
    makeContainer({
      name: 's-app',
      stackName: 's',
      serviceName: 'app',
      image: 'example/app:1.0',
      currentTag: '1.0',
      composeFile: composePath,
      mounts: [{ type: 'bind' as const, source: at('conf'), destination: '/conf' }, ...(o.alias ? [{ type: 'bind' as const, source: at('alias'), destination: '/dbfiles' }] : []), ...(o.appRoot ? [{ type: 'bind' as const, source: dir, destination: '/app' }] : [])],
    }),
    makeContainer({ name: 's-db', stackName: 's', serviceName: 'db', image: 'mysql:8', currentTag: '8', composeFile: composePath, mounts: [{ type: 'bind', source: at('dbdata'), destination: '/var/lib/mysql' }] }),
    makeContainer({ name: 's-cache', stackName: 's', serviceName: 'cache', image: state.cacheImage, currentTag: '7', composeFile: composePath, mounts: [{ type: 'bind' as const, source: at('cachedata'), destination: o.cacheDest ?? '/data' }, ...(state.cacheAlso ? [{ type: 'bind' as const, source: at('pgdata'), destination: state.cacheAlso }] : [])] }),
  ];
  db.upsertDiscoveredContainers(containers());
  const docker = new FakeDocker({
    listContainers: async () => containers(),
    containerLifecycle: async (_n, op) => op,
    execToFile: async (_n, _cmd, out) => void execFileSync('zstd', ['-q', '-f', '-o', out], { input: DUMP }),
    measureMount: async (m) => {
      const files = fs.readdirSync(m.source);
      return { kind: 'dir', bytes: files.reduce((n, f) => n + fs.statSync(path.join(m.source, f)).size, 0), empty: files.length === 0 };
    },
  });
  const mgr = new BackupManager(db, docker, at('backups'));
  mgr.freeBytes = () => 1000 * GB;
  const calls = () => (fs.existsSync(at('calls.log')) ? fs.readFileSync(at('calls.log'), 'utf8').trim().split('\n') : []);
  /** The backup, or the error it threw as a value (so a refusal fails the test on its assertion, with the message). */
  const backup = async () => mgr.createBackup({ ...db.getStack('s')!, containers: containers() }, '1.0').catch((e: unknown) => e as Error);
  return { dir, at, db, docker, mgr, state, stacksDir, calls, backup, stack: () => ({ ...db.getStack('s')!, containers: containers() }) };
}

const taken = (rec: Awaited<ReturnType<ReturnType<typeof setup>['backup']>>) => {
  assert.ok(rec && !(rec instanceof Error), `the backup was not taken: ${rec instanceof Error ? rec.message : 'no record'}`);
  return rec;
};
const names = (rec: { mounts?: Array<{ service: string; destination: string }> }) => (rec.mounts ?? []).map((m) => `${m.service} ${m.destination}`);
const skippedOf = (rec: { skipped?: Array<{ service: string; destination: string; reason: string }> }) => (rec.skipped ?? []).map((s) => `${s.service} ${s.destination}: ${s.reason}`);

describe('R33 review P1-1: a second database engine in the stack', { timeout: 30_000 }, () => {
  it('its data folder is not archived, and the record names it with the reason', async (t) => {
    const h = setup(t);
    const rec = taken(await h.backup());
    assert.deepEqual(names(rec), ['app /conf']);
    assert.deepEqual(skippedOf(rec), ["cache /data: a running database's files (redis), which a file copy cannot save; left as they are by a rollback"]);
    assert.deepEqual(fs.readdirSync(path.dirname(rec.location)).sort(), ['app__conf.tar.zst', 'dump.sql.zst', 'manifest.json']);
  });

  it('a rollback does not empty a folder a database container of the stack mounts: left as it is and named', async (t) => {
    // The archive exists because the image was not a database's when the backup was taken.
    const h = setup(t, { cacheImage: 'example/cache:1' });
    const rec = taken(await h.backup());
    assert.deepEqual(names(rec), ['app /conf', 'cache /data']);
    h.state.cacheImage = 'redis:7';
    fs.writeFileSync(path.join(h.at('cachedata'), 'dump.rdb'), 'cache v2, live');
    fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'conf v2');
    const left = await h.mgr.restoreBackup(h.stack(), rec.id, { leaveRefused: true });
    assert.equal(fs.readFileSync(path.join(h.at('cachedata'), 'dump.rdb'), 'utf8'), 'cache v2, live', "the running database's folder was emptied and overwritten");
    assert.equal((left ?? []).length, 1, JSON.stringify(left));
    assert.match(left![0]!, /^\/data of cache \(Refusing to empty \S+\/cachedata: s-cache, a database container of this stack, mounts \S+\/cachedata at \/data/);
    assert.equal(fs.readFileSync(path.join(h.at('conf'), 'app.env'), 'utf8'), 'conf v1');
    assert.equal(fs.readFileSync(h.at('fed'), 'utf8'), DUMP);
  });

  it('a restore by hand of such a backup refuses before anything is touched', async (t) => {
    const h = setup(t, { cacheImage: 'example/cache:1' });
    const rec = taken(await h.backup());
    h.state.cacheImage = 'redis:7';
    fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'conf v2');
    const err = await h.mgr.restoreBackup(h.stack(), rec.id).then(
      () => null,
      (e: Error) => e,
    );
    assert.match(err?.message ?? 'the restore ran', /a database container of this stack/);
    assert.equal(fs.readFileSync(path.join(h.at('conf'), 'app.env'), 'utf8'), 'conf v2');
    assert.deepEqual(h.calls(), []);
  });
});

describe('R33 review P2-2: one bad folder does not cost a database stack its dump', { timeout: 30_000 }, () => {
  it('too little free space for the folders: the dump is kept, each folder is named with the reason', async (t) => {
    const h = setup(t, { cacheImage: 'example/cache:1' });
    h.mgr.freeBytes = () => 1024;
    const rec = taken(await h.backup());
    assert.deepEqual(names(rec), []);
    assert.deepEqual(skippedOf(rec), [
      'app /conf: 1.0 KB free where backups are written, less than the 15 B of the folders to save plus a margin of 256 MB',
      'cache /data: 1.0 KB free where backups are written, less than the 15 B of the folders to save plus a margin of 256 MB',
    ]);
    assert.deepEqual(fs.readdirSync(path.dirname(rec.location)).sort(), ['dump.sql.zst', 'manifest.json']);
  });

  for (const [what, fail, reason] of [
    ['an archive error', () => new Error('Archiving conf failed: tar: write error'), 'could not be copied (Archiving conf failed: tar: write error)'],
    ['a filesystem mounted below it after the measure', () => new NestedMountError('/inner', 'conf'), 'holds another filesystem at /conf/inner'],
  ] as const) {
    it(`${what}: that folder is named, its partial archive removed, the dump and the other folder kept`, async (t) => {
      const h = setup(t, { cacheImage: 'example/cache:1' });
      Object.assign(h.docker, {
        archiveMount: async (m: { source: string }, out: string) => {
          if (m.source.endsWith('/conf')) {
            fs.writeFileSync(out, 'half an archive');
            throw fail();
          }
          execFileSync('tar', ['--zstd', '-cf', out, '-C', m.source, '.']);
        },
      } satisfies Partial<DockerApi>);
      const rec = taken(await h.backup());
      assert.deepEqual(names(rec), ['cache /data']);
      assert.deepEqual(skippedOf(rec), [`app /conf: ${reason}`]);
      assert.deepEqual(fs.readdirSync(path.dirname(rec.location)).sort(), ['cache__data.tar.zst', 'dump.sql.zst', 'manifest.json']);
    });
  }
});

describe("R33 review P2-5: the database's folder under another name", { timeout: 30_000 }, () => {
  it('backup: a symlink to the data folder, mounted by the app, is the database\'s own files and is not archived', async (t) => {
    const h = setup(t, { alias: 'symlink' });
    const rec = taken(await h.backup());
    assert.deepEqual(names(rec), ['app /conf']);
    assert.ok(skippedOf(rec).includes("app /dbfiles: the database's own files, saved as its dump"), skippedOf(rec).join('\n'));
  });

  it('rollback: a saved folder that now resolves to the data folder is left as it is and named', async (t) => {
    const h = setup(t, { alias: 'dir', cacheImage: 'example/cache:1' });
    const rec = taken(await h.backup());
    assert.ok(names(rec).includes('app /dbfiles'), names(rec).join(', '));
    fs.renameSync(h.at('alias'), h.at('alias-was'));
    fs.symlinkSync(h.at('dbdata'), h.at('alias'));
    const left = await h.mgr.restoreBackup(h.stack(), rec.id, { leaveRefused: true });
    assert.deepEqual(fs.readdirSync(h.at('dbdata')), ['ibdata1'], "the database's live folder was emptied");
    assert.equal((left ?? []).length, 1, JSON.stringify(left));
    assert.match(left![0]!, /^\/dbfiles of app \(Refusing to empty \S+\/alias: s-db, a database container of this stack, mounts \S+\/dbdata at \/var\/lib\/mysql/);
  });
});

describe('R33 review P2-4: the work log says once per stack that its backups now hold folders', { timeout: 30_000 }, () => {
  it('the first backup with folders names the stack, the folders and their size; the second says nothing more', async (t) => {
    const h = setup(t);
    taken(await h.backup());
    taken(await h.backup());
    const logs = h.db.listWorkLogs(50).filter((l) => /now also hold/.test(l.summary));
    assert.equal(logs.length, 1, h.db.listWorkLogs(50).map((l) => l.summary).join('\n'));
    assert.equal(logs[0]!.stackName, 's');
    assert.equal(logs[0]!.summary, 'Backups of s now also hold its folders: /conf of app (7 B before compression)');
    assert.match(logs[0]!.details ?? '', /Every backup of s, scheduled ones too, .*backup:skip=/);
  });
});

describe('R33 review P3-3: who can read a backup', { timeout: 30_000 }, () => {
  it('the backup folder is 0700; the dump, the archives and the manifest are 0600', async (t) => {
    const h = setup(t);
    const rec = taken(await h.backup());
    const folder = path.dirname(rec.location);
    const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
    assert.equal(mode(folder), '700');
    assert.deepEqual(
      fs.readdirSync(folder).sort().map((f) => `${f} ${mode(path.join(folder, f))}`),
      ['app__conf.tar.zst 600', 'dump.sql.zst 600', 'manifest.json 600'],
    );
  });
});

describe('R33 review P3-1: a failed restore says what happened to the other half', { timeout: 30_000 }, () => {
  it('a folder that fails to load: the message says the dump was not loaded', async (t) => {
    const h = setup(t);
    const rec = taken(await h.backup());
    fs.writeFileSync(path.join(path.dirname(rec.location), 'app__conf.tar.zst'), 'not an archive');
    const err = await h.mgr.restoreBackup(h.stack(), rec.id).then(
      () => null,
      (e: Error) => e,
    );
    assert.match(err?.message ?? 'the restore ran', /The dump was not loaded: the database is as it was before this restore\./);
    assert.deepEqual(h.calls(), []);
  });

  it('the dump fails after the folders: the message says the folders were already put back', async (t) => {
    const h = setup(t);
    const rec = taken(await h.backup());
    fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'conf v2');
    fs.writeFileSync(h.at('fail'), '');
    const err = await h.mgr.restoreBackup(h.stack(), rec.id).then(
      () => null,
      (e: Error) => e,
    );
    assert.match(err?.message ?? 'the restore ran', /Database restore failed.* The folders were already put back from this backup: app \/conf\./);
    assert.equal(fs.readFileSync(path.join(h.at('conf'), 'app.env'), 'utf8'), 'conf v1');
  });
});

describe('R33 review P2-3: the alert names what every try left unrestored', { timeout: 30_000 }, () => {
  /** The ladder over a stubbed applyUpdate: each call returns the next result. */
  async function alertAfter(t: TestContext, tries: UpdateExecutionResult[]) {
    const h = setup(t);
    const updater = new StackUpdater(h.db, h.docker, h.mgr, h.stacksDir);
    const alerts: string[] = [];
    let n = 0;
    Object.assign(updater, {
      applyUpdate: async () => tries[Math.min(n++, tries.length - 1)],
      waitForHealthy: async () => true,
      escalate: async (e: { reason: string }) => void alerts.push(e.reason),
    });
    const ladder: (s: unknown, svc: string, tag: string, d: undefined, plan: { recipe: Recipe; notice: null; secrets: string[] }) => Promise<UpdateExecutionResult> = Reflect.get(updater, 'ladder');
    const res = await ladder.call(updater, h.stack(), 'app', '1.1', undefined, { recipe: { v: 1, stack: 'app', steps: [], costs: [], provenAgainst: null }, notice: null, secrets: [] });
    assert.equal(n, 2, 'two tries');
    assert.equal(alerts.length, 1, alerts.join('\n'));
    return { alert: alerts[0]!, res };
  }
  const failed = (message: string, notRestored?: string[]): UpdateExecutionResult => ({
    ok: false,
    rolledBack: true,
    backupId: notRestored ? 'b1' : null,
    message,
    ...(notRestored ? { restored: true, notRestored, skippedNote: `not restored: ${notRestored.join('; ')}` } : {}),
  });

  it('a folder left on try 1 is still named when try 2 fails before any restore', async (t) => {
    const { alert, res } = await alertAfter(t, [failed('health check failed', ['/conf of app (refused)']), failed('pull failed')]);
    assert.match(alert, / Backup: not restored: \/conf of app \(refused\)\.$/);
    assert.equal(res.skippedNote, 'not restored: /conf of app (refused)');
  });

  it('the same folder on both tries is named once, a new one is added', async (t) => {
    const { alert } = await alertAfter(t, [failed('health check failed', ['/conf of app (refused)']), failed('health check failed', ['/conf of app (refused)', '/big of app (over the limit)'])]);
    assert.match(alert, / Backup: not restored: \/conf of app \(refused\); \/big of app \(over the limit\)\.$/);
  });
});

describe('R33 second review P2-A: a database engine told by its data folder, not its image name', { timeout: 30_000 }, () => {
  it('postgis/postgis mounting /var/lib/postgresql/data: its folder is not archived and is named', async (t) => {
    const h = setup(t, { cacheImage: 'postgis/postgis:16-3.4', cacheDest: '/var/lib/postgresql/data' });
    const rec = taken(await h.backup());
    assert.equal(rec.driver, 'mysql');
    assert.deepEqual(names(rec), ['app /conf']);
    assert.deepEqual(skippedOf(rec), ["cache /var/lib/postgresql/data: a running database's files (postgres), which a file copy cannot save; left as they are by a rollback"]);
    assert.deepEqual(fs.readdirSync(path.dirname(rec.location)).sort(), ['app__conf.tar.zst', 'dump.sql.zst', 'manifest.json']);
  });

  it('a rollback does not empty a folder of a container that mounts a known data folder, whatever its image is called', async (t) => {
    // The archive of /data exists because the container had no data folder mount when the backup was taken.
    const h = setup(t, { cacheImage: 'postgis/postgis:16-3.4' });
    const rec = taken(await h.backup());
    assert.deepEqual(names(rec), ['app /conf', 'cache /data']);
    h.state.cacheAlso = '/var/lib/postgresql/data';
    fs.writeFileSync(path.join(h.at('cachedata'), 'dump.rdb'), 'cache v2, live');
    const left = await h.mgr.restoreBackup(h.stack(), rec.id, { leaveRefused: true });
    assert.equal(fs.readFileSync(path.join(h.at('cachedata'), 'dump.rdb'), 'utf8'), 'cache v2, live', "the running database's folder was emptied and overwritten");
    assert.equal((left ?? []).length, 1, JSON.stringify(left));
    assert.match(left![0]!, /^\/data of cache \(Refusing to empty \S+\/cachedata: s-cache, a database container of this stack, mounts \S+\/cachedata at \/data/);
  });
});

describe("R33 second review P3-2: a folder that holds the database's folder", { timeout: 30_000 }, () => {
  it('is not saved, and the reason says it holds the folder, not that its files are in the dump', async (t) => {
    const h = setup(t, { appRoot: true, cacheImage: 'example/cache:1' });
    const rec = taken(await h.backup());
    assert.ok(!names(rec).includes('app /app'), names(rec).join(', '));
    assert.ok(skippedOf(rec).includes("app /app: holds the database's folder (/var/lib/mysql of db), so it was not saved; left as it is by a rollback"), skippedOf(rec).join('\n'));
  });
});
