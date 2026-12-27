import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerApi } from '../src/server/docker.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R33: a database stack's backup also holds its writable folders, and a restore puts them back with the dump.
const GB = 1024 ** 3;
const DUMP = 'CREATE TABLE `t` (id int);\nINSERT INTO `t` VALUES (1);\n-- Dump completed on 2026-12-11\n';
// Not text: every byte value, so "byte for byte" is what the comparison checks.
const CONF = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));

/**
 * Stack `s`: service `app` with the writable binds /conf (one binary file) and /big, and a MySQL `db` whose data folder
 * is a bind too. A fake `docker` on PATH stands for `docker exec -i` (the restore's mysql client): it logs its arguments
 * and keeps what it was fed. `sizes` overrides what a folder measures as.
 */
function setup(t: TestContext, o: { sizes?: Record<string, number>; appAlsoMounts?: 'dbdata' } = {}) {
  const dir = tmpDir(t, 'quietus-r33-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${dir}/calls.log"\ncat > "${dir}/fed"\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  t.after(() => void (process.env.PATH = savedPath));

  const at = (name: string) => path.join(dir, name);
  for (const f of ['conf', 'big', 'dbdata']) fs.mkdirSync(at(f));
  fs.writeFileSync(path.join(at('conf'), 'app.env'), CONF);
  fs.writeFileSync(path.join(at('big'), 'film.bin'), 'big v1');
  fs.writeFileSync(path.join(at('dbdata'), 'ibdata1'), 'engine files');
  const stacksDir = at('stacks');
  const composePath = createStackOnDisk(stacksDir, 's', 'services:\n  app:\n    image: example/app:1.0\n  db:\n    image: mysql:8\n');
  const db = new QuietusDB(at('quietus.db'));
  const appMounts = [
    { type: 'bind' as const, source: at('conf'), destination: '/conf' },
    { type: 'bind' as const, source: at('big'), destination: '/big' },
    ...(o.appAlsoMounts ? [{ type: 'bind' as const, source: at('dbdata'), destination: '/dbfiles' }] : []),
  ];
  db.upsertDiscoveredContainers([
    makeContainer({ name: 's-app', stackName: 's', serviceName: 'app', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath, mounts: appMounts }),
    makeContainer({ name: 's-db', stackName: 's', serviceName: 'db', image: 'mysql:8', currentTag: '8', composeFile: composePath, mounts: [{ type: 'bind', source: at('dbdata'), destination: '/var/lib/mysql' }] }),
  ]);
  const measure: DockerApi['measureMount'] = async (m, _ms, opts) => {
    const forced = opts?.nestedOnly ? undefined : o.sizes?.[path.basename(m.source)];
    if (forced !== undefined) return { kind: 'dir', bytes: forced, empty: false };
    return { kind: 'dir', bytes: fs.readdirSync(m.source).reduce((n, f) => n + fs.statSync(path.join(m.source, f)).size, 0), empty: fs.readdirSync(m.source).length === 0 };
  };
  const docker = new FakeDocker({
    listContainers: async () => db.getStack('s')?.containers ?? [],
    containerLifecycle: async (_n, op) => op,
    execToFile: async (_n, _cmd, out) => void execFileSync('zstd', ['-q', '-f', '-o', out], { input: DUMP }),
    measureMount: measure,
  });
  const mgr = new BackupManager(db, docker, at('backups'));
  mgr.freeBytes = () => 1000 * GB;
  const calls = () => (fs.existsSync(at('calls.log')) ? fs.readFileSync(at('calls.log'), 'utf8').trim().split('\n') : []);
  return { dir, at, db, docker, mgr, stacksDir, composePath, calls, stack: () => db.getStack('s')! };
}

const listing = (archive: string) => execFileSync('tar', ['--zstd', '-tf', archive]).toString().split('\n').filter(Boolean).sort();

describe('R33: a database stack backup holds its writable folders', () => {
  it('the backup holds the dump and the archive of the app bind, and the record lists the folder', async (t) => {
    const h = setup(t);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(rec.driver, 'mysql');
    const folder = path.dirname(rec.location);
    assert.equal(execFileSync('zstd', ['-dc', path.join(folder, 'dump.sql.zst')]).toString(), DUMP);
    assert.deepEqual(
      rec.mounts?.map((m) => [m.service, m.destination, m.file]),
      [
        ['app', '/big', 'app__big.tar.zst'],
        ['app', '/conf', 'app__conf.tar.zst'],
      ],
    );
    assert.deepEqual(listing(path.join(folder, 'app__conf.tar.zst')), ['./', './app.env']);
  });

  it("the database's own data folder is saved as the dump, never as an archive, also when the app mounts it too", async (t) => {
    const h = setup(t, { appAlsoMounts: 'dbdata' });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.mounts?.map((m) => m.destination), ['/big', '/conf']);
    assert.deepEqual(rec.skipped?.map((s) => [s.service, s.destination, s.reason]), [['app', '/dbfiles', "the database's own files, saved as its dump"]]);
    assert.equal(fs.readdirSync(path.dirname(rec.location)).some((f) => /dbfiles|mysql\.tar/.test(f)), false);
  });

  it('a folder over the size limit is not copied; the record names it and the backup is still taken', async (t) => {
    const h = setup(t, { sizes: { big: 30 * GB } });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.mounts?.map((m) => m.destination), ['/conf']);
    assert.deepEqual(rec.skipped?.map((s) => [s.service, s.destination, s.bytes, s.reason]), [['app', '/big', 30 * GB, 'holds 30 GB, over the limit of 20 GB']]);
  });

  it('a folder tagged backup:skip is not copied and the record names it', async (t) => {
    const h = setup(t);
    h.db.updateStack('s', { tags: ['backup:skip=/big'] });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.skipped?.map((s) => [s.destination, s.reason]), [['/big', 'tagged skip, size not measured']]);
  });
});

describe('R33: a restore puts the folders back with the dump', () => {
  it('the folder is back byte for byte (a changed file, a deleted file, an added file) and the dump is loaded', async (t) => {
    const h = setup(t);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'rewritten by the new version');
    fs.writeFileSync(path.join(h.at('conf'), 'added.txt'), 'new');
    fs.rmSync(path.join(h.at('big'), 'film.bin'));
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.deepEqual(fs.readdirSync(h.at('conf')), ['app.env']);
    assert.ok(fs.readFileSync(path.join(h.at('conf'), 'app.env')).equals(CONF), 'app.env is not byte for byte what was saved');
    assert.equal(fs.readFileSync(path.join(h.at('big'), 'film.bin'), 'utf8'), 'big v1');
    assert.equal(h.calls().length, 1, h.calls().join('\n'));
    assert.match(h.calls()[0]!, /^docker exec -i s-db .*mysql/);
    assert.equal(fs.readFileSync(h.at('fed'), 'utf8'), DUMP);
    assert.equal(fs.readFileSync(path.join(h.at('dbdata'), 'ibdata1'), 'utf8'), 'engine files', "the database's own folder was touched");
  });

  it('a failed update restores the folder and the dump, and its failure message names the folder over the limit as not restored', async (t) => {
    const h = setup(t, { sizes: { big: 30 * GB } });
    Object.assign(h.docker, {
      imageId: async () => null,
      composeConfigValidate: async () => ({ ok: true }),
      // The new version rewrites its own config before it fails.
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      composeUp: async () => {
        if (fs.readFileSync(h.composePath, 'utf8').includes('example/app:1.1')) fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'rewritten by 1.1');
        return 'up';
      },
      composeStop: async () => 'stopped',
    } satisfies Partial<DockerApi>);
    const updater = new StackUpdater(h.db, h.docker, h.mgr, h.stacksDir);
    Object.assign(updater, { escalate: async () => undefined, waitForHealthy: async () => fs.readFileSync(h.composePath, 'utf8').includes('example/app:1.0') });
    const res = await updater.executeUpdate(h.stack(), 'app', '1.1');
    assert.equal(res.ok, false, res.message);
    assert.ok(fs.readFileSync(path.join(h.at('conf'), 'app.env')).equals(CONF), `app.env was not restored: ${res.message}`);
    assert.equal(fs.readFileSync(h.at('fed'), 'utf8'), DUMP, 'the dump was not loaded');
    assert.match(res.message, /Backup: not restored: \/big of app \(holds 30 GB, over the limit of 20 GB\)\./);
  });
});

// A host monitor reading / read-only (not named in Settings) makes the folder check refuse every folder restore.
describe('R33: a folder the restore check refuses does not fail a database stack rollback', () => {
  const withMonitor = (h: ReturnType<typeof setup>) =>
    Object.assign(h.docker, {
      listContainers: async () => [
        ...(h.db.getStack('s')?.containers ?? []),
        makeContainer({ name: 'monitor', stackName: 'watch', mounts: [{ type: 'bind', source: '/', destination: '/rootfs', readOnly: true }] }),
      ],
    } satisfies Partial<DockerApi>);

  it('a failed update loads the dump and starts the old version; the refused folders are left as they are and named as not restored', async (t) => {
    const h = setup(t);
    withMonitor(h);
    const ups: string[] = [];
    Object.assign(h.docker, {
      imageId: async () => null,
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => {
        fs.writeFileSync(path.join(h.at('conf'), 'app.env'), 'rewritten by 1.1');
        return 'pulled';
      },
      serviceShape: async () => new Map(),
      composeUp: async () => {
        ups.push(/image: (\S+)/.exec(fs.readFileSync(h.composePath, 'utf8'))![1]!);
        return 'up';
      },
      composeStop: async () => {
        ups.push('STOP');
        return 'stopped';
      },
    } satisfies Partial<DockerApi>);
    const updater = new StackUpdater(h.db, h.docker, h.mgr, h.stacksDir);
    Object.assign(updater, { escalate: async () => undefined, waitForHealthy: async () => fs.readFileSync(h.composePath, 'utf8').includes('example/app:1.0') });
    const res = await updater.executeUpdate(h.stack(), 'app', '1.1');
    assert.equal(res.ok, false, res.message);
    assert.doesNotMatch(res.message, /rollback failed/);
    assert.equal(fs.readFileSync(h.at('fed'), 'utf8'), DUMP, 'the dump was not loaded');
    assert.deepEqual(ups, ['example/app:1.1', 'example/app:1.0'], 'the old version was not started again, or the stack was stopped');
    assert.equal(h.db.getStack('s')?.hold ?? null, null);
    assert.equal(fs.readFileSync(path.join(h.at('conf'), 'app.env'), 'utf8'), 'rewritten by 1.1', 'a refused folder must be left as it is');
    assert.match(res.message, /Backup: not restored: \/big of app \(Refusing to empty \S+\/big: monitor \(stack watch\) also mounts \/ at \/rootfs read-only.*?\); \/conf of app \(Refusing to empty \S+\/conf: /);
    const log = h.db.listWorkLogs(20).find((l) => l.summary.startsWith('Restored backup'));
    assert.match(log?.details ?? '', /Left as they are, not restored: \/big of app \(Refusing to empty /);
  });

  it('a restore by hand still refuses before anything is touched, with the setting that allows the reader', async (t) => {
    const h = setup(t);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    withMonitor(h);
    await assert.rejects(h.mgr.restoreBackup(h.stack(), rec.id), /Refusing to empty .*to allow it, add monitor to Settings/);
    assert.deepEqual(h.calls(), [], 'the dump was loaded although the restore refused');
    assert.equal(h.db.getStack('s')?.hold ?? null, null);
  });
});
