import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { without } from '../src/server/dump-files.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R17: dumps stream to files, `verified` means the content was read back, and a backup in the old format still restores.
const zst = (file: string, text: string) => execFileSync('zstd', ['-q', '-f', '-o', file], { input: text });
const unzst = (file: string): string => execFileSync('zstd', ['-dc', file]).toString();
const GLOBALS = 'CREATE ROLE app;\nALTER ROLE app WITH SUPERUSER;\nCREATE ROLE reader;\nALTER ROLE reader WITH LOGIN;\n-- PostgreSQL database cluster dump complete\n';
const MYSQL = 'CREATE TABLE `t` (id int);\nINSERT INTO `t` VALUES (1);\n-- Dump completed on 2026-12-11\n';

/**
 * Stack `s`: an app and a database of `engine`, the compose file on disk. A fake `docker` on PATH stands for
 * `docker exec -i`: it logs its arguments, keeps what it was fed (stdin.<n>), and its pg_restore fails on an archive
 * without the closing PGDMP-END line. `dumps` is what each streamed dump command writes.
 */
function setup(t: TestContext, engine: 'postgres' | 'mysql', dumps: (cmd: string[]) => string) {
  const dir = tmpDir(t, 'quietus-r17-');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      `n=$(( $(cat "${dir}/n" 2>/dev/null || echo 0) + 1 )); echo $n > "${dir}/n"`,
      `echo "docker $*" >> "${log}"`,
      `cat > "${dir}/stdin.$n"`,
      `case "$*" in *pg_restore*) grep -q PGDMP-END "${dir}/stdin.$n" || { echo "pg_restore: error: could not read from input file: end of file" >&2; exit 1; } ;; esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  t.after(() => void (process.env.PATH = savedPath));

  const stacksDir = path.join(dir, 'stacks');
  const compose = `services:\n  app:\n    image: example/app:1.0\n  db:\n    image: ${engine}:8\n`;
  const composePath = createStackOnDisk(stacksDir, 's', compose);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 's-app', stackName: 's', serviceName: 'app', image: 'example/app:1.0', currentTag: '1.0', composeFile: composePath }),
    makeContainer({ name: 's-db', stackName: 's', serviceName: 'db', image: `${engine}:8`, currentTag: '8', composeFile: composePath, envHints: { POSTGRES_USER: 'app' } }),
  ]);
  const streamed: string[][] = [];
  const buffered: string[][] = [];
  const docker = new FakeDocker({
    listContainers: async () => db.getStack('s')?.containers ?? [],
    containerLifecycle: async (_n, op) => op,
    // Small catalogue queries only: the database names at backup, the roles and tablespaces at restore.
    execInContainer: async (_name, cmd) => {
      buffered.push(cmd);
      return { stdout: cmd.join(' ').includes('pg_roles') ? 'ROLE app\nROLE postgres\nTABLESPACE pg_default\n' : 'postgres\napp\n', stderr: '' };
    },
    execToFile: async (_name, cmd, out) => {
      streamed.push(cmd);
      zst(out, dumps(cmd));
    },
  });
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const fed = (n: number) => fs.readFileSync(path.join(dir, `stdin.${n}`), 'utf8');
  return { dir, db, docker, mgr, stacksDir, compose, composePath, streamed, buffered, calls, fed, stack: () => db.getStack('s')! };
}

const pgDumps = (cut?: string) => (cmd: string[]) => (cmd[0] === 'pg_dumpall' ? GLOBALS : cmd.at(-1) === cut ? `PGDMP ${cmd.at(-1)}\n` : `PGDMP ${cmd.at(-1)}\nPGDMP-END\n`);

describe('R17: database dumps stream to files', () => {
  it('postgres: the globals and one custom-format dump per database go straight to files, never through a buffer', async (t) => {
    const h = setup(t, 'postgres', pgDumps());
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(path.basename(rec.location), 'manifest.json');
    assert.deepEqual(h.streamed, [
      ['pg_dumpall', '--globals-only', '-U', 'app'],
      ['pg_dump', '-Fc', '-Z0', '-U', 'app', '-d', 'postgres'],
      ['pg_dump', '-Fc', '-Z0', '-U', 'app', '-d', 'app'],
    ]);
    assert.equal(h.buffered.some((c) => /pg_dump/.test(c.join(' '))), false, 'a dump went through the in-memory exec');
    const folder = path.dirname(rec.location);
    assert.equal(unzst(path.join(folder, 'globals.sql.zst')), GLOBALS);
    assert.equal(unzst(path.join(folder, 'db-1.pgdump.zst')), 'PGDMP app\nPGDMP-END\n');
    assert.equal(rec.verified, true);
  });

  it('postgres: every dump is read back by pg_restore in the database container before the backup counts', async (t) => {
    const h = setup(t, 'postgres', pgDumps());
    await h.mgr.createBackup(h.stack(), '1.0');
    assert.deepEqual(h.calls(), ['docker exec -i s-db pg_restore -f /dev/null', 'docker exec -i s-db pg_restore -f /dev/null']);
    assert.equal(h.fed(2), 'PGDMP app\nPGDMP-END\n');
  });

  it('mysql: the dump goes straight to dump.sql.zst', async (t) => {
    const h = setup(t, 'mysql', () => MYSQL);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.equal(h.streamed.length, 1);
    assert.deepEqual(h.buffered, []);
    assert.equal(unzst(path.join(path.dirname(rec.location), 'dump.sql.zst')), MYSQL);
  });
});

describe('R17: verified means the content was checked', () => {
  it('postgres: a database dump cut short is not kept as a backup', async (t) => {
    const h = setup(t, 'postgres', pgDumps('app'));
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /Backup of s was not kept: the dump of database app cannot be read back \(exit 1\): pg_restore: error: could not read from input file: end of file/);
    assert.deepEqual(h.db.listBackups('s'), [], 'a truncated dump was recorded as a backup');
    assert.deepEqual(fs.readdirSync(path.join(h.dir, 'backups', 's')), [], 'the truncated files were left behind');
  });

  it('postgres: globals without the closing line are not kept', async (t) => {
    const h = setup(t, 'postgres', (cmd) => (cmd[0] === 'pg_dumpall' ? 'CREATE ROLE app;\n' : 'PGDMP\nPGDMP-END\n'));
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /Backup of s was not kept: globals\.sql\.zst does not end with the dump's closing line, so it is cut short/);
    assert.deepEqual(h.db.listBackups('s'), []);
  });

  it('mysql: a dump without its closing line is not kept', async (t) => {
    const h = setup(t, 'mysql', () => 'CREATE TABLE `t` (id int);\nINSERT INTO `t` VAL');
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /Backup of s was not kept: dump\.sql\.zst does not end with the dump's closing line, so it is cut short/);
    assert.deepEqual(h.db.listBackups('s'), []);
  });

  it('a dump file cut short on disk fails the check too', async (t) => {
    const h = setup(t, 'mysql', () => MYSQL.repeat(200));
    const cut: FakeDocker['execToFile'] = async (_n, _c, out) => {
      zst(out, MYSQL.repeat(200));
      fs.truncateSync(out, Math.floor(fs.statSync(out).size / 2));
    };
    Object.assign(h.docker, { execToFile: cut });
    await assert.rejects(h.mgr.createBackup(h.stack(), '1.0'), /Backup of s was not kept: dump\.sql\.zst /);
    assert.deepEqual(h.db.listBackups('s'), []);
  });

  it('the update aborts on a truncated dump: compose file put back, no new version started, the app running again', async (t) => {
    const h = setup(t, 'mysql', () => 'CREATE TABLE `t` (id int);\n');
    const steps: string[] = [];
    Object.assign(h.docker, {
      listContainers: async () => h.stack().containers,
      imageId: async () => null,
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      containerLifecycle: async (name: string, op: string) => (steps.push(`${op} ${name}`), 'ok'),
    });
    const updater = new StackUpdater(h.db, h.docker, h.mgr, h.stacksDir);
    const out = await updater.executeUpdate(h.stack(), 'app', '1.1').then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    assert.match(out ?? '', /Backup of s was not kept: dump\.sql\.zst does not end/);
    assert.equal(fs.readFileSync(h.composePath, 'utf8'), h.compose, 'the compose edit was not put back');
    assert.deepEqual(steps, ['stop s-app', 'start s-app'], 'the database stays up for its dump');
    for (const m of ['composeUp', 'composeStop'] as const) assert.equal(h.docker.called().includes(m), false, `${m} ran`);
  });
});

describe('R17: restore', () => {
  it('postgres: globals through psql (roles that exist are not created again), then pg_restore per database', async (t) => {
    const h = setup(t, 'postgres', pgDumps());
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.deepEqual(h.calls().slice(2), [
      'docker exec -i s-db psql -v ON_ERROR_STOP=1 -U app -d postgres',
      'docker exec -i s-db pg_restore --clean --if-exists --exit-on-error -U app -d postgres',
      'docker exec -i s-db pg_restore --clean --if-exists --exit-on-error -U app --create -d postgres',
    ]);
    assert.equal(h.fed(3), 'ALTER ROLE app WITH SUPERUSER;\nCREATE ROLE reader;\nALTER ROLE reader WITH LOGIN;\n-- PostgreSQL database cluster dump complete\n');
    assert.equal(h.fed(5), 'PGDMP app\nPGDMP-END\n');
  });

  it('mysql: the streamed dump is loaded through the mysql client', async (t) => {
    const h = setup(t, 'mysql', () => MYSQL);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.match(h.calls()[0] ?? '', /^docker exec -i s-db sh -c /);
    assert.equal(h.fed(1), MYSQL);
  });

  // Found by check-backup-proof.sh: MySQL 8 answers "Access to system schema 'mysql' is rejected", and nothing was restored.
  it('mysql: a dump of every database loads without the line that drops the server\'s own; every other drop stays', async (t) => {
    const drop = (name: string) => `/*!40000 DROP DATABASE IF EXISTS \`${name}\`*/;\n`;
    const dump = (own: string) => `-- MySQL dump\n${own}\nUSE \`mysql\`;\n${drop('shop')}${MYSQL}`;
    const h = setup(t, 'mysql', () => dump(drop('mysql')));
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    await h.mgr.restoreBackup(h.stack(), rec.id);
    assert.equal(h.fed(1), dump('\n').replace('dump\n\n', 'dump\n'));
  });

  it('the text is found wherever two chunks split it, and binary bytes come through as they are', async () => {
    const bytes = (...parts: Array<string | number[]>) => Buffer.concat(parts.map((p) => Buffer.from(p as string)));
    const all = bytes([0xff, 0, 0xfe, 13, 10], '<cut>', [0xc3], '<cu<cut>', [0xa9, 0x85], '<cu');
    for (let size = 1; size <= all.length; size++) {
      const chunks = async function* () {
        for (let i = 0; i < all.length; i += size) yield all.subarray(i, i + size);
      };
      const got: Buffer[] = [];
      for await (const b of without(chunks(), '<cut>')) got.push(b);
      assert.deepEqual(Buffer.concat(got), bytes([0xff, 0, 0xfe, 13, 10], [0xc3], '<cu', [0xa9, 0x85], '<cu'), `chunks of ${size}`);
    }
  });

  for (const name of ['dump.sql', 'dump.sql.zst']) {
    it(`a postgres backup in the old format (${name}) still restores through psql`, async (t) => {
      const h = setup(t, 'postgres', pgDumps());
      const old = path.join(h.dir, name);
      const sql = 'DROP ROLE IF EXISTS app;\nCREATE ROLE app;\nDROP DATABASE IF EXISTS app;\nCREATE DATABASE app;\n';
      if (name.endsWith('.zst')) zst(old, sql);
      else fs.writeFileSync(old, sql);
      h.db.addBackup({ id: 'old00001', stackName: 's', driver: 'postgres', backend: 'zstd', fromTag: '1', location: old, sizeBytes: 50, createdAt: '2026-01-01T00:00:00Z', verified: true, target: { service: 'db', container: 's-db' } });
      await h.mgr.restoreBackup(h.stack(), 'old00001');
      assert.deepEqual(h.calls(), ['docker exec -i s-db psql -v ON_ERROR_STOP=1 -U app -d postgres']);
      assert.equal(h.fed(1), 'DROP DATABASE IF EXISTS app;\nCREATE DATABASE app;\n');
      assert.ok(fs.existsSync(old), 'the old backup file was removed by its restore');
    });
  }
});
