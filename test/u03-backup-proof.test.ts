import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { proveBackup } from '../src/server/backup-proof.js';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { scanDump, tableCountCommand } from '../src/server/rehearsal/mounts.js';
import type { BackupMount, BackupProof } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// U03: a backup is restored in a throwaway copy when it is taken and once a week; only a bad backup is called bad.
const GB = 1024 ** 3;
const DAY = 86_400_000;
const LIVE_PASSWORD = 'live-password';
const GLOBALS = 'CREATE ROLE app;\n-- PostgreSQL database cluster dump complete\n';
const MYSQL = 'USE `app`;\nCREATE TABLE `t` (id int);\n-- Dump completed on 2026-12-11\n';
/** `pg_restore -l` of a dump with two tables, one of them partitioned. */
const TOC = ['; Archive', '215; 1259 1 TABLE public a app', '216; 1259 2 TABLE public b app', '3300; 0 0 TABLE ATTACH public b_1 app', '3301; 0 1 TABLE DATA public a app'].join('\\n');

interface Copy {
  /** What loading the dump into the copy says; it then fails. */
  loadError?: string;
  /** The copy's container is not running, with this log. */
  dead?: string;
  /** Tables counted in the copy, per database. */
  tables?: string;
  /** Images `docker image inspect` finds. */
  images?: string;
  /** Seconds `docker run` takes. */
  slowRun?: number;
}

/** Stack `s` with an app folder and, when `engine` is set, a database; `docker` on PATH plays the copy. */
function rig(t: TestContext, engine: 'postgres' | 'mysql' | null, copy: Copy = {}) {
  const dir = tmpDir(t, 'quietus-u03-');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  const vol = path.join(dir, 'vol');
  fs.mkdirSync(bin);
  fs.mkdirSync(vol);
  fs.writeFileSync(path.join(vol, 'a.txt'), 'hello '.repeat(50));
  const script = [
    '#!/bin/sh',
    `echo "docker $*" >> "${log}"`,
    'case "$1" in',
    `  image) case " ${copy.images ?? ''} " in *" $5 "*) exit 0 ;; esac; exit 1 ;;`,
    `  run) sleep ${copy.slowRun ?? 0}; exit 0 ;;`,
    '  rm) exit 0 ;;',
    `  logs) printf '%s\\n' '${copy.dead ?? ''}'; exit 0 ;;`,
    'esac',
    'cat > /dev/null',
    `case "$*" in *"pg_restore -l"*) printf '${TOC}\\n'; exit 0 ;; esac`,
    `case "$*" in *quietus-proof-*) ${copy.loadError ? `echo '${copy.loadError}' >&2; exit 1` : 'exit 0'} ;; esac`,
    '',
  ];
  fs.writeFileSync(path.join(bin, 'docker'), script.join('\n'), { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  t.after(() => void (process.env.PATH = savedPath));

  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  const live = { image: 'sha256:live' };
  const setStack = (dbMounts: Array<{ type: 'bind'; source: string; destination: string }> = []) =>
    db.upsertDiscoveredContainers([
      makeContainer({ name: 's-app', stackName: 's', serviceName: 'app', image: 'example/app:1.0', mounts: [{ type: 'bind', source: vol, destination: '/data' }] }),
      ...(engine ? [makeContainer({ name: 's-db', stackName: 's', serviceName: 'db', image: `${engine}:8`, envHints: { POSTGRES_USER: 'app' }, mounts: dbMounts })] : []),
    ]);
  setStack();
  const lifecycle: string[] = [];
  const docker = new UnlockedFakeDocker({
    listContainers: async () => db.getStack('s')?.containers ?? [],
    containerLifecycle: async (name, op) => {
      lifecycle.push(`${op} ${name}`);
      return op;
    },
    inspectContainer: async (name) => ({
      Id: name,
      Name: `/${name}`,
      Image: live.image,
      Config: { Env: [`POSTGRES_PASSWORD=${LIVE_PASSWORD}`], Cmd: ['postgres', '-c', 'max_connections=50'] },
      State: { Status: name.startsWith('quietus-proof-') && copy.dead !== undefined ? 'exited' : 'running' },
    }),
    execInContainer: async (name, cmd) => {
      const said = cmd.join(' ');
      if (name.startsWith('quietus-proof-')) {
        if (/pg_isready|ping/.test(said) && copy.dead !== undefined) throw new Error('not running');
        return { stdout: /count\(\*\)/.test(said) ? `${copy.tables ?? '2'}\n` : 'ROLE app\n', stderr: '' };
      }
      return { stdout: 'app\n', stderr: '' };
    },
    execToFile: async (_name, cmd, out) => {
      execFileSync('zstd', ['-q', '-f', '-o', out], { input: engine === 'mysql' ? MYSQL : cmd[0] === 'pg_dumpall' ? GLOBALS : 'PGDMP\n' });
    },
  });
  const backupsDir = path.join(dir, 'backups');
  const mgr = new BackupManager(db, docker, backupsDir);
  const alerts: string[] = [];
  mgr.alert = async (_s, reason) => void alerts.push(reason);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const logs = () => db.listWorkLogs().map((w) => `${w.outcome} ${w.summary}\n${w.details ?? ''}`);
  const leftovers = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => f.startsWith('.proof-')) : []);
  /** The stack's newest backup as if its last try was `days` ago. */
  const age = (days: number) => {
    const b = db.listBackups('s')[0]!;
    db.setBackupProof(b.id, { ...b.proof!, at: new Date(Date.now() - days * DAY).toISOString() });
  };
  return { dir, vol, db, docker, mgr, live, setStack, lifecycle, alerts, calls, logs, leftovers, age, backupsDir, stack: () => db.getStack('s')!, newest: () => db.listBackups('s')[0] };
}

describe('U03: a new backup is restored in a throwaway copy', () => {
  it('postgres: the dump loads into a new container of the same image, the tables are counted, the copy is removed', async (t) => {
    const h = rig(t, 'postgres');
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.proof?.state, 'restored', rec?.proof?.detail);
    assert.equal(rec.proof.detail, '1 database loaded, 2 tables; 1 folder unpacked (1 files and folders)');
    assert.equal(rec.proof.image, 'sha256:live');
    assert.deepEqual(h.newest()?.proof, rec.proof, 'the record keeps it');

    const run = h.calls().find((c) => c.startsWith('docker run')) ?? '';
    assert.match(run, /--pull never .*--label quietus\.helper=proof --label quietus\.helper\.owner=\S+ --network none .*sha256:live postgres -c max_connections=50$/);
    assert.doesNotMatch(run, / (-v|--volume|--mount|-p) /, 'the copy gets no folder and no port');
    assert.equal(run.includes(LIVE_PASSWORD), false, 'the live password was given to the copy');
    const name = /--name (\S+)/.exec(run)?.[1];
    assert.equal(h.calls().at(-1), `docker rm -f -v ${name}`);
    assert.deepEqual(h.leftovers(), []);
    assert.ok(h.logs().some((l) => /Restored in a throwaway copy: 1 database loaded/.test(l)));
  });

  it('mysql: the same, counted once over all databases', async (t) => {
    const h = rig(t, 'mysql', { tables: '1' });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.match(rec?.proof?.detail ?? '', /^the dump loaded, 1 tables;/);
    assert.match(h.calls().find((c) => c.startsWith('docker run')) ?? '', /-e MYSQL_ROOT_PASSWORD=[0-9a-f]{36} /);
  });

  it('a dump that does not load is no backup: nothing is recorded, the files go, the reason is the first error line', async (t) => {
    const h = rig(t, 'postgres', { loadError: 'psql:<stdin>:3: ERROR:  syntax error at or near "x"\nLINE 1: a row of the dump' });
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), (err: Error) => {
      assert.match(err.message, /^Backup of s was not kept, because it could not be restored: the dump did not load into a new Postgres of the same image: .*syntax error/);
      assert.doesNotMatch(err.message, /a row of the dump/);
      return true;
    });
    assert.deepEqual(h.db.listBackups('s'), []);
    assert.deepEqual(fs.readdirSync(path.join(h.backupsDir, 's')), []);
    assert.match(h.calls().at(-1) ?? '', /^docker rm -f -v quietus-proof-/);
  });

  it('fewer tables than the dump holds is no backup either', async (t) => {
    const h = rig(t, 'postgres', { tables: '1' });
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /the dump holds 2 tables in database app, and 1 arrived/);
    assert.deepEqual(h.db.listBackups('s'), []);
  });

  it('a scheduled backup that does not restore sends an alert', async (t) => {
    const h = rig(t, 'postgres', { tables: '0' });
    h.db.updateStack('s', { backupSchedule: 'daily-03' });
    const at = new Date();
    at.setHours(3, 5, 0, 0);
    h.mgr.now = () => at.getTime();
    await h.mgr.runDueScheduledBackups();
    assert.equal(h.alerts.length, 1, h.logs().join('\n'));
    assert.match(h.alerts[0]!, /could not be restored/);
  });

  // The try failing is not the backup failing: these keep the backup, or an update would stop for no reason.
  for (const [what, copy, says] of [
    ['the disk is full', { loadError: 'ERROR: could not extend file: No space left on device' }, /could not take the dump: .*No space left/],
    ['an extension needs its settings', { loadError: 'ERROR: timescaledb must be loaded via shared_preload_libraries' }, /could not take the dump/],
    ['the database does not start alone', { dead: `FATAL: could not open /etc/pg.conf password=${LIVE_PASSWORD}` }, /does not start by itself, without its folders and settings: FATAL: could not open/],
    ['the tables cannot be counted', { tables: 'oops' }, /tables of the copy in database app could not be counted/],
  ] as Array<[string, Copy, RegExp]>) {
    it(`${what}: the backup is kept, and says it was not tried out`, async (t) => {
      const h = rig(t, 'postgres', copy);
      const rec = await h.mgr.createBackup(h.stack(), '1.0');
      assert.equal(rec?.proof?.state, 'not-tried');
      assert.match(rec.proof.detail, says);
      assert.equal(rec.proof.detail.includes(LIVE_PASSWORD), false, 'a password from the log is in the record');
      assert.equal(rec.verified, true);
      assert.ok(h.logs().some((l) => /Not tried out: .*It was read back in full\./.test(l)));
      assert.match(h.calls().at(-1) ?? '', /^docker rm -f -v/);
    });
  }

  it('a load error in a database that has its own config file says so instead of blaming the backup; a time zone file does not count', async (t) => {
    const h = rig(t, 'postgres', { loadError: 'ERROR: type "geometry" does not exist' });
    h.setStack([{ type: 'bind', source: path.join(h.dir, 'pg.conf'), destination: '/etc/postgresql/postgresql.conf' }]);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.match(rec?.proof?.detail ?? '', /runs without the mounted \/etc\/postgresql\/postgresql\.conf/);
    h.setStack([{ type: 'bind', source: '/etc/localtime', destination: '/etc/localtime' }]);
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /could not be restored/);
  });

  it("too little room on Docker's disk: no copy is started", async (t) => {
    const h = rig(t, 'postgres');
    h.mgr.freeBytes = (dir) => (dir === '/' ? GB : 50 * GB);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.match(rec?.proof?.detail ?? '', /too little free space on Docker's disk/);
    assert.equal(h.calls().some((c) => c.startsWith('docker run')), false);
  });

  it('switched off: nothing is tried, at the backup or weekly', async (t) => {
    const h = rig(t, 'postgres');
    h.db.updateSettings({ proveBackups: false });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.proof, undefined);
    assert.equal(await h.mgr.proveOneDue(), null);
    assert.equal(h.calls().some((c) => c.startsWith('docker run')), false);
  });

  it('at the time limit the copy is removed and the backup counts as not tried', async (t) => {
    const h = rig(t, 'postgres', { slowRun: 30 });
    h.db.updateSettings({ proveBackups: false });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    const started = Date.now();
    const proof = await proveBackup({ docker: h.docker, backupsDir: h.backupsDir, freeBytes: () => 50 * GB, driver: 'postgres', manifest: rec!.location, target: h.stack().containers.find((c) => c.name === 's-db')!, stored: false, limitMs: 1_500 });
    assert.ok(Date.now() - started < 15_000, 'it waited for docker run');
    assert.deepEqual([proof.state, proof.detail], ['not-tried', 'not finished within 0.025 min']);
    assert.match(h.calls().at(-1) ?? '', /^docker rm -f -v quietus-proof-/);
  });
});

describe('U03: folders', () => {
  it('odd names (an accent, a backslash, a new folder without write permission) are unpacked, found and restored', async (t) => {
    const h = rig(t, null);
    for (const f of ['Café.txt', 'back\\slash.txt', 'tab\there', '-dash']) fs.writeFileSync(path.join(h.vol, f), f);
    fs.mkdirSync(path.join(h.vol, 'locked'));
    fs.writeFileSync(path.join(h.vol, 'locked', 'in.txt'), 'x');
    fs.chmodSync(path.join(h.vol, 'locked'), 0o500);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.proof?.state, 'restored', rec?.proof?.detail);
    assert.equal(rec.proof.detail, '1 folder unpacked (7 files and folders)');
    assert.deepEqual(h.leftovers(), [], 'the unpacked copy is still there');

    fs.chmodSync(path.join(h.vol, 'locked'), 0o700);
    fs.rmSync(path.join(h.vol, 'Café.txt'));
    await h.mgr.restoreBackup(h.stack(), rec.id);
    fs.chmodSync(path.join(h.vol, 'locked'), 0o700); // so the test's folder can be removed
    assert.equal(fs.readFileSync(path.join(h.vol, 'Café.txt'), 'utf8'), 'Café.txt');
    assert.equal(h.stack().hold, null, 'a good restore held the stack');
  });

  it('a restore of thousands of accented names compares them whole, however the listing is cut into chunks', async (t) => {
    const h = rig(t, null);
    for (let i = 0; i < 4000; i++) fs.writeFileSync(path.join(h.vol, `${'é'.repeat(20)}${i}`), '');
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.equal(rec?.proof?.state, 'restored', rec?.proof?.detail);
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.equal(h.stack().hold, null);
    assert.equal(fs.readdirSync(h.vol).length, 4001);
  });

  it('no room to unpack: not tried', async (t) => {
    const h = rig(t, null);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    const proof = await proveBackup({ docker: h.docker, backupsDir: h.backupsDir, freeBytes: () => 1000, driver: 'volume-tar', manifest: rec!.location, target: null, stored: true, limitMs: 60_000 });
    assert.deepEqual([proof.state, proof.detail], ['not-tried', 'too little free space where backups are written to unpack the archive of /data (app)']);
  });
});

describe('U03: the newest backup of every stack is tried again once a week', () => {
  const archive = (h: ReturnType<typeof rig>) => {
    const b = h.newest()!;
    return path.join(path.dirname(b.location), (JSON.parse(fs.readFileSync(b.location, 'utf8')) as { mounts: BackupMount[] }).mounts[0]!.file);
  };

  it('not before a week, then once; the stack and the backup stay as they are', async (t) => {
    const h = rig(t, null);
    await h.mgr.createBackup(h.stack(), '1.0');
    h.age(6);
    assert.equal(await h.mgr.proveOneDue(), null);
    h.age(8);
    const file = archive(h);
    const before = [fs.readFileSync(file, 'hex'), fs.readFileSync(path.join(h.vol, 'a.txt'), 'utf8'), h.lifecycle.length];
    let told = 0;
    const proof = await h.mgr.proveOneDue(() => void told++);
    assert.equal(proof?.state, 'restored', proof?.detail);
    assert.deepEqual([fs.readFileSync(file, 'hex'), fs.readFileSync(path.join(h.vol, 'a.txt'), 'utf8'), h.lifecycle.length], before);
    assert.equal(told, 1);
    assert.equal(h.newest()?.proof?.at, proof.at);
    assert.deepEqual(h.alerts, []);
    assert.equal(await h.mgr.proveOneDue(), null, 'tried twice in a week');
  });

  for (const [what, harm, says] of [
    ['cut short', (f: string) => fs.truncateSync(f, Math.floor(fs.statSync(f).size / 2)), /cannot be read back, so it is damaged or cut short/],
    ['deleted', (f: string) => fs.rmSync(f), /is missing from the backup/],
  ] as Array<[string, (f: string) => void, RegExp]>) {
    it(`an archive ${what} on the shelf: said on the backup, in the work log and as an alert, and the backup is left alone`, async (t) => {
      const h = rig(t, null);
      await h.mgr.createBackup(h.stack(), '1.0');
      h.age(8);
      harm(archive(h));
      const proof = await h.mgr.proveOneDue();
      assert.equal(proof?.state, 'failed', proof?.detail);
      assert.match(proof.detail, says);
      assert.equal(h.newest()?.proof?.state, 'failed');
      assert.ok(h.logs().some((l) => /^error Could not restore the backup of s from /.test(l)));
      assert.equal(h.alerts.length, 1);
      assert.match(h.alerts[0]!, /Could not restore the backup of s .*The backup was left as it is/);
    });
  }

  it('the whole backup folder gone is a failed backup', async (t) => {
    const h = rig(t, null);
    await h.mgr.createBackup(h.stack(), '1.0');
    h.age(8);
    fs.rmSync(path.dirname(h.newest()!.location), { recursive: true });
    assert.match((await h.mgr.proveOneDue())?.detail ?? '', /^its files are gone from /);
  });

  it('a backup never tried, from before Quietus wrote a manifest, is looked at once and not called bad', async (t) => {
    const h = rig(t, null);
    h.db.addBackup({ id: 'old1', stackName: 's', driver: 'postgres', backend: 'zstd', fromTag: '1', location: path.join(h.dir, 'dump.sql'), sizeBytes: 5, createdAt: '2026-01-01T00:00:00Z', verified: true });
    assert.deepEqual([(await h.mgr.proveOneDue())?.state, h.newest()?.proof?.detail], ['not-tried', 'it is from before Quietus wrote a manifest']);
    assert.equal(await h.mgr.proveOneDue(), null);
    assert.deepEqual(h.alerts, []);
  });

  it('the image the dump was tried with is used while it is here; with another image a load error blames nobody', async (t) => {
    const copy: Copy = { images: 'sha256:live' };
    const h = rig(t, 'postgres', copy);
    await h.mgr.createBackup(h.stack(), '1.0');
    h.live.image = 'sha256:newer';
    h.age(8);
    assert.equal((await h.mgr.proveOneDue())?.image, 'sha256:live');

    const g = rig(t, 'postgres', { loadError: 'ERROR: relation does not exist' });
    const rec = { id: 'b1', stackName: 's', driver: 'postgres' as const, backend: 'zstd' as const, fromTag: '1', sizeBytes: 5, createdAt: '2026-01-01T00:00:00Z', verified: true, target: { service: 'db', container: 's-db' } };
    g.db.updateSettings({ proveBackups: false });
    const taken = await g.mgr.createBackup(g.stack(), '1.0');
    g.db.updateSettings({ proveBackups: true });
    const old: BackupProof = { state: 'restored', at: '2026-01-01T00:00:00Z', detail: 'x', image: 'sha256:gone' };
    g.db.addBackup({ ...rec, createdAt: new Date(Date.now() + 1000).toISOString(), location: taken!.location, proof: old });
    const proof = await g.mgr.proveOneDue();
    assert.equal(proof?.state, 'not-tried');
    assert.match(proof.detail, /may not be the one it came from/);
  });

  it('a stack on hold, a custom command and a watch-only Quietus are left alone', async (t) => {
    const h = rig(t, null);
    await h.mgr.createBackup(h.stack(), '1.0');
    h.age(8);
    h.db.updateSettings({ watchOnly: true });
    assert.equal(await h.mgr.proveOneDue(), null);
    h.db.updateSettings({ watchOnly: false });
    h.db.addBackup({ id: 'c1', stackName: 's', driver: 'custom', backend: 'zstd', fromTag: '1', location: h.dir, sizeBytes: 5, createdAt: new Date(Date.now() + 1000).toISOString(), verified: false });
    assert.equal(await h.mgr.proveOneDue(), null);
  });
});

describe('U03: counting what a dump holds', () => {
  it('a CREATE TABLE inside a stored routine is not a table of the dump', async () => {
    const lines = ['USE `app`;', 'CREATE TABLE `a` (', 'DELIMITER ;;', 'CREATE PROCEDURE p() BEGIN', 'CREATE TABLE x (id int);', 'END ;;', 'DELIMITER ;', 'CREATE TABLE `b` (', '-- Dump completed'];
    assert.deepEqual(await scanDump(lines, 'mysql'), { tables: 2, complete: true });
  });
  it("MariaDB's system-versioned tables are counted", () => {
    assert.match(tableCountCommand('mysql').join(' '), /table_type in \('BASE TABLE','SYSTEM VERSIONED'\)/);
  });
});
