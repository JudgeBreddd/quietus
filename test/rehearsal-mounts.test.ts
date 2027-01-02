import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type ComposeConfig, buildCopyDefinition } from '../src/server/rehearsal/copy-def.js';
import { DIR_COPY, type DockerRun, dumpToFile, helperArgs, measure, overlayVolumeArgs, parseMeasure, removeScratch, runSteps } from '../src/server/rehearsal/helper.js';
import { type LiveMount, type MountSniff, type ServiceFacts, checkLoad, classifyMount, dbEngine, dumpCommand, imageDbKind, loadScript, parseDuMb, planMounts, scanDump, tableCountCommand } from '../src/server/rehearsal/mounts.js';
import { decide } from '../src/server/rehearsal/pass-rule.js';

const SCRATCH = '/srv/rehearsal/r1';
const APP: ServiceFacts = { image: 'ghcr.io/example/app:2', envKeys: ['TZ'] };
const PG: ServiceFacts = { image: 'postgres:16-alpine', envKeys: ['POSTGRES_USER', 'POSTGRES_PASSWORD'] };

function mount(over: Partial<LiveMount>): LiveMount {
  return {
    svc: 'app', target: '/data', type: 'bind', source: '/stacks/app/data', hostPath: '/stacks/app/data', isFile: false, sizeMb: 10, sharedWith: [],
    sniff: { hits: [], special: false, fsType: 'ext2/ext3', complete: true },
    ...over,
  };
}
function sniff(hits: string[], over: Partial<MountSniff> = {}): MountSniff {
  return { hits, special: false, fsType: 'ext2/ext3', complete: true, ...over };
}

describe('classifyMount (spec § a2)', () => {
  it('a regular file goes to file, even under a database image', () => {
    assert.equal(classifyMount(mount({ isFile: true, target: '/etc/app.conf' }), APP, 5000).cls, 'file');
    assert.equal(classifyMount(mount({ isFile: true, target: '/etc/pg.conf' }), PG, 5000).cls, 'file');
  });
  it('a postgres image goes to db-dump on its data dir or with PG_VERSION at the root; so does a known data dir under any image', () => {
    assert.equal(classifyMount(mount({ target: '/var/lib/postgresql/data', sizeMb: 90_000 }), PG, 5000).cls, 'db-dump');
    assert.equal(classifyMount(mount({ sizeMb: 90_000, sniff: sniff(['/src/PG_VERSION']) }), PG, 5000).cls, 'db-dump');
    assert.equal(classifyMount(mount({ target: '/var/lib/postgresql/data' }), { image: 'ghcr.io/x/custom-db:1', envKeys: ['POSTGRES_USER'] }, 5000).cls, 'db-dump');
  });
  it('at or under the limit goes to copy; over it to overlay', () => {
    assert.equal(classifyMount(mount({ sizeMb: 5000 }), APP, 5000).cls, 'copy');
    assert.equal(classifyMount(mount({ sizeMb: 5001 }), APP, 5000).cls, 'overlay');
  });
});

describe('P1 root rule: a mount that looks like a database is dumped or not rehearsed, never overlay, never a file copy', () => {
  const big = 90_000;
  it('postgres with only POSTGRES_PASSWORD set is dumped (user defaults to postgres), at any size', () => {
    const r = classifyMount(mount({ sizeMb: big, target: '/var/lib/postgresql/data' }), { image: 'postgres:16', envKeys: ['POSTGRES_PASSWORD'] }, 5000);
    assert.deepEqual(r, { cls: 'db-dump', engine: 'postgres' });
    assert.equal(classifyMount(mount({ sizeMb: 1, sniff: sniff(['/src/PG_VERSION']) }), { image: 'postgres:16', envKeys: [] }, 5000).cls, 'db-dump');
  });
  it('bitnami/postgresql and its data dir are postgres; mariadb with only MARIADB_PASSWORD is mysql', () => {
    assert.equal(classifyMount(mount({ target: '/bitnami/postgresql', sizeMb: big }), { image: 'bitnami/postgresql:16', envKeys: [] }, 5000).engine, 'postgres');
    assert.equal(classifyMount(mount({ target: '/bitnami/postgresql', sizeMb: big }), APP, 5000).engine, 'postgres');
    assert.equal(classifyMount(mount({ target: '/var/lib/mysql', sizeMb: big }), { image: 'mariadb:11', envKeys: ['MARIADB_PASSWORD'] }, 5000).engine, 'mysql');
  });
  it('mongo, influx (by image data dir, target or content) are not rehearsed, whatever their size; redis starts empty', () => {
    for (const [m, facts] of [
      [mount({ target: '/data/db', sizeMb: 1 }), { image: 'mongo:7', envKeys: [] }],
      [mount({ target: '/var/lib/influxdb2', sizeMb: 1 }), { image: 'influxdb:2', envKeys: [] }],
      [mount({ target: '/data/db', sizeMb: big }), APP],
      [mount({ sizeMb: big, sniff: sniff(['/src/WiredTiger.wt']) }), APP],
    ] as [LiveMount, ServiceFacts][]) {
      const r = classifyMount(m, facts, 5000);
      assert.equal(r.cls, 'skip', `${facts.image} ${m.target} ${m.sniff.hits.join(',')}`);
      assert.match(r.note ?? '', /cannot dump/);
    }
    assert.equal(classifyMount(mount({ sizeMb: big }), { image: 'redis:7-alpine', envKeys: [] }, 5000).cls, 'empty');
    assert.equal(classifyMount(mount({ sizeMb: 1, sniff: sniff(['/src/dump.rdb']) }), APP, 5000).cls, 'empty');
  });
  it('a postgres or mysql data dir found by content under an unknown image is dumped, never overlaid', () => {
    assert.equal(classifyMount(mount({ sizeMb: big, sniff: sniff(['/src/PG_VERSION']) }), APP, 5000).engine, 'postgres');
    assert.equal(classifyMount(mount({ sizeMb: big, sniff: sniff(['/src/aria_log_control']) }), APP, 5000).engine, 'mysql');
    assert.equal(classifyMount(mount({ sizeMb: 1, sniff: sniff(['/src/ibdata1']) }), APP, 5000).cls, 'db-dump');
  });
  it('sqlite in an app dir: copied when it fits, with the advisory; over the limit not rehearsed', () => {
    const small = classifyMount(mount({ sizeMb: 3, sniff: sniff(['/src/db/home-assistant_v2.db', '/src/db/home-assistant_v2.db-wal']) }), APP, 5000);
    assert.deepEqual(small, { cls: 'copy', advisory: 'advisory: sqlite on a non-snapshot copy' });
    const large = classifyMount(mount({ sizeMb: big, sniff: sniff(['/src/library/index.sqlite3']) }), APP, 5000);
    assert.equal(large.cls, 'skip');
    assert.match(large.note ?? '', /sqlite/);
    assert.equal(classifyMount(mount({ isFile: true, hostPath: '/stacks/app/app.db' }), APP, 5000).advisory, 'advisory: sqlite on a non-snapshot copy');
  });
  it('Thumbs.db and other names are not databases: a big media dir still goes to overlay', () => {
    assert.equal(classifyMount(mount({ sizeMb: big, sniff: sniff([]) }), APP, 5000).cls, 'overlay');
  });
  it('a dir whose contents were not fully searched never goes to overlay', () => {
    const r = classifyMount(mount({ sizeMb: null, sizeTimedOut: true, sniff: sniff([], { complete: false }) }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.equal(classifyMount(mount({ sizeMb: big, sniff: sniff([], { complete: false }) }), APP, 5000).cls, 'skip');
  });
  it('a du that ran out of time with the contents searched is too big to copy: overlay', () => {
    assert.equal(classifyMount(mount({ sizeMb: null, sizeTimedOut: true }), APP, 5000).cls, 'overlay');
  });
  it('the image regex matches postgres(ql) and mongo by name, not by substring', () => {
    assert.equal(imageDbKind('bitnami/postgresql:16.4.0'), 'postgres');
    assert.equal(imageDbKind('mongo:7'), 'mongo');
    assert.equal(imageDbKind('valkey/valkey:8'), 'redis');
    assert.equal(imageDbKind('ghcr.io/example/mongoose-app:1'), null);
    assert.equal(imageDbKind('redisinsight/redisinsight:2'), null);
  });
});

describe('P2: the Docker socket cannot reach a copy through a symlink or a bind-type volume', () => {
  it('a bind whose real path is under /run is skipped before anything else', () => {
    const r = classifyMount(mount({ hostPath: '/stacks/app/sock-link', realPath: '/run/docker.sock' }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.match(r.note ?? '', /\/run\/docker\.sock/);
  });
  it('a named volume with driver_opts device /run is skipped', () => {
    const r = classifyMount(mount({ type: 'volume', source: 'runvol', hostPath: '/var/lib/docker/volumes/runvol/_data', device: '/run' }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.match(r.note ?? '', /holds \/run\/docker\.sock/);
  });
  it('a source holding a socket or device node, or on proc/sysfs, is skipped', () => {
    assert.equal(classifyMount(mount({ sniff: sniff([], { special: true }) }), APP, 5000).cls, 'skip');
    assert.equal(classifyMount(mount({ sniff: sniff([], { fsType: 'proc' }) }), APP, 5000).cls, 'skip');
    assert.equal(classifyMount(mount({ sniff: sniff([], { fsType: 'sysfs' }) }), APP, 5000).cls, 'skip');
  });
  it('measure refuses a forbidden path without running the helper', async () => {
    let ran = 0;
    const run: DockerRun = async () => {
      ran++;
      return '';
    };
    const m = await measure(run, 'r1', 'img@sha256:x', '/');
    assert.equal(ran, 0);
    assert.equal(m.sizeMb, null);
    assert.equal((await measure(run, 'r1', 'img', '/var/run')).sniff.complete, false);
    assert.equal(ran, 0);
  });
  it('parseMeasure reads sockets, hits, file system and a du timeout', () => {
    const out = ['fstype:ext2/ext3', 'sniffed', 'special', 'hit:/src/a.db', 'du-rc:124'].join('\n');
    const p = parseMeasure(out);
    assert.equal(p.sniff.special, true);
    assert.deepEqual(p.sniff.hits, ['/src/a.db']);
    assert.equal(p.sniff.complete, true);
    assert.equal(p.sizeMb, null);
    assert.equal(p.sizeTimedOut, true);
    const ok = parseMeasure(['fstype:xfs', 'sniffed', '42\t/src', 'du-rc:0'].join('\n'));
    assert.equal(ok.sizeMb, 42);
    assert.equal(ok.sizeTimedOut, false);
    assert.equal(parseMeasure(['fstype:xfs', '7\t/src', 'du-rc:0'].join('\n')).sniff.complete, false);
    assert.equal(parseMeasure('special').sniff.special, true);
  });
});

describe('P2: dump and load are checked, not trusted', () => {
  const pgDump = ['-- PostgreSQL database cluster dump', '\\connect app', 'CREATE TABLE public.a (id int);', 'CREATE UNLOGGED TABLE public.b (id int);', '-- PostgreSQL database cluster dump complete', ''];
  const myDump = ['USE `mysql`;', 'CREATE TABLE `user` (x int);', 'USE `app`;', 'CREATE TABLE `t1` (x int);', '/*!50001 CREATE TABLE `v` */;', 'CREATE TABLE `t2` (x int);', '-- Dump completed on 2026-12-10'];
  it('counts user tables and sees the end marker', async () => {
    assert.deepEqual(await scanDump(pgDump, 'postgres'), { tables: 2, complete: true });
    assert.deepEqual(await scanDump(myDump, 'mysql'), { tables: 2, complete: true });
  });
  it('a truncated dump fails the load check', async () => {
    const cut = await scanDump(pgDump.slice(0, 3), 'postgres');
    assert.equal(cut.complete, false);
    assert.match(checkLoad(cut, 1) ?? '', /incomplete/);
  });
  it('a copy with fewer tables than the dump fails; equal or more passes', () => {
    assert.match(checkLoad({ tables: 5, complete: true }, 3) ?? '', /dump has 5, copy has 3/);
    assert.equal(checkLoad({ tables: 5, complete: true }, 5), null);
    assert.equal(checkLoad({ tables: 5, complete: true }, 7), null);
    assert.match(checkLoad({ tables: 5, complete: true }, null) ?? '', /could not count/);
  });
  it('dump and load commands default the users and keep passwords out of argv', () => {
    const pg = dumpCommand('postgres').join(' ');
    assert.match(pg, /\$\{POSTGRES_USER:-postgres\}/);
    const my = dumpCommand('mysql').join(' ');
    assert.match(my, /command -v mariadb-dump \|\| command -v mysqldump/);
    assert.match(my, /MYSQL_PWD="\$P"/);
    assert.doesNotMatch(my, / -p/);
    assert.match(loadScript('mysql'), /command -v mariadb \|\| command -v mysql/);
    assert.match(loadScript('postgres'), /\$\{POSTGRES_USER:-postgres\}/);
    assert.match(tableCountCommand('mysql').join(' '), /information_schema\.tables/);
    // Extension-owned tables (PostGIS spatial_ref_sys) are never in a pg_dumpall as CREATE TABLE: not counted live.
    assert.match(tableCountCommand('postgres').join(' '), /pg_depend e where e\.classid = 'pg_class'::regclass and e\.objid = c\.oid and e\.deptype = 'e'/);
  });

  it('the postgres table count fails when psql fails (a server still in its init), never prints a made-up 0', async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), 'qreh-psql-'));
    const count = (psql: string) => {
      writeFileSync(path.join(bin, 'psql'), psql, { mode: 0o755 });
      return spawnSync('/bin/sh', tableCountCommand('postgres').slice(1), { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    };
    const down = count('#!/bin/sh\necho "FATAL: the database system is shutting down" >&2\nexit 2\n');
    assert.notEqual(down.status, 0);
    assert.equal(down.stdout.trim(), '');
    // Two databases with 2 and 3 tables.
    const up = count('#!/bin/sh\ncase "$*" in *datname*) printf "a\\nb\\n" ;; *"-d a"*) echo 2 ;; *) echo 3 ;; esac\n');
    assert.equal(up.status, 0);
    assert.equal(up.stdout.trim(), '5');
  });

  it('a non-root mysqldump names the databases it can list (--all-databases dumps nothing as a user on MySQL 8.4); root keeps --all-databases', async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), 'qreh-mysql-'));
    writeFileSync(path.join(bin, 'mysql'), '#!/bin/sh\nprintf "information_schema\\nperformance_schema\\nqtapp\\nother\\n"\n', { mode: 0o755 });
    writeFileSync(path.join(bin, 'mysqldump'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const dump = (env: Record<string, string>) =>
      spawnSync('/bin/sh', dumpCommand('mysql').slice(1), { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8' }).stdout.trim();
    assert.equal(dump({ MYSQL_USER: 'qtapp', MYSQL_PASSWORD: 'x' }), '--databases qtapp other --single-transaction --no-tablespaces -uqtapp');
    assert.equal(dump({ MYSQL_ROOT_PASSWORD: 'x' }), '--all-databases --single-transaction --no-tablespaces -uroot');
  });

  it('empty-data siblings: no driver lets an empty copy of non-empty live data say passed', async () => {
    // redis cache: by default an empty copy passes with the note (a cache); with rehearsalRedisCache 'advisory' it
    // never counts toward an auto-update. Both values exist; the default is the non-blocking one.
    const ok = [{ service: 'cache', settled: true, settleS: 2, restarts: 0, logLines: [] }];
    const cache = classifyMount(mount({ sizeMb: 40 }), { image: 'redis:7-alpine', envKeys: [] }, 5000);
    assert.equal(cache.cls, 'empty');
    assert.equal(cache.advisory, undefined);
    const passed = decide({ baseline: ok, candidate: ok, notRehearsed: [], notes: [`cache: ${cache.note}`], advisory: [] });
    assert.equal(passed.result, 'passed with notes');
    assert.equal(passed.countsForAutoUpdate, true);
    const redis = classifyMount(mount({ sizeMb: 40 }), { image: 'redis:7-alpine', envKeys: [] }, 5000, { redisCache: 'advisory' });
    assert.match(redis.advisory ?? '', /^advisory: redis started empty/);
    const d = decide({ baseline: ok, candidate: ok, notRehearsed: [], notes: [`cache: ${redis.note}`], advisory: [`cache: /data: ${redis.advisory}`] });
    assert.equal(d.result, 'advisory');
    assert.equal(d.countsForAutoUpdate, false);
    // sqlite file empty on the host (data in a WAL inside the container) -> not rehearsed; a non-empty one keeps the advisory.
    const wal = classifyMount(mount({ isFile: true, hostPath: '/stacks/app/app.db', sizeMb: 0 }), APP, 5000);
    assert.equal(wal.cls, 'skip');
    assert.match(wal.note ?? '', /empty on the host.*WAL/);
    assert.equal(classifyMount(mount({ isFile: true, hostPath: '/stacks/app/app.db', sizeMb: 1 }), APP, 5000).cls, 'file');
    // mongo is never copied or started empty: not rehearsed.
    assert.equal(classifyMount(mount({ target: '/data/db', sizeMb: 0 }), { image: 'mongo:7', envKeys: [] }, 5000).cls, 'skip');
    // postgres as a non-superuser: pg_dumpall fails, and a failed dump is rejected (never an empty dump loaded).
    const bin = await mkdtemp(path.join(os.tmpdir(), 'qreh-docker-'));
    writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\necho "-- PostgreSQL database cluster dump"\necho "pg_dumpall: error: permission denied for table pg_authid" >&2\nexit 1\n', { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    try {
      await assert.rejects(dumpToFile('db', dumpCommand('postgres'), path.join(bin, 'dump.sql')), /exited 1: pg_dumpall: error: permission denied/);
    } finally {
      process.env.PATH = oldPath;
    }
    // and a postgres dump that ended cleanly with fewer tables than live is caught by the live count.
    assert.match(checkLoad({ tables: 0, complete: true }, 0, 4) ?? '', /missing tables: live has 4, dump has 0/);
  });

  it('a complete dump with fewer tables than the live database fails the load check', () => {
    assert.match(checkLoad({ tables: 0, complete: true }, 0, 1) ?? '', /missing tables: live has 1, dump has 0/);
    assert.equal(checkLoad({ tables: 1, complete: true }, 1, 1), null);
    assert.equal(checkLoad({ tables: 1, complete: true }, 1, null), null);
  });
});

describe('planMounts: one live dir shared by two services stays one copy', () => {
  it('the second service reuses the first copy at its own target', () => {
    const shared = '/stacks/app/shared';
    const p = planMounts({
      id: 'r1', scratchDir: SCRATCH,
      mounts: [mount({ hostPath: shared, source: shared, sizeMb: 5 }), mount({ svc: 'worker', target: '/srv/shared', hostPath: shared, source: shared, sizeMb: 5 })],
      services: { app: APP, worker: APP }, maxCopyMb: 5000, freeMb: 100_000,
    });
    assert.equal(p.steps.length, 1);
    assert.equal(p.mounts.worker?.['/srv/shared']?.source, p.mounts.app?.['/data']?.source);
    assert.equal(p.mounts.worker?.['/srv/shared']?.target, '/srv/shared');
  });
  it('an overlaid dir gets one overlay per service (volume names are per service), a shared database dir is refused', () => {
    const big = '/stacks/app/media';
    const o = planMounts({
      id: 'r1', scratchDir: SCRATCH,
      mounts: [mount({ hostPath: big, sizeMb: 9000 }), mount({ svc: 'worker', target: '/media', hostPath: big, sizeMb: 9000 })],
      services: { app: APP, worker: APP }, maxCopyMb: 5000, freeMb: 100_000,
    });
    assert.deepEqual(o.notRehearsed, []);
    assert.match(String(o.mounts.worker?.['/media']?.source), /^qreh-r1-worker-/);
    const pg = '/stacks/app/pg';
    for (const order of [['db', 'app'], ['app', 'db']]) {
      const d = planMounts({
        id: 'r1', scratchDir: SCRATCH,
        mounts: order.map((svc) => mount({ svc, target: svc === 'db' ? '/var/lib/postgresql/data' : '/data', hostPath: pg, sizeMb: 1 })),
        services: { app: APP, db: PG }, maxCopyMb: 5000, freeMb: 100_000,
      });
      assert.match(d.notRehearsed.join(), /database dir shared/, order.join());
    }
  });
  it('a backslash in a source path is refused', () => {
    const p = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts: [mount({ hostPath: '/srv/a\\b', sizeMb: 9000 })], services: { app: APP }, maxCopyMb: 5000, freeMb: 100_000 });
    assert.match(p.notRehearsed[0] ?? '', /backslash/);
  });
  it('the sqlite advisory reaches the plan', () => {
    const p = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts: [mount({ sniff: sniff(['/src/x.sqlite']) })], services: { app: APP }, maxCopyMb: 5000, freeMb: 100_000 });
    assert.deepEqual(p.advisory, ['app: /data: advisory: sqlite on a non-snapshot copy']);
  });
  it('a named volume shared with another stack goes to skip, whatever its size', () => {
    const r = classifyMount(mount({ type: 'volume', source: 'media', sharedWith: ['jellyfin'], sizeMb: 1 }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.match(r.note ?? '', /jellyfin/);
  });
  it('a size that could not be measured goes to skip', () => {
    assert.equal(classifyMount(mount({ sizeMb: null }), APP, 5000).cls, 'skip');
  });
});

describe('dbEngine', () => {
  it('matches database images by name, not by substring', () => {
    assert.equal(dbEngine('postgres:15-alpine', '/x'), 'postgres');
    assert.equal(dbEngine('tensorchord/pgvecto-rs:pg14-v0.2.0', '/x'), 'postgres');
    assert.equal(dbEngine('ghcr.io/immich-app/postgres:14-vectorchord0.4.3', '/x'), 'postgres');
    assert.equal(dbEngine('lscr.io/linuxserver/mariadb:latest', '/x'), 'mysql');
    assert.equal(dbEngine('mysql@sha256:' + 'a'.repeat(64), '/x'), 'mysql');
    assert.equal(dbEngine('postgrest/postgrest:v12', '/x'), null);
    assert.equal(dbEngine('ghcr.io/example/app:2', '/var/lib/mysql'), 'mysql');
  });
});

describe('planMounts', () => {
  const services = { app: APP, db: PG };
  const mounts = [
    mount({ isFile: true, target: '/config/app.yml', hostPath: '/stacks/app/app.yml', source: '/stacks/app/app.yml' }),
    mount({ target: '/data', sizeMb: 100 }),
    mount({ target: '/media', hostPath: '/mnt/media', source: '/mnt/media', sizeMb: 900_000 }),
    mount({ svc: 'db', target: '/var/lib/postgresql/data', type: 'volume', source: 'app_db', hostPath: '/var/lib/docker/volumes/app_db/_data', sizeMb: 300 }),
  ];
  const plan = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts, services, maxCopyMb: 5000, freeMb: 100_000 });

  it('gives every class its replacement inside scratch or as a qreh volume', () => {
    assert.deepEqual(plan.notRehearsed, []);
    assert.deepEqual(plan.classes.map((c) => c.cls), ['file', 'copy', 'overlay', 'db-dump']);
    assert.equal(plan.mounts.app?.['/config/app.yml']?.source, `${SCRATCH}/mounts/app-0/app.yml`);
    assert.equal(plan.mounts.app?.['/data']?.source, `${SCRATCH}/mounts/app-1`);
    assert.deepEqual(plan.mounts.app?.['/media'], { type: 'volume', source: 'qreh-r1-app-ovl2', target: '/media' });
    assert.equal(plan.mounts.db?.['/var/lib/postgresql/data']?.source, `${SCRATCH}/mounts/db-0`);
  });
  it('puts the overlay last, after the copies and the dump, with upper and work in scratch', () => {
    assert.deepEqual(plan.steps.map((s) => s.kind), ['copy', 'copy', 'dump', 'overlay']);
    const ovl = plan.steps[3];
    assert.equal(ovl?.kind, 'overlay');
    if (ovl?.kind === 'overlay') {
      assert.equal(ovl.lower, '/mnt/media');
      assert.equal(ovl.upper, `${SCRATCH}/mounts/app-2/up`);
      assert.equal(ovl.work, `${SCRATCH}/mounts/app-2/work`);
    }
  });
  it('mounts the dump and the load script read-only into the database copy', () => {
    assert.deepEqual(plan.extraMounts.db?.map((m) => [m.target, m.read_only]), [
      ['/quietus-dump', true],
      ['/docker-entrypoint-initdb.d/zz-quietus-load.sh', true],
    ]);
  });
  it('feeds copy-def: no live source is mounted, the overlay volume is declared external', () => {
    const config: ComposeConfig = {
      services: {
        app: { image: 'ghcr.io/example/app:2', volumes: mounts.filter((m) => m.svc === 'app').map((m) => ({ type: m.type, source: m.source, target: m.target })) },
        db: { image: 'postgres:16-alpine', volumes: [{ type: 'volume', source: 'app_db', target: '/var/lib/postgresql/data' }] },
      },
    };
    const digest = `ghcr.io/x@sha256:${'c'.repeat(64)}`;
    const def = buildCopyDefinition({ id: 'r1', config, images: { app: digest, db: digest }, scratchDir: SCRATCH, mounts: plan.mounts, extraMounts: plan.extraMounts });
    assert.deepEqual(def.notRehearsed, []);
    const all = Object.values(def.compose.services).flatMap((s) => s.volumes ?? []);
    for (const m of all) {
      if (m.type === 'bind') assert.ok(m.source?.startsWith(`${SCRATCH}/`), `bind ${m.source} is outside scratch`);
      else assert.match(m.source ?? '', /^qreh-r1-/);
    }
    assert.deepEqual(def.compose.volumes, { 'qreh-r1-app-ovl2': { name: 'qreh-r1-app-ovl2', external: true } });
  });
  it('a skip forces not rehearsed, and so does too little free space', () => {
    const shared = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts: [mount({ type: 'volume', source: 'media', sharedWith: ['jellyfin'] })], services, maxCopyMb: 5000, freeMb: 100_000 });
    assert.deepEqual(shared.notRehearsed, ['not rehearsed: app: /data (shared with jellyfin)']);
    assert.equal(shared.steps.length, 0);
    const full = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts: [mount({ sizeMb: 1000 })], services, maxCopyMb: 5000, freeMb: 1000 });
    assert.match(full.notRehearsed[0] ?? '', /copies need about 1000 MB, 1000 MB free/);
  });
  it('refuses a source path that cannot go into mount options', () => {
    const p = planMounts({ id: 'r1', scratchDir: SCRATCH, mounts: [mount({ hostPath: '/srv/a,upperdir=/etc', sizeMb: 1 })], services, maxCopyMb: 5000, freeMb: 100_000 });
    assert.match(p.notRehearsed[0] ?? '', /comma, colon or backslash/);
  });
});

describe('copy-def extraMounts', () => {
  const config: ComposeConfig = { services: { db: { image: 'postgres:16' } } };
  const images = { db: `postgres@sha256:${'d'.repeat(64)}` };
  it('refuses an extra bind outside scratch and an extra mount on a taken target', () => {
    assert.throws(() => buildCopyDefinition({ id: 'r1', config, images, scratchDir: SCRATCH, mounts: {}, extraMounts: { db: [{ type: 'bind', source: '/etc', target: '/x' }] } }), /outside the scratch dir/);
    const twice = [{ type: 'bind', source: `${SCRATCH}/a`, target: '/x' }, { type: 'bind', source: `${SCRATCH}/b`, target: '/x' }];
    assert.throws(() => buildCopyDefinition({ id: 'r1', config, images, scratchDir: SCRATCH, mounts: {}, extraMounts: { db: twice } }), /clashes/);
  });
});

describe('helper commands', () => {
  it('runs the helper sealed, labelled, as root, with sources read-only', () => {
    const args = helperArgs('r1', 'quietus@sha256:x', [{ source: '/live', target: '/src', readonly: true }, { source: '/scratch', target: '/dst' }], ['cp', '-a', '/src/.', '/dst/']);
    assert.deepEqual(args.slice(0, 6), ['run', '--rm', '--network', 'none', '--label', 'quietus.rehearsal=r1']);
    // The start-up sweep goes by name: a helper that outlives a killed Quietus is found by it.
    assert.match(args[args.indexOf('--name') + 1] ?? '', /^qreh-r1-h-[0-9a-f]{12}$/);
    assert.ok(args.includes('type=bind,source=/live,target=/src,readonly'));
    assert.ok(args.includes('type=bind,source=/scratch,target=/dst'));
    assert.deepEqual(args.slice(-6), ['--entrypoint', 'cp', 'quietus@sha256:x', '-a', '/src/.', '/dst/']);
    assert.throws(() => helperArgs('r1', 'i', [{ source: '/a,readonly=false', target: '/s' }], ['true']), /not usable/);
  });
  it('creates the overlay as a labelled local volume', () => {
    const args = overlayVolumeArgs('r1', { kind: 'overlay', svc: 'app', target: '/m', volume: 'qreh-r1-app-ovl0', lower: '/live', upper: '/s/up', work: '/s/work' });
    assert.deepEqual(args, ['volume', 'create', '--driver', 'local', '--opt', 'type=overlay', '--opt', 'device=overlay', '--opt', 'o=lowerdir=/live,upperdir=/s/up,workdir=/s/work', '--label', 'quietus.rehearsal=r1', 'qreh-r1-app-ovl0']);
  });
  it('parses du output', () => {
    assert.equal(parseDuMb('file\n12\t/src\n'), 12);
    assert.equal(parseDuMb('du: cannot read'), null);
  });
});

describe('runSteps', () => {
  it('copies, dumps, then creates the overlay, writing the load script', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-mounts-'));
    const mounts = [
      mount({ sizeMb: 1 }),
      mount({ target: '/media', hostPath: '/mnt/media', sizeMb: 9000 }),
      mount({ svc: 'db', target: '/var/lib/postgresql/data', hostPath: '/stacks/app/pg', sizeMb: 1 }),
    ];
    const plan = planMounts({ id: 'r1', scratchDir: dir, mounts, services: { app: APP, db: PG }, maxCopyMb: 5000, freeMb: 100_000 });
    const calls: string[] = [];
    await runSteps(plan, {
      run: async (args) => {
        calls.push(args[0] === 'volume' ? 'volume' : (args[args.indexOf('--entrypoint') + 1] ?? ''));
        return '';
      },
      id: 'r1',
      image: 'quietus@sha256:x',
      liveContainer: (svc) => `live-${svc}`,
      dump: async (container, cmd) => {
        calls.push(`dump ${container} ${cmd.join(' ')}`);
      },
    });
    assert.deepEqual(calls, ['sh', 'dump live-db sh -c exec pg_dumpall -U "${POSTGRES_USER:-postgres}"', 'volume']);
    const script = await readFile(path.join(dir, 'dumps', 'db', 'load.sh'), 'utf8');
    assert.match(script, /psql -v ON_ERROR_STOP=0 --username "\$\{POSTGRES_USER:-postgres\}"/);
    assert.equal((await stat(path.join(dir, 'dumps'))).mode & 0o777, 0o700);
    assert.ok((await stat(path.join(dir, 'mounts', 'app-1', 'up'))).isDirectory());
  });
  it("a directory copy leaves out a Quietus data folder's instance-id, and keeps any other instance-id file", async () => {
    const copy = async (id: string) => {
      const src = await mkdtemp(path.join(os.tmpdir(), 'qreh-src-'));
      const dst = await mkdtemp(path.join(os.tmpdir(), 'qreh-dst-'));
      writeFileSync(path.join(src, 'instance-id'), id);
      writeFileSync(path.join(src, 'quietus.db'), 'data');
      const r = spawnSync('/bin/sh', ['-c', DIR_COPY.replaceAll('/src/', `${src}/`).replaceAll('/dst/', `${dst}/`)], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return { dst, files: readdirSync(dst).sort() };
    };
    assert.deepEqual((await copy('0f8e2c4a-5b6d-4e7f-8a9b-0c1d2e3f4a5b\n')).files, ['quietus.db']);
    const other = await copy('host-7\n');
    assert.deepEqual(other.files, ['instance-id', 'quietus.db']);
  });
  /** DIR_COPY over two folders of this test; `files` are written in the source first. */
  const dirCopy = async (files: string[], before?: (src: string) => void) => {
    const src = await mkdtemp(path.join(os.tmpdir(), 'qreh-src-'));
    const dst = await mkdtemp(path.join(os.tmpdir(), 'qreh-dst-'));
    for (const f of files) {
      mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
      writeFileSync(path.join(src, f), f);
    }
    before?.(src);
    const r = spawnSync('/bin/sh', ['-c', DIR_COPY.replaceAll('/src/', `${src}/`).replaceAll('/dst/', `${dst}/`)], { encoding: 'utf8' });
    const left = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();
    return { src, dst, status: r.status, said: r.stderr, files: () => left(dst), source: () => left(src) };
  };
  const KEYS = ['link/helper.json', 'link/helper.json.new', 'link/identity/cert.pem', 'link/identity/key.pem'];
  it("a directory copy leaves out a Quietus's keys to other machines, wherever its data folder is, and nothing else", async () => {
    const c = await dirCopy(['quietus.db', ...KEYS, 'deep er/data/quietus.db', ...KEYS.map((k) => `deep er/data/${k}`), 'app/link/helper.json', 'mine/quietus.db', 'mine/link/helper.json', 'mine/link/notes/a.txt', 'mine/link/identity/mine.txt']);
    assert.equal(c.status, 0, c.said);
    assert.deepEqual(c.files(), ['app', 'app/link', 'app/link/helper.json', 'deep er', 'deep er/data', 'deep er/data/quietus.db', 'mine', 'mine/link', 'mine/link/identity', 'mine/link/identity/mine.txt', 'mine/link/notes', 'mine/link/notes/a.txt', 'mine/quietus.db', 'quietus.db']);
    assert.equal(c.source().filter((f) => /key\.pem|helper\.json$/.test(f)).length, 6, 'the live folder keeps all of it');
  });
  it('a directory copy follows no link out of it, and fails when a key can still be reached through one', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'qreh-out-'));
    mkdirSync(path.join(outside, 'identity'));
    writeFileSync(path.join(outside, 'note.txt'), 'note');
    for (const at of ['link', 'link/identity']) {
      const c = () =>
        dirCopy(['quietus.db'], (src) => {
          mkdirSync(path.dirname(path.join(src, at)), { recursive: true });
          symlinkSync(at === 'link' ? outside : path.join(outside, 'identity'), path.join(src, at));
        });
      assert.equal((await c()).status, 0, at);
      writeFileSync(path.join(outside, 'identity/key.pem'), 'key');
      const bad = await c();
      assert.equal(bad.status, 1, at);
      assert.match(bad.said, /a key of this Quietus is still in the copy/);
      assert.deepEqual(readdirSync(outside).sort(), ['identity', 'note.txt']);
      assert.deepEqual(readdirSync(path.join(outside, 'identity')), ['key.pem']);
      unlinkSync(path.join(outside, 'identity/key.pem'));
    }
  });
  it("a helper's own stack is not rehearsed, and the report says why; a main Quietus is, without the Docker socket or a port", () => {
    const def = (environment: unknown, ports: unknown = undefined) =>
      buildCopyDefinition({
        id: 'r1',
        config: { name: 'q', services: { quietus: { image: 'q', environment, ports, volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] } } } as ComposeConfig,
        images: { quietus: `q@sha256:${'a'.repeat(64)}` },
        scratchDir: '/scratch/r1',
        mounts: {},
      });
    for (const env of [{ QUIETUS_JOIN: 'the key', TZ: 'UTC' }, { QUIETUS_JOIN: null }, ['TZ=UTC', 'QUIETUS_JOIN=the key']]) assert.match(def(env).notRehearsed.join(), /^quietus: is a helper of another Quietus/);
    const main = def({ TZ: 'UTC' }, [{ target: 8088, published: '8088' }]);
    assert.deepEqual(main.notRehearsed, []);
    assert.equal(main.compose.services.quietus?.volumes, undefined);
    assert.equal(main.compose.services.quietus?.ports, undefined);
  });
  it('removeScratch refuses anything not strictly inside the rehearsal dir', async () => {
    const run = async (): Promise<string> => '';
    await assert.rejects(removeScratch(run, 'r1', 'i', '/srv/rehearsal', '/srv/rehearsal'), /not inside/);
    await assert.rejects(removeScratch(run, 'r1', 'i', '/srv/rehearsal', '/srv/other/r1'), /not inside/);
    await assert.rejects(removeScratch(run, 'r1', 'i', 'rel', 'rel/r1'), /not inside/);
  });
  it('removeScratch itself refuses a child whose name is not a rehearsal id, and runs no helper (review 3 P3)', async () => {
    const calls: string[][] = [];
    const run = async (a: string[]): Promise<string> => {
      calls.push(a);
      return '';
    };
    for (const name of ['.quietus-owner', 'photos', 'ABCDEF012345', '0123456789ab0']) {
      await assert.rejects(removeScratch(run, 'r1', 'i', '/srv/rehearsal/qreh', `/srv/rehearsal/qreh/${name}`), /is not a rehearsal folder/);
    }
    assert.deepEqual(calls, []);
  });
});
