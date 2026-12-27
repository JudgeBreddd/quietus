import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { BackupManager } from '../src/server/backups.js';
import type { ComposeTarget } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { type DockerApi, DockerClient } from '../src/server/docker.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { EventHub } from '../src/server/sse.js';
import type { ContainerRecord, OperatorApiScope } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R07 round 2. Written to load on the code before the fix: new methods and options are reached through Reflect, and
// overrides are plain objects, so that code fails each test by assertion, not by a missing symbol.

const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ v, err: null as string | null }),
    (err: unknown) => ({ v: null, err: err instanceof Error ? err.message : String(err) }),
  );

const list = async (archive: string) => (await execFileAsync('tar', ['--zstd', '-tf', archive])).stdout.split('\n').filter(Boolean);

/** Stack `app`: web (bind /data) and cache (bind /cache), each holding one file, plus `extra` containers. */
function setup(t: TestContext, over: Partial<DockerApi> = {}, extra: ContainerRecord[] = [], withDefault = true) {
  const dir = tmpDir(t, 'quietus-r07r2-');
  const data = path.join(dir, 'data');
  const cache = path.join(dir, 'cache');
  write(path.join(data, 'app.txt'), 'data v1');
  write(path.join(cache, 'c.txt'), 'cache v1');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    ...(withDefault
      ? [
          makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', mounts: [{ type: 'bind', source: data, destination: '/data' }] }),
          makeContainer({ name: 'app-cache', stackName: 'app', serviceName: 'cache', mounts: [{ type: 'bind', source: cache, destination: '/cache' }] }),
        ]
      : []),
    ...extra,
  ]);
  const ops: string[] = [];
  const overrides = {
    listContainers: async () => db.listStacks().flatMap((s) => s.containers),
    containerLifecycle: async (name: string, op: 'start' | 'stop' | 'restart') => {
      ops.push(`${op} ${name}`);
      return op;
    },
    ...over,
  };
  const docker = new FakeDocker(overrides);
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  mgr.freeBytes = () => 1000 * GB;
  return { dir, db, docker, mgr, ops, data, cache, stack: () => db.getStack('app')! };
}

const details = (db: QuietusDB) => db.listWorkLogs().map((w) => `${w.summary}\n${w.details ?? ''}`).join('\n---\n');

/**
 * A fake `docker` first on PATH. `cp` writes what the container shows at its folder (FAKE_VIEW_DIR/html, the volume with
 * the bind nested below it); `run` runs the reader's script against the volume's own content (FAKE_VOL_DIR), as a
 * helper that mounts that volume alone would see it. Everything else only logs.
 */
function fakeDockerBin(t: TestContext, dir: string) {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'docker.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "docker $*" >> "${log}"`,
      'case "$1" in',
      '  cp) exec tar -cf - -C "$FAKE_VIEW_DIR" html ;;',
      '  run)',
      '    while [ "$1" != "-c" ]; do shift; done',
      '    exec sh -c "$2" sh "$FAKE_VOL_DIR" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const keys = ['PATH', 'FAKE_VOL_DIR', 'FAKE_VIEW_DIR'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

describe('R07 round 2 P1: what is measured is what is copied; a nested mount is in neither', () => {
  it('volume at /html with a bind at /html/data tagged skip: the html archive holds no file of the nested bind', async (t) => {
    const dir = tmpDir(t, 'quietus-r07r2-');
    const bins = fakeDockerBin(t, dir);
    // The volume's own content: index.html and the empty mount point `data`.
    const vol = path.join(dir, 'vol');
    write(path.join(vol, 'index.html'), 'outer');
    fs.mkdirSync(path.join(vol, 'data'));
    // What the container shows at /html: the same, with the nested bind's files under data/.
    const view = path.join(dir, 'view');
    write(path.join(view, 'html', 'index.html'), 'outer');
    write(path.join(view, 'html', 'data', 'NESTED-MARKER.txt'), 'belongs to the nested bind');
    process.env.FAKE_VOL_DIR = vol;
    process.env.FAKE_VIEW_DIR = view;
    const inner = path.join(dir, 'inner');
    write(path.join(inner, 'NESTED-MARKER.txt'), 'belongs to the nested bind');

    const real = Object.assign(new DockerClient('/nonexistent.sock', () => []), { selfImage: async () => 'quietus:test' });
    const html = { type: 'volume' as const, source: '/var/lib/docker/volumes/html/_data', destination: '/html', name: 'html' };
    const h = setup(
      t,
      {
        selfImage: async () => 'quietus:test',
        measureMount: async () => ({ kind: 'dir' as const, bytes: 12 * 1024, empty: false }),
        archiveMount: (...a: Parameters<DockerApi['archiveMount']>) => Reflect.apply(real.archiveMount, real, a) as Promise<void>,
      },
      [makeContainer({ name: 'app', stackName: 'app', serviceName: 'app', mounts: [html, { type: 'bind', source: inner, destination: '/html/data' }] })],
      false,
    );
    h.db.updateStack('app', { tags: ['backup:skip=/html/data'] });

    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.mounts?.map((m) => m.destination), ['/html']);
    const entries = await list(path.join(path.dirname(rec.location), rec.mounts![0]!.file));
    assert.ok(entries.some((e) => /index\.html$/.test(e)), entries.join(' '));
    assert.equal(entries.some((e) => /NESTED-MARKER/.test(e)), false, `the nested bind was copied with /html: ${entries.join(' ')}`);
    const reads = bins.calls().filter((c) => c.startsWith('docker '));
    assert.equal(reads.some((c) => c.startsWith('docker cp')), false, reads.join(' | '));
    assert.ok(reads.some((c) => c.includes(' --mount type=volume,source=html,target=/m,readonly ')), reads.join(' | '));

    // The restore never empties /html while a mount sits inside it; the nested bind's files stay.
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /\/html\/data inside it is another mount/);
    assert.deepEqual(h.ops, []);
    assert.deepEqual(fs.readdirSync(inner), ['NESTED-MARKER.txt']);
  });
});

describe('R07 round 2 P2-1: a mount that cannot be measured', () => {
  for (const kind of ['timeout', 'error'] as const) {
    const measure = {
      measureMount: async (m: { source: string }) => {
        if (!m.source.endsWith('cache')) return { kind: 'dir' as const, bytes: 1024, empty: false };
        if (kind === 'timeout') return null;
        throw new Error('du: cannot read');
      },
    };
    it(`(${kind}) with no limit is copied without a size, and the work log says so`, async (t) => {
      const h = setup(t, measure);
      h.db.updateSettings({ backupMountMaxGb: 0 });
      const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
      assert.equal(out.err, null);
      assert.deepEqual(out.v?.mounts?.map((m) => m.destination), ['/cache', '/data']);
      assert.match(details(h.db), /cache \/cache .*its size could not be measured.*copied without a size, and the free-space check did not count it/);
    });

    it(`(${kind}) with a limit is refused, naming the measure failure and not a size`, async (t) => {
      const h = setup(t, measure);
      const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
      assert.match(out.err ?? '', kind === 'timeout' ? /cache \/cache .*its size could not be measured within 5 min, and with a limit set/ : /cache \/cache .*its size could not be measured \(du: cannot read\), and with a limit set/);
      assert.doesNotMatch(out.err ?? '', /over the limit/);
      assert.equal(h.docker.called().includes('archiveMount'), false);
    });
  }
});

describe('R07 round 2 P2-2: a restore on a held stack', () => {
  it('is refused before it touches anything: restart policies and the hold stay as they were', async (t) => {
    const set: string[] = [];
    const h = setup(t, {
      restartPolicy: async () => 'no',
      setRestartPolicy: async (name: string, p: string) => void set.push(`${name} ${p}`),
    });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    const hold = { reason: 'update failed', since: '2026-01-02T00:00:00.000Z', restartPolicies: { 'app-web': 'always' } };
    h.db.setStackHold('app', hold);
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /Clear the hold first, then restore/);
    assert.deepEqual(set, []);
    assert.deepEqual(h.ops, []);
    assert.deepEqual(h.db.getStack('app')?.hold, hold);
  });
});

/** The operator API over stack `demo`, with one key of `scope`. */
function operator(t: TestContext, scope: OperatorApiScope) {
  const dir = tmpDir(t, 'quietus-r07r2-');
  const stacksDir = path.join(dir, 'stacks');
  createStackOnDisk(stacksDir, 'demo', 'services:\n  demo:\n    image: nginx:alpine\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'demo', composeFile: path.join(stacksDir, 'demo', 'docker-compose.yml') })]);
  const app = createOperatorApiRouter({ db, docker: new FakeDocker(), events: new EventHub(), stacksDir, locks: new OperationLockManager() });
  const { rawKey } = db.createOperatorApiKey({ name: scope, scope, allowEnvAccess: false });
  db.updateSettings({ operatorApiEnabled: true });
  const patch = (body: unknown) =>
    app.request('/stacks/demo', { method: 'PATCH', headers: { Authorization: `Bearer ${rawKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { db, patch };
}

describe('R07 round 2 P2-3: changing backup:skip= tags through the operator API needs full-access', () => {
  it('a tags-and-tiers key may change other tags, but not add or remove a backup:skip= tag', async (t) => {
    const o = operator(t, 'tags-and-tiers');
    assert.equal((await o.patch({ tags: ['web'] })).status, 200);
    assert.equal((await o.patch({ tags: ['web', 'backup:skip=/data'] })).status, 403);
    assert.deepEqual(o.db.getStack('demo')?.tags, ['web']);
    o.db.updateStack('demo', { tags: ['web', 'backup:skip=/data'] });
    assert.equal((await o.patch({ tags: ['backup:skip=/data', 'other'] })).status, 200, 'the same skip set, in another order, is no change');
    assert.equal((await o.patch({ tags: ['other'] })).status, 403);
    assert.deepEqual(o.db.getStack('demo')?.tags, ['backup:skip=/data', 'other']);
  });

  it('a full-access key may', async (t) => {
    const o = operator(t, 'full-access');
    assert.equal((await o.patch({ tags: ['backup:skip=/data'] })).status, 200);
    assert.deepEqual(o.db.getStack('demo')?.tags, ['backup:skip=/data']);
  });
});

describe('R07 round 2 P2-4: Quietus on the host, and the upgrade note', () => {
  it('(a) not in a container: measures and archives the host path directly, one file system', async (t) => {
    const dir = tmpDir(t, 'quietus-r07r2-');
    const src = path.join(dir, 'src');
    write(path.join(src, 'a.txt'), 'x'.repeat(5000));
    write(path.join(src, 'sub', 'b.txt'), 'b');
    const client = Object.assign(new DockerClient('/nonexistent.sock', () => []), { selfImage: async () => null });
    Reflect.set(client, 'inContainer', false);
    const mount = { type: 'bind', source: src, destination: '/data' };
    const m = await settle(client.measureMount(mount, 60_000));
    assert.equal(m.err, null);
    assert.equal(m.v?.kind, 'dir');
    assert.equal(m.v?.empty, false);
    assert.ok((m.v?.bytes ?? 0) >= 4096, String(m.v?.bytes));
    const out = path.join(dir, 'a.tar.zst');
    const a = await settle(Reflect.apply(client.archiveMount, client, [mount, out]) as Promise<void>);
    assert.equal(a.err, null);
    assert.deepEqual((await list(out)).sort(), ['./', './a.txt', './sub/', './sub/b.txt']);
  });

  it('(a) in a container without its own image: a clear refusal, nothing run', async (t) => {
    const client = Object.assign(new DockerClient('/nonexistent.sock', () => []), { selfImage: async () => null });
    Reflect.set(client, 'inContainer', true);
    const m = await settle(client.measureMount({ type: 'bind', source: tmpDir(t, 'quietus-r07r2-') }, 60_000));
    assert.match(m.err ?? '', /runs in a container but cannot tell its own image/);
  });

  it('(b) at boot, one work-log row says every writable folder is now saved, the limit and the tag; once only', async (t) => {
    const h = setup(t);
    h.db.updateSettings({ backupMountMaxGb: 30 });
    // Round 3 P3-3: the note is for an install that has backups (a fresh one never had the old one-folder backup).
    h.db.addBackup({ id: 'old', stackName: 'app', driver: 'volume-tar', backend: 'zstd', fromTag: '1.0', location: path.join(h.dir, 'old'), sizeBytes: 1, createdAt: new Date().toISOString(), verified: true });
    const note: unknown = Reflect.get(h.mgr, 'noteEveryMountOnce');
    assert.equal(typeof note, 'function');
    if (typeof note !== 'function') return;
    note.call(h.mgr);
    note.call(h.mgr);
    const rows = h.db.listWorkLogs().filter((w) => /every writable folder/.test(w.summary));
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.details ?? '', /now 30 GB/);
    assert.match(rows[0]!.details ?? '', /backup:skip=/);
    assert.equal(h.docker.called().includes('measureMount'), false, 'the boot note measured folders');
  });
});

describe('R07 round 2 P3', () => {
  it('P3-1: a second service mounting the same folder is listed as skipped, "same folder as" the first', async (t) => {
    const h = setup(t, {}, []);
    h.db.upsertDiscoveredContainers([
      ...h.stack().containers,
      makeContainer({ name: 'app-worker', stackName: 'app', serviceName: 'worker', mounts: [{ type: 'bind', source: h.data, destination: '/srv' }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.mounts?.map((m) => `${m.service} ${m.destination}`), ['cache /cache', 'web /data']);
    assert.deepEqual(rec.skipped?.map((s) => `${s.service} ${s.destination}: ${s.reason}`), ['worker /srv: same folder as web /data']);
  });

  it('P3-2: a skip tag matching nothing gets one work-log line; a named volume is matched by its name', async (t) => {
    const vol = { type: 'volume' as const, source: '/var/lib/docker/volumes/app_db/_data', destination: '/db', name: 'app_db' };
    const h = setup(t, {}, [makeContainer({ name: 'app-db', stackName: 'app', serviceName: 'db', mounts: [vol] })]);
    h.db.updateStack('app', { tags: ['backup:skip=app_db', 'backup:skip=/nowhere'] });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(rec.skipped?.map((s) => `${s.service} ${s.destination}`), ['db /db']);
    const lines = details(h.db).split('\n').filter((l) => /matches no writable folder/.test(l));
    assert.deepEqual(lines, ['backup:skip=/nowhere matches no writable folder or volume of app, so it skips nothing']);
  });

  it('P3-3: a tagged mount is not measured', async (t) => {
    const measured: string[] = [];
    const h = setup(t, {
      measureMount: async (m: { source: string }) => {
        measured.push(m.source);
        return { kind: 'dir' as const, bytes: 1024, empty: false };
      },
    });
    h.db.updateStack('app', { tags: ['backup:skip=/cache'] });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    assert.deepEqual(measured, [h.data]);
    assert.deepEqual(rec.skipped?.map((s) => [s.destination, s.bytes, s.reason]), [['/cache', null, 'tagged skip, size not measured']]);
  });

  it('P3-5: a restore that fails on its second folder holds the stack naming the folder already restored', async (t) => {
    const h = setup(t);
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    const second = rec.mounts!.find((m) => m.destination === '/data')!;
    fs.writeFileSync(path.join(path.dirname(rec.location), second.file), 'not a tar archive');
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /Already restored from this backup: cache \/cache; not: web \/data\./);
    assert.match(h.db.getStack('app')?.hold?.reason ?? '', /Already restored from this backup: cache \/cache; not: web \/data\./);
  });

  it('P3-8: a held stack refuses down with combined short flags holding -v (-vt 5, -v=true); plain down -t 5 is not refused for the hold', async (t) => {
    class Recording extends DockerClient {
      calls: string[][] = [];
      protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
        this.calls.push(args);
        return { stdout: '', stderr: '' };
      }
    }
    const dir = tmpDir(t, 'quietus-r07r2-');
    const stacksDir = path.join(dir, 'stacks');
    const composeFile = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: nginx:1.25\n');
    const docker = new Recording('/nonexistent.sock', () => []);
    docker.setHoldCheck((name) => (name === 'app' ? 'it is on hold (restore of backup x failed)' : null));
    const compose: unknown = Reflect.get(docker, 'compose');
    const run = (compose as (target: ComposeTarget, command: string[], timeoutMs: number) => Promise<string>).bind(docker);
    const target = { stackName: 'app', stacksDir, composeFile };
    for (const cmd of [['down', '-vt', '5'], ['down', '-v=true'], ['down', '-tv', '5']]) {
      docker.calls.length = 0;
      const out = await settle(run(target, cmd, 5000));
      assert.match(out.err ?? '', /on hold/, `compose ${cmd.join(' ')} was not refused`);
      assert.deepEqual(docker.calls, [], `compose ${cmd.join(' ')} ran`);
    }
    const plain = await settle(run(target, ['down', '-t', '5'], 5000));
    assert.doesNotMatch(plain.err ?? '', /on hold/);
  });
});

/** A fake `restic` first on PATH: logs every call; `backup` reports snapshot 00000001, 00000002, ...; `forget` fails. */
function fakeRestic(t: TestContext, dir: string) {
  const bin = path.join(dir, 'restic-bin');
  const log = path.join(dir, 'restic.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'restic'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "restic $*" >> "${log}"`,
      'case "$1" in',
      `  backup) n=$(( $(cat "${dir}/restic-n" 2>/dev/null || echo 0) + 1 )); echo $n > "${dir}/restic-n"; echo "{\\"message_type\\":\\"summary\\",\\"snapshot_id\\":\\"$(printf %08x $n)\\"}" ;;`,
      '  forget) echo "Fatal: unable to create lock in backend: repository is already locked" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const saved = { PATH: process.env.PATH, RESTIC_PASSWORD: process.env.RESTIC_PASSWORD };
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

describe('R07 round 2 P3-7: a Restic forget that keeps failing', () => {
  it('is tried 5 times, then the record is marked and not tried again; two error rows, not one per prune', async (t) => {
    const h = setup(t);
    const restic = fakeRestic(t, h.dir);
    h.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(h.dir, 'repo'), defaultRetentionCount: 1 });
    h.db.updateStack('app', { retentionCount: 1 });
    for (const n of [1, 2]) assert.ok(await h.mgr.createBackup(h.stack(), `1.${n}`));
    for (let i = 0; i < 7; i++) assert.equal(await h.mgr.pruneRetention(h.stack()), 0);
    assert.equal(restic.calls().filter((c) => c.startsWith('restic forget')).length, 5);
    const errors = h.db.listWorkLogs().filter((w) => w.outcome === 'error' && /Restic forget/.test(w.summary));
    assert.equal(errors.length, 2, errors.map((w) => w.summary).join(' | '));
    assert.ok(errors.some((w) => /failed 5 times; Quietus stopped trying/.test(w.summary) && /restic -r .* forget 00000001/.test(w.details ?? '')));
    const old = h.db.listBackups('app').find((b) => b.location.endsWith('#00000001'));
    assert.ok(old, 'the record went although its snapshot was not forgotten');
    assert.equal(Reflect.get(old, 'forgetFailures'), 5);
  });
});
