/**
 * The second c01-mounts review's six P2s, rules A and B and the P3 note. Every test here fails by assertion
 * on 64be357 (namespace imports, so a missing export is an assertion failure, not a load error).
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import * as H from '../src/server/rehearsal/helper.js';
import * as M from '../src/server/rehearsal/mounts.js';

const run = promisify(execFile);
const APP: M.ServiceFacts = { image: 'ghcr.io/example/app:2', envKeys: ['TZ'] };
const PG: M.ServiceFacts = { image: 'postgres:16-alpine', envKeys: ['POSTGRES_USER'] };

function mount(over: Partial<M.LiveMount>): M.LiveMount {
  return {
    svc: 'app', target: '/data', type: 'bind', source: '/stacks/app/data', hostPath: '/stacks/app/data', isFile: false, sizeMb: 10, sharedWith: [],
    sniff: { hits: [], special: false, fsType: 'ext2/ext3', complete: true },
    ...over,
  };
}
const sniff = (hits: string[], complete = true): M.MountSniff => ({ hits, special: false, fsType: 'ext2/ext3', complete });

/** Runs the helper's command on this machine, with the container's /src, /dst mapped to local dirs. */
function localDocker(map: Record<string, string>): H.DockerRun {
  const swap = (s: string, from: (k: string) => string, to: (k: string) => string): string =>
    Object.keys(map).reduce((acc, k) => acc.split(from(k)).join(to(k)), s);
  return async (args) => {
    const i = args.indexOf('--entrypoint');
    const [entry, , ...rest] = args.slice(i + 1);
    const cmd = [entry ?? '', ...rest].map((a) => swap(a, (k) => k, (k) => map[k] ?? k));
    const { stdout } = await run(cmd[0] ?? '', cmd.slice(1), { maxBuffer: 16 * 1024 * 1024 });
    return swap(stdout, (k) => map[k] ?? k, (k) => k);
  };
}

describe('review P2-1: a server marker is never pushed off the sniff list by sqlite hits', () => {
  it('PG_VERSION at the root survives 2010 sqlite files in 10 dirs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-p21-'));
    // Created first: tmpfs lists a dir newest first, so the old single capped find printed it last.
    await writeFile(path.join(dir, 'PG_VERSION'), '16\n');
    for (let d = 0; d < 10; d++) {
      await mkdir(path.join(dir, `d${d}`));
      for (let f = 0; f < 201; f++) await writeFile(path.join(dir, `d${d}`, `f${f}.db`), '');
    }
    const m = await H.measure(localDocker({ '/src': dir }), 'r1', 'img', dir);
    assert.equal(m.sniff.complete, true);
    assert.ok(m.sniff.hits.includes('/src/PG_VERSION'), `PG_VERSION missing from ${m.sniff.hits.length} hits`);
    assert.equal(M.classifyMount(mount({ ...m, sizeMb: 1 }), APP, 5000).cls, 'db-dump');
  });
});

describe('review P2-2: other database files and images', () => {
  it('LMDB, LevelDB/RocksDB, bbolt and Prometheus TSDB files at the root are not rehearsed', () => {
    for (const f of ['data.mdb', 'MANIFEST-000004', '000005.ldb', '000123.sst', 'meta.bolt', 'raft.boltdb', 'chunks_head']) {
      const r = M.classifyMount(mount({ sniff: sniff([`/src/${f}`]) }), APP, 5000);
      assert.equal(r.cls, 'skip', f);
      assert.match(r.note ?? '', /cannot dump/, f);
    }
  });
  it('meilisearch, qdrant, prometheus, etcd and victoria-metrics are database images; an exporter is not', () => {
    for (const img of ['getmeili/meilisearch:v1.10', 'qdrant/qdrant:v1.12', 'prom/prometheus:v3', 'quay.io/coreos/etcd:v3.5', 'victoriametrics/victoria-metrics:v1']) {
      assert.equal(M.imageDbKind(img), 'other-db', img);
    }
    assert.equal(M.imageDbKind('prometheuscommunity/postgres-exporter:v0.15'), null);
  });
});

describe('review P2-3: a parent bind holding another service\'s database dir', () => {
  it('./:/app beside ./db:/var/lib/postgresql/data is not dumped for the app', () => {
    const r = M.classifyMount(mount({ target: '/app', sniff: sniff(['/src/db/PG_VERSION', '/src/app.py']) }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.match(r.note ?? '', /holds another service's database dir/);
  });
});

describe('review P2-4: the image rule applies only to the image\'s data dir', () => {
  it('init and config dirs on a database image are judged by content', () => {
    assert.equal(M.classifyMount(mount({ target: '/docker-entrypoint-initdb.d', sizeMb: 1 }), PG, 5000).cls, 'copy');
    assert.equal(M.classifyMount(mount({ target: '/etc/mysql/conf.d', sizeMb: 1 }), { image: 'mariadb:11', envKeys: [] }, 5000).cls, 'copy');
    assert.equal(M.classifyMount(mount({ target: '/var/lib/postgresql/data', sizeMb: 1 }), PG, 5000).cls, 'db-dump');
  });
});

describe('review P2-5: a copy needs a complete content search too', () => {
  it('a small dir whose search did not finish is skipped, not copied', () => {
    const r = M.classifyMount(mount({ sizeMb: 1, sniff: sniff([], false) }), APP, 5000);
    assert.equal(r.cls, 'skip');
    assert.match(r.note ?? '', /could not be checked/);
  });
});

describe('review P2-6: mysqldump as a non-root user', () => {
  it('passes --no-tablespaces and reads the *_PASSWORD_FILE variants', () => {
    const my = M.dumpCommand('mysql').join(' ');
    assert.match(my, /--no-tablespaces/);
    assert.match(my, /MYSQL_PASSWORD_FILE/);
    assert.match(my, /MARIADB_ROOT_PASSWORD_FILE/);
    assert.doesNotMatch(my, / -p/);
  });
});

describe('rule B: a redis cache starts empty', () => {
  const plan = (redisPrimary?: boolean, redisCache?: 'note' | 'advisory'): M.MountPlan =>
    M.planMounts({
      id: 'r1', scratchDir: '/srv/rehearsal/r1',
      mounts: [mount({ svc: 'cache', target: '/data', sizeMb: 900 })],
      services: { cache: { image: 'docker.io/valkey/valkey:8', envKeys: [] } },
      maxCopyMb: 5000, freeMb: 100_000, redisPrimary, redisCache,
    } as M.PlanInput);
  it('by default gets an empty scratch dir and the note; the stack still counts', () => {
    const p = plan();
    assert.deepEqual(p.notRehearsed, []);
    assert.deepEqual(p.advisory, []);
    assert.deepEqual(p.notes, ['cache: redis started empty (cache)']);
    assert.deepEqual(p.steps.map((s) => s.kind), ['empty']);
    assert.equal(p.mounts.cache?.['/data']?.source, '/srv/rehearsal/r1/mounts/cache-0');
  });
  it('with rehearsalRedisCache "advisory" the same cache is advisory: it never counts toward an auto-update', () => {
    const p = plan(false, 'advisory');
    assert.deepEqual(p.advisory, ['cache: /data: advisory: redis started empty; the copy never saw live redis data']);
    assert.deepEqual(p.notes, ['cache: redis started empty (cache)']);
    assert.deepEqual(plan(false, 'note').advisory, []);
  });
  it('with the "redis holds primary data" setting it is not rehearsed, with its reason', () => {
    assert.match(plan(true).notRehearsed.join(), /not rehearsed: cache: \/data \(redis holds primary data/);
  });
});

describe('rule A: sqlite hashed before and after the copy', () => {
  const sqlitePlan = (): M.MountPlan =>
    M.planMounts({ id: 'r1', scratchDir: '/srv/rehearsal/r1', mounts: [mount({ sniff: sniff(['/src/app.db']) })], services: { app: APP }, maxCopyMb: 5000, freeMb: 100_000 });
  it('unchanged files clear the advisory and say so; a changed file is retried once, then stays advisory', async () => {
    for (const [answers, advisory, calls] of [[['same'], 0, 1], [['changed', 'same'], 0, 2], [['changed', 'changed'], 1, 2]] as const) {
      const p = sqlitePlan();
      const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-ra-'));
      const step = p.steps[0];
      if (step?.kind === 'copy') step.to = dir;
      let n = 0;
      await H.runSteps(p, { run: async () => answers[n++] ?? '', id: 'r1', image: 'img', liveContainer: () => 'x', sqliteHashCheck: true } as H.RunStepsDeps);
      assert.equal(n, calls, answers.join());
      assert.equal(p.advisory.length, advisory, answers.join());
      if (!advisory) assert.ok(p.notes.includes('app: /data: sqlite copied consistently'), answers.join());
    }
  });
  it('the hash script copies and sees a changed file', async () => {
    assert.equal(typeof H.hashedCopyScript, 'function');
    const src = await mkdtemp(path.join(os.tmpdir(), 'qreh-ra-src-'));
    const dst = await mkdtemp(path.join(os.tmpdir(), 'qreh-ra-dst-'));
    await writeFile(path.join(src, 'app.db'), 'one');
    await writeFile(path.join(src, 'app.db-wal'), 'w');
    const docker = localDocker({ '/src': src, '/dst': dst });
    const args = ['--entrypoint', 'sh', 'img', '-c', H.hashedCopyScript("cp -a '/src/.' '/dst/'")];
    assert.equal((await docker(args)).trim(), 'same');
    assert.equal(await readFile(path.join(dst, 'app.db-wal'), 'utf8'), 'w');
    const racing = H.hashedCopyScript(`cp -a '/src/.' '/dst/' && echo two > /src/app.db-wal`);
    assert.equal((await docker(['--entrypoint', 'sh', 'img', '-c', racing])).trim(), 'changed');
  });
});

describe('review P3: two services on one overlaid dir', () => {
  it('the report notes that each has its own upper', () => {
    const big = '/stacks/app/media';
    const p = M.planMounts({
      id: 'r1', scratchDir: '/srv/rehearsal/r1',
      mounts: [mount({ hostPath: big, sizeMb: 9000 }), mount({ svc: 'worker', target: '/media', hostPath: big, sizeMb: 9000 })],
      services: { app: APP, worker: APP }, maxCopyMb: 5000, freeMb: 100_000,
    });
    assert.match(p.notes.join('\n'), /worker: \/media: own overlay .* writes are not shared/);
  });
});
