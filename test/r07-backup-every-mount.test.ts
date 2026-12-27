import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, mock, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { BackupManager, restoreTimeoutMs, writableMounts } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerApi } from '../src/server/docker.js';
import { StackUpdater } from '../src/server/updater.js';
import type { BackupRecord, ContainerRecord, StackRecord } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/**
 * Stack `app`: service `web` (bind /data) and service `cache` (bind /cache), each folder holding one file. Stops and
 * starts go to `ops`; free space is plenty unless a test says otherwise.
 */
function setup(t: TestContext, over: Partial<DockerApi> = {}, extra: ContainerRecord[] = []) {
  const dir = tmpDir(t, 'quietus-r07-');
  const data = path.join(dir, 'data');
  const cache = path.join(dir, 'cache');
  write(path.join(data, 'app.txt'), 'data v1');
  write(path.join(cache, 'c.txt'), 'cache v1');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', image: 'example/app:1.0', currentTag: '1.0', mounts: [{ type: 'bind', source: data, destination: '/data' }] }),
    makeContainer({ name: 'app-cache', stackName: 'app', serviceName: 'cache', image: 'redis:7', currentTag: '7', mounts: [{ type: 'bind', source: cache, destination: '/cache' }] }),
    ...extra,
  ]);
  const ops: string[] = [];
  const docker = new FakeDocker({
    listContainers: async () => db.listStacks().flatMap((s) => s.containers),
    containerLifecycle: async (name, op) => {
      ops.push(`${op} ${name}`);
      return op;
    },
    ...over,
  });
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  mgr.freeBytes = () => 1000 * GB;
  return { dir, db, docker, mgr, ops, data, cache, stack: () => db.getStack('app')! };
}

const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ v, err: null as string | null }),
    (err: unknown) => ({ v: null, err: err instanceof Error ? err.message : String(err) }),
  );

/** Measures `source` folders as `bytes` (the rest as the default fake does). */
const measureAs = (sizes: Record<string, number | null>): Partial<DockerApi> => ({
  measureMount: async (m) => {
    const b = sizes[m.source];
    if (b === null) return null;
    if (b !== undefined) return { kind: 'dir', bytes: b, empty: false };
    const size = (p: string): number => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0) : fs.statSync(p).size);
    return { kind: 'dir', bytes: size(m.source), empty: fs.readdirSync(m.source).length === 0 };
  },
});

describe('R07: a folder backup saves every writable mount', () => {
  it('two services, two folders: both archived, listed on the record, and both restored', async (t) => {
    const h = setup(t);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(rec.driver, 'volume-tar');
    assert.equal(path.basename(rec.location), 'manifest.json');
    assert.deepEqual(
      rec.mounts?.map((m) => [m.service, m.destination, m.file]),
      [
        ['cache', '/cache', 'cache__cache.tar.zst'],
        ['web', '/data', 'web__data.tar.zst'],
      ],
    );
    for (const m of rec.mounts ?? []) assert.ok(fs.existsSync(path.join(path.dirname(rec.location), m.file)), m.file);
    assert.equal(h.db.listBackups('app')[0]?.mounts?.length, 2, 'the mounts are not stored with the record');

    write(path.join(h.data, 'app.txt'), 'data v2');
    write(path.join(h.cache, 'c.txt'), 'cache v2');
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.equal(fs.readFileSync(path.join(h.data, 'app.txt'), 'utf8'), 'data v1');
    assert.equal(fs.readFileSync(path.join(h.cache, 'c.txt'), 'utf8'), 'cache v1');
  });

  it('the same stack listed in another order gives the same mounts in the same order', () => {
    const a = makeContainer({ name: 'a-1', stackName: 's', serviceName: 'a', mounts: [{ type: 'bind', source: '/x/a', destination: '/a' }, { type: 'volume', source: '/v/s_db/_data', name: 's_db', destination: '/db' }] });
    const b = makeContainer({ name: 'b-1', stackName: 's', serviceName: 'b', mounts: [{ type: 'bind', source: '/x/b/', destination: '/b' }, { type: 'bind', source: '/etc/ro', destination: '/ro', readOnly: true }] });
    const b2 = makeContainer({ name: 'b-2', stackName: 's', serviceName: 'b', mounts: [{ type: 'bind', source: '/x/b', destination: '/b' }] });
    const list = (cs: ContainerRecord[]) => writableMounts(makeStack({ name: 's', containers: cs })).map(({ c, m }) => `${c.serviceName} ${m.destination} ${m.source}`);
    assert.deepEqual(list([a, b, b2]), list([b2, b, a]));
    assert.deepEqual(list([b2, b, a]), ['a /a /x/a', 'a /db /v/s_db/_data', 'b /b /x/b/']);
  });

  it('an empty folder is saved with a note; an archive with no entries fails', async (t) => {
    const h = setup(t);
    fs.rmSync(path.join(h.cache, 'c.txt'));
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(rec.mounts?.find((m) => m.service === 'cache')?.empty, true);
    assert.equal(rec.mounts?.find((m) => m.service === 'web')?.empty, undefined);
    assert.ok(h.db.listWorkLogs().some((w) => /cache \/cache \(empty folder\)/.test(w.details ?? '')));

    const bad = setup(t, {
      archiveMount: async (_m, out) => {
        await execFileAsync('tar', ['--zstd', '-cf', out, '-T', '/dev/null']);
      },
    });
    const out = await settle(bad.mgr.createBackup(bad.stack(), '1.0'));
    assert.match(out.err ?? '', /has no entries; the copy failed/);
    assert.deepEqual(fs.readdirSync(path.join(bad.dir, 'backups', 'app')), [], 'the failed backup left files behind');
    assert.deepEqual(bad.db.listBackups('app'), []);
  });

  it('an archive holding only the folder entry fails when the folder itself holds files', async (t) => {
    const h = setup(t, {
      archiveMount: async (m, out) => {
        const empty = path.join(path.dirname(out), 'scratch', path.basename(m.source));
        fs.mkdirSync(empty, { recursive: true });
        await execFileAsync('tar', ['--zstd', '-cf', out, '-C', path.dirname(empty), path.basename(empty)]);
      },
    });
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /is empty, but the folder holds files; the copy failed/);
  });
});

describe('R07: the size limit', () => {
  it('an untagged mount over the limit refuses the backup before any copy, naming stack, mount, size, limit and the two ways out', async (t) => {
    const h = setup(t);
    Object.assign(h.docker, measureAs({ [h.data]: 30 * GB }));
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /^Backup of app refused before anything was copied: /);
    assert.match(out.err ?? '', /web \/data \(.*data\) holds 30 GB, over the limit of 20 GB/);
    assert.match(out.err ?? '', /backup:skip=/);
    assert.match(out.err ?? '', /"Largest folder to back up \(GB\)" in Settings/);
    assert.equal(h.docker.called().includes('archiveMount'), false, 'a folder was copied before the refusal');
    assert.deepEqual(h.db.listBackups('app'), []);
  });

  it('the updater stops at that refusal: compose file put back, no new version started, the app running again', async (t) => {
    const dir = tmpDir(t, 'quietus-r07-');
    const stacksDir = path.join(dir, 'stacks');
    const compose = 'services:\n  app:\n    image: example/app:1.0\n';
    const composePath = createStackOnDisk(stacksDir, 'app', compose);
    const big = path.join(dir, 'big');
    write(path.join(big, 'x'), 'x');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath, mounts: [{ type: 'bind', source: big, destination: '/data' }] })]);
    const steps: string[] = [];
    const docker = new FakeDocker({
      listContainers: async () => db.getStack('app')?.containers ?? [],
      imageId: async () => null,
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      containerLifecycle: async (name, op) => (steps.push(`${op} ${name}`), 'ok'),
      ...measureAs({ [big]: 21 * GB }),
    });
    const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
    mgr.freeBytes = () => 1000 * GB;
    const updater = new StackUpdater(db, docker, mgr, stacksDir);
    const out = await settle(updater.executeUpdate(db.getStack('app')!, 'app', '1.1'));
    assert.match(out.err ?? '', /refused before anything was copied/);
    assert.equal(fs.readFileSync(composePath, 'utf8'), compose, 'the compose edit was not put back');
    assert.deepEqual(steps, ['stop app', 'start app']);
    for (const m of ['archiveMount', 'composeUp', 'composeStop'] as const) assert.equal(docker.called().includes(m), false, `${m} ran`);
  });

  it('with a limit set, a mount whose size cannot be measured in time is refused for that reason', async (t) => {
    const h = setup(t);
    Object.assign(h.docker, measureAs({ [h.cache]: null }));
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /cache \/cache .*its size could not be measured within 5 min, and with a limit set a folder that cannot be measured is not copied/);
    assert.equal(h.docker.called().includes('archiveMount'), false);
  });

  it('a mount tagged backup:skip=<path> is not measured, not saved, listed as skipped; the restore names it', async (t) => {
    const h = setup(t);
    h.db.updateStack('app', { tags: [`backup:skip=${h.cache}/`] });
    Object.assign(h.docker, measureAs({ [h.cache]: 50 * GB }));
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.mounts?.map((m) => m.destination), ['/data']);
    assert.deepEqual(rec.skipped, [{ service: 'cache', destination: '/cache', source: h.cache, bytes: null, reason: 'tagged skip, size not measured' }]);
    assert.deepEqual(h.db.listBackups('app')[0]?.skipped, rec.skipped, 'the skipped list is not stored with the record');
    assert.ok(h.db.listWorkLogs().some((w) => /Not saved: \/cache of cache \(tagged skip, size not measured\)/.test(w.details ?? '')));

    write(path.join(h.data, 'app.txt'), 'data v2');
    write(path.join(h.cache, 'c.txt'), 'cache v2');
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.equal(fs.readFileSync(path.join(h.data, 'app.txt'), 'utf8'), 'data v1');
    assert.equal(fs.readFileSync(path.join(h.cache, 'c.txt'), 'utf8'), 'cache v2', 'a skipped folder was touched');
    const done = h.db.listWorkLogs().find((w) => w.outcome === 'rolled-back');
    assert.match(done?.details ?? '', /Not restored, because this backup did not save them: \/cache of cache \(tagged skip, size not measured\)/);
  });

  it('a limit of 0 means no limit', async (t) => {
    const h = setup(t);
    h.db.updateSettings({ backupMountMaxGb: 0 });
    Object.assign(h.docker, measureAs({ [h.data]: 500 * GB }));
    assert.ok(await h.mgr.createBackup(h.stack(), '1.0'));
  });

  it('too little free space where backups are written refuses the backup before any copy', async (t) => {
    const h = setup(t);
    h.mgr.freeBytes = () => 100 * 1024 * 1024;
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /refused before anything was copied: 100 MB free where backups are written/);
    assert.equal(h.docker.called().includes('archiveMount'), false);
  });
});

describe('R07: database stacks', () => {
  it("a postgres stack saves its dump and (R33) its other writable folders, never the database's own volume", async (t) => {
    // R17: the database list is asked for, the dumps are streamed and read back (`docker exec -i ... pg_restore`, here a stand-in).
    const bin = path.join(tmpDir(t, 'quietus-r07-bin-'), 'bin');
    write(path.join(bin, 'docker'), '#!/bin/sh\ncat >/dev/null\n');
    fs.chmodSync(path.join(bin, 'docker'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    t.after(() => void (process.env.PATH = savedPath));
    const exec: DockerApi['execInContainer'] = async (_n, cmd) => ({ stdout: cmd[0] === 'psql' ? 'postgres\n' : 'CREATE TABLE t();\n-- PostgreSQL database cluster dump complete\n', stderr: '' });
    const h = setup(t, { execInContainer: exec }, [
      makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', image: 'postgres:16', mounts: [{ type: 'volume', source: '/var/lib/docker/volumes/app_pg/_data', name: 'app_pg', destination: '/var/lib/postgresql/data' }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(rec.driver, 'postgres');
    // Before R33 web's folder was listed as not saved ('database stack: dump only'); now it is saved beside the dump.
    // R33 review P1-1: `cache` runs redis:7, a database engine itself, so its folder is named and neither measured nor copied.
    assert.deepEqual(
      rec.mounts?.map((m) => [m.service, m.destination]),
      [['web', '/data']],
    );
    assert.deepEqual(rec.skipped, [
      { service: 'cache', destination: '/cache', source: h.cache, bytes: null, reason: "a running database's files (redis), which a file copy cannot save; left as they are by a rollback" },
    ]);
    const touched = h.docker.calls.filter((c) => c.method === 'measureMount' || c.method === 'archiveMount').map((c) => (c.args[0] as ContainerRecord['mounts'][number]).destination);
    assert.deepEqual(touched.sort(), ['/data', '/data'], "a database backup measured or copied a database's own folder");
  });

  it('a mysql stack with only an app user dumps the databases that user lists, not an empty --all-databases (MySQL 8.4)', async (t) => {
    // MySQL 8.4's mysqldump --all-databases as a non-root user exits 0 with a "completed" dump holding no database,
    // and its SET GLOBAL lines then fail the restore. Live: p12 round trip, a 534-byte backup of a 5000-row table.
    const bin = path.join(tmpDir(t, 'quietus-r07-bin-'), 'bin');
    write(path.join(bin, 'mysql'), '#!/bin/sh\nprintf "information_schema\\nperformance_schema\\nqtapp\\n"\n');
    write(path.join(bin, 'mysqldump'), '#!/bin/sh\necho "-- mysqldump $*"\necho "-- Dump completed"\n');
    fs.chmodSync(path.join(bin, 'mysql'), 0o755);
    fs.chmodSync(path.join(bin, 'mysqldump'), 0o755);
    const outs: string[] = [];
    const exec: DockerApi['execInContainer'] = async (_name, cmd) => {
      const { stdout } = await execFileAsync(cmd[0]!, cmd.slice(1), { env: { PATH: `${bin}:/usr/bin:/bin`, MYSQL_USER: 'qtapp', MYSQL_PASSWORD: 'pw-4c7e' } });
      outs.push(stdout);
      return { stdout, stderr: '' };
    };
    const h = setup(t, { execInContainer: exec }, [makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', image: 'mysql:8' })]);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.driver, 'mysql');
    const dump = outs.find((o) => o.includes('-- mysqldump')) ?? '';
    assert.match(dump, /--databases qtapp /);
    assert.doesNotMatch(dump, /--all-databases/);
    assert.match(dump, /--add-drop-database --add-drop-table/);
    assert.match(dump, /-uqtapp/);
    assert.doesNotMatch(dump, /pw-4c7e/, 'the password reached argv');
  });

  it('a mysql app user that sees no database of its own fails the backup loudly; a root stack keeps --all-databases', async (t) => {
    const bin = path.join(tmpDir(t, 'quietus-r07-bin-'), 'bin');
    write(path.join(bin, 'mysql'), '#!/bin/sh\nprintf "information_schema\\nperformance_schema\\n"\n');
    write(path.join(bin, 'mysqldump'), '#!/bin/sh\necho "-- mysqldump $*"\necho "-- Dump completed"\n');
    fs.chmodSync(path.join(bin, 'mysql'), 0o755);
    fs.chmodSync(path.join(bin, 'mysqldump'), 0o755);
    const run = (env: Record<string, string>) => {
      const outs: string[] = [];
      const exec: DockerApi['execInContainer'] = async (_name, cmd) => {
        const { stdout } = await execFileAsync(cmd[0]!, cmd.slice(1), { env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
        outs.push(stdout);
        return { stdout, stderr: '' };
      };
      return { outs, h: setup(t, { execInContainer: exec }, [makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', image: 'mysql:8' })]) };
    };

    const user = run({ MYSQL_USER: 'qtapp', MYSQL_PASSWORD: 'pw-4c7e' });
    await assert.rejects(user.h.mgr.createBackup(user.h.stack(), '1.0'), /the user qtapp can see no database to dump/);
    assert.equal(user.outs.some((o) => o.includes('-- mysqldump')), false, 'mysqldump ran with no database');
    assert.equal(user.h.db.listBackups('app').length, 0, 'an empty backup was recorded');

    const root = run({ MYSQL_ROOT_PASSWORD: 'pw-root' });
    assert.equal((await root.h.mgr.createBackup(root.h.stack(), '1.0'))?.driver, 'mysql');
    const dump = root.outs.find((o) => o.includes('-- mysqldump')) ?? '';
    assert.match(dump, /--all-databases --single-transaction --no-tablespaces --add-drop-database --add-drop-table -uroot$/m);
  });

  it('a mysql restore authenticates exactly as its backup did: _FILE password, MYSQL_PWD, no password in argv', async (t) => {
    const dir = tmpDir(t, 'quietus-r07-');
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'calls');
    const pwFile = path.join(dir, 'pw');
    fs.writeFileSync(pwFile, 'pw-file-9d1a');
    // `docker exec -i <name> sh -c <cmd>` runs <cmd> here; mysql/mysqldump log their argv and MYSQL_PWD.
    write(path.join(bin, 'docker'), '#!/bin/sh\nshift 3\nexec "$@"\n');
    write(path.join(bin, 'mysql'), `#!/bin/sh\ncase "$*" in *-N*) printf "qtapp\\n"; exit 0;; esac\ncat >/dev/null\necho "mysql $* pwd=$MYSQL_PWD" >>"${calls}"\n`);
    write(path.join(bin, 'mysqldump'), `#!/bin/sh\necho "mysqldump $* pwd=$MYSQL_PWD" >>"${calls}"\necho "-- Dump completed"\n`);
    for (const f of ['docker', 'mysql', 'mysqldump']) fs.chmodSync(path.join(bin, f), 0o755);
    const env = { MYSQL_USER: 'qtapp', MYSQL_PASSWORD_FILE: pwFile };
    const saved = { PATH: process.env.PATH, MYSQL_USER: process.env.MYSQL_USER, MYSQL_PASSWORD_FILE: process.env.MYSQL_PASSWORD_FILE };
    Object.assign(process.env, env, { PATH: `${bin}${path.delimiter}${saved.PATH ?? ''}` });
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const exec: DockerApi['execInContainer'] = async (_name, cmd) => {
      const { stdout } = await execFileAsync(cmd[0]!, cmd.slice(1), { env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
      return { stdout, stderr: '' };
    };
    const h = setup(t, { execInContainer: exec }, [makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', image: 'mysql:8' })]);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.driver, 'mysql');
    await h.mgr.restoreBackup(h.stack(), rec!.id);
    const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
    const dump = lines.find((l) => l.startsWith('mysqldump ')) ?? '';
    const load = lines.find((l) => l.startsWith('mysql ')) ?? '';
    assert.match(dump, /-uqtapp pwd=pw-file-9d1a$/, 'the backup did not use the _FILE password');
    assert.match(load, /^mysql -uqtapp pwd=pw-file-9d1a$/, `the restore authenticated differently: ${load}`);
    assert.doesNotMatch(dump.replace(/pwd=.*$/, '') + load.replace(/pwd=.*$/, ''), /pw-file-9d1a|-p/, 'a password reached argv');
  });

  it('mysql database names are passed as one word each; a name starting with - is refused loudly', async (t) => {
    const bin = path.join(tmpDir(t, 'quietus-r07-bin-'), 'bin');
    const run = async (names: string) => {
      write(path.join(bin, 'mysql'), `#!/bin/sh\nprintf '${names}'\n`);
      write(path.join(bin, 'mysqldump'), '#!/bin/sh\nfor a in "$@"; do echo "arg[$a]"; done\necho "-- Dump completed"\n');
      fs.chmodSync(path.join(bin, 'mysql'), 0o755);
      fs.chmodSync(path.join(bin, 'mysqldump'), 0o755);
      const outs: string[] = [];
      const exec: DockerApi['execInContainer'] = async (_name, cmd) => {
        const { stdout } = await execFileAsync(cmd[0]!, cmd.slice(1), { cwd: bin, env: { PATH: `${bin}:/usr/bin:/bin`, MYSQL_USER: 'qtapp', MYSQL_PASSWORD: 'pw' } });
        outs.push(stdout);
        return { stdout, stderr: '' };
      };
      const h = setup(t, { execInContainer: exec }, [makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', image: 'mysql:8' })]);
      return { outs, h };
    };
    // `*` runs in a folder holding files (cwd = bin), so a glob would expand to mysql and mysqldump.
    const ok = await run('information_schema\\nmy db\\n*\\n');
    await ok.h.mgr.createBackup(ok.h.stack(), '1.0');
    const args = (ok.outs.find((o) => o.includes('arg[')) ?? '').trim().split('\n');
    assert.deepEqual(args.slice(0, 3), ['arg[--databases]', 'arg[my db]', 'arg[*]']);

    const bad = await run('qtapp\\n--result-file=/tmp/x\\n');
    await assert.rejects(bad.h.mgr.createBackup(bad.h.stack(), '1.0'), /refusing to dump database "--result-file=\/tmp\/x": its name starts with -/);
    assert.equal(bad.outs.some((o) => o.includes('arg[')), false, 'mysqldump ran with an option-shaped name');
  });

  it('a load that runs past the restore time limit is killed, and the database is stopped (fake timer, real child process)', async (t) => {
    const dir = tmpDir(t, 'quietus-r07-');
    const bin = path.join(dir, 'bin');
    const marker = path.join(dir, 'started');
    write(path.join(bin, 'docker'), `#!/bin/sh\ntouch "${marker}"\nexec sleep 60\n`);
    fs.chmodSync(path.join(bin, 'docker'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    t.after(() => {
      process.env.PATH = savedPath;
    });
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16' }),
      makeContainer({ name: 'pg-app', stackName: 'pg', serviceName: 'app', image: 'example/app:1' }),
    ]);
    const sql = path.join(dir, 'dump.sql');
    fs.writeFileSync(sql, 'SELECT 1;\n');
    db.addBackup({ id: 'pgb00001', stackName: 'pg', driver: 'postgres', backend: 'zstd', fromTag: '1', location: sql, sizeBytes: 10, createdAt: '2026-01-01T00:00:00Z', verified: true });
    const ops: string[] = [];
    const docker = new FakeDocker({
      listContainers: async () => db.getStack('pg')?.containers ?? [],
      containerLifecycle: async (name, op) => {
        ops.push(`${op} ${name}`);
        return op;
      },
    });
    const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
    mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => mock.timers.reset());
    const restore = settle(mgr.restoreBackup(db.getStack('pg')!, 'pgb00001'));
    for (let i = 0; i < 2000 && !fs.existsSync(marker); i++) await new Promise((r) => setImmediate(r));
    assert.ok(fs.existsSync(marker), 'the load never started');
    mock.timers.tick(restoreTimeoutMs(db.getSettings()));
    const out = await restore;
    assert.match(out.err ?? '', /Database restore failed: no result after .* min \(the restore time limit in Settings\)/);
    assert.match(out.err ?? '', /on hold until an operator clears it/);
    assert.deepEqual(ops, ['stop pg-app', 'stop pg-db']);
  });
});

describe('R07: the updater pins a failed rollback by the project label', () => {
  it('every stopped container of the project is pinned; one still running with a restart policy is said loudly', async (t) => {
    const dir = tmpDir(t, 'quietus-r07-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  app:\n    image: example/app:1.0\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath })]);
    const pinned: string[] = [];
    const docker = new FakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      composeUp: async () => 'up',
      composeStop: async () => 'stopped',
      listContainers: async () => [{ ...makeContainer({ name: 'app' }), state: 'exited', health: 'unhealthy', exitCode: 1 }],
      // `app-old` is not in the last scan: only the project label finds it.
      composeProjectMembers: async () => [
        { name: 'app', state: 'exited' },
        { name: 'app-old', state: 'exited' },
        { name: 'app-cron', state: 'running' },
      ],
      restartPolicy: async (name) => (name === 'app-cron' ? 'always' : 'unless-stopped'),
      setRestartPolicy: async (name, p) => void pinned.push(`${name} ${p}`),
    });
    class FailingRestore extends BackupManager {
      override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
        const b: BackupRecord = { id: 'bk000001', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '1.0', location: '', sizeBytes: 1, createdAt: '', verified: true };
        db.addBackup(b);
        return b;
      }
      override async restoreBackup(): Promise<void> {
        throw new Error('Database restore failed (exit 3)');
      }
    }
    const updater = new StackUpdater(db, docker, new FailingRestore(db, docker, path.join(dir, 'backups')), stacksDir);
    Object.assign(updater, { escalate: async () => undefined, waitForHealthy: async () => false });
    const res = await updater.executeUpdate(db.getStack('app')!, 'app', '1.1');
    assert.equal(res.ok, false);
    assert.deepEqual(pinned.sort(), ['app no', 'app-old no']);
    const hold = db.getStack('app')?.hold;
    assert.deepEqual(hold?.restartPolicies, { app: 'unless-stopped', 'app-old': 'unless-stopped' });
    assert.match(hold?.reason ?? '', /app-cron is still running with restart policy always/);
    const loud = db.listWorkLogs().find((w) => /Hold after failed rollback of app is incomplete/.test(w.summary));
    assert.equal(loud?.outcome, 'error');
    assert.match(loud?.details ?? '', /app-cron is still running with restart policy always.*Stop these containers by hand/);
  });
});
