import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager, clearHold } from '../src/server/backups.js';
import type { ComposeTarget } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { type ComposeConfigResult, DockerClient, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { INTERRUPTED } from '../src/shared/failed-update.js';
import { outcomeTone } from '../src/shared/work-log.js';
import type { BackupRecord, ContainerRecord, StackRecord } from '../src/shared/types.js';
import { FakeDocker, UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R05 round 3. Every test here is written to load on the code before the fix (no new imports, no new fields in object
// literals), so that code fails each one by assertion, not by a missing symbol.

/** Settles a promise either way, so code from before the fix fails on the assertions, not on a throw. */
const settle = <T>(p: Promise<T>) =>
  p.then(
    () => ({ err: null as string | null }),
    (err: unknown) => ({ err: err instanceof Error ? err.message : String(err) }),
  );

/** Sets the stack's hold through the database when the code has one. */
function hold(db: QuietusDB, stackName: string, reason: string) {
  const set: unknown = Reflect.get(db, 'setStackHold');
  if (typeof set === 'function') set.call(db, stackName, { reason, since: '2026-01-02T00:00:00.000Z' });
}

/**
 * A fake `docker` first on PATH; every call is appended to the log. `cp` writes a tar of FAKE_VOL_DIR (the folder a
 * container would show); `run` (the restore helper) runs its script against FAKE_VOL_DIR, or with FAKE_RUN_HANG empties it
 * and hangs; `exec` swallows stdin and exits FAKE_DOCKER_EXIT; anything else (rm, start, restart, up) only logs.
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
      '  cp) exec tar -cf - -C "$FAKE_VOL_DIR" . ;;',
      '  run)',
      '    while [ "$1" != "-c" ]; do shift; done',
      '    if [ -n "$FAKE_RUN_HANG" ]; then find "$FAKE_VOL_DIR" -mindepth 1 -delete; cat > /dev/null; exec sleep 5; fi',
      '    exec sh -c "$2" sh "$FAKE_VOL_DIR" "$5" ;;',
      '  exec) cat > /dev/null; code=${FAKE_DOCKER_EXIT:-0}; [ "$code" = 0 ] || echo "psql: error" >&2; exit $code ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // The test sandbox has no zstd: this one writes and reads gzip under the zstd name, the same both ways.
  fs.writeFileSync(
    path.join(bin, 'zstd'),
    [
      '#!/bin/sh',
      'case " $* " in *" -d"*) for f; do :; done; [ -f "$f" ] && exec gzip -dc < "$f"; exec gzip -dc ;; esac',
      'out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out=$2; shift; done',
      'if [ -n "$out" ]; then exec gzip -c > "$out"; fi',
      'exec gzip -c',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const keys = ['PATH', 'FAKE_VOL_DIR', 'FAKE_RUN_HANG', 'FAKE_DOCKER_EXIT'] as const;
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

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/**
 * Stacks on one host: `app` (container app) and whatever `others` adds, every one listed by docker.listContainers,
 * running or not. Container stops and starts are logged in `ops`. `self` overrides what Quietus sees of itself.
 */
function host(
  t: TestContext,
  appMounts: ContainerRecord['mounts'],
  others: ContainerRecord[] = [],
  over: {
    self?: { id: string | null; mounts: Array<{ source: string; destination: string }> } | null;
    image?: string;
    hidden?: ContainerRecord[];
    /** What `docker info` says is the daemon's data root; an Error makes the call fail. */
    dockerRoot?: string | Error;
    /** R07 saves every folder through a read-only `docker run` reader: route it to the fake `docker` on PATH (fakeDockerBin). */
    dockerCp?: boolean;
  } = {},
) {
  const dir = tmpDir(t, 'quietus-r05r3-');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: appMounts }), ...others]);
  const ops: string[] = [];
  // A plain object, not a literal at the call: it may carry selfView, which the code before the fix does not know.
  const overrides = {
    // Hidden containers (dev space, rehearsals: qreh-*) are listed only when the caller asks for them, as Docker's list does.
    listContainers: async (opts?: { includeHidden?: boolean }) => [...db.listStacks().flatMap((s) => s.containers), ...(opts?.includeHidden ? (over.hidden ?? []) : [])],
    containerLifecycle: async (name: string, op: 'start' | 'stop' | 'restart') => {
      ops.push(`${op} ${name}`);
      return op;
    },
    selfImage: async () => over.image ?? null,
    ...(over.self !== undefined ? { selfView: async () => over.self ?? null } : {}),
    ...(over.dockerRoot !== undefined
      ? {
          dockerRootDir: async () => {
            if (over.dockerRoot instanceof Error) throw over.dockerRoot;
            return over.dockerRoot ?? null;
          },
        }
      : {}),
    ...(over.dockerCp
      ? {
          measureMount: async () => ({ kind: 'dir' as const, bytes: 1024, empty: false }),
          archiveMount: (m: { type: string; source: string; name?: string }, out: string) =>
            Object.assign(new DockerClient('/nonexistent.sock', () => []), { selfImage: async () => 'quietus:test' }).archiveMount(m, out),
        }
      : {}),
  };
  const docker = new FakeDocker(overrides);
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  return { dir, db, ops, mgr, docker, stack: () => db.getStack('app')! };
}

describe('R05 round 3 P1-1: a folder restore never empties a folder another mount uses', () => {
  for (const row of [
    { what: 'another stack mounts a folder inside it', other: 'vols/other', why: /a folder inside it/ },
    { what: 'another stack mounts a folder above it', other: '.', why: /a folder above it/ },
    { what: 'another stack mounts the same folder', other: 'vols', why: /the same folder/ },
  ]) {
    it(`refuses, stopping nothing, when ${row.what} (that container exited); its marker is untouched`, async (t) => {
      const h = host(t, []);
      const vols = path.join(h.dir, 'vols');
      const otherSrc = path.normalize(path.join(h.dir, row.other));
      write(path.join(vols, 'app.txt'), 'app v1');
      write(path.join(otherSrc, 'marker.txt'), 'belongs to the other stack');
      h.db.upsertDiscoveredContainers([
        makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }),
        { ...makeContainer({ name: 'other', mounts: [{ type: 'bind', source: otherSrc, destination: '/srv' }] }), state: 'exited' },
      ]);
      const rec = await h.mgr.createBackup(h.stack(), '3.20');
      assert.ok(rec);
      write(path.join(otherSrc, 'marker.txt'), 'the other stack wrote this after the backup');
      h.ops.length = 0;

      const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
      assert.match(out.err ?? '', /also mounts/);
      assert.match(out.err ?? '', row.why);
      assert.match(out.err ?? '', /restore this one by hand from /);
      assert.deepEqual(h.ops, [], 'something was stopped before the refusal');
      assert.equal(fs.readFileSync(path.join(otherSrc, 'marker.txt'), 'utf8'), 'the other stack wrote this after the backup');
    });
  }

  it('a sibling folder whose name starts the same (/vols vs /vols-b) is not a neighbour: the restore runs', async (t) => {
    const h = host(t, []);
    const vols = path.join(h.dir, 'vols');
    const sibling = path.join(h.dir, 'vols-b');
    write(path.join(vols, 'app.txt'), 'app v1');
    write(path.join(sibling, 'marker.txt'), 'sibling');
    h.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }),
      makeContainer({ name: 'other', mounts: [{ type: 'bind', source: sibling, destination: '/srv' }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(vols, 'app.txt'), 'app v2');
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.equal(out.err, null);
    assert.equal(fs.readFileSync(path.join(vols, 'app.txt'), 'utf8'), 'app v1');
    assert.equal(fs.readFileSync(path.join(sibling, 'marker.txt'), 'utf8'), 'sibling');
  });

  it('a read-only mount of / itself (a monitor at /rootfs) listed in Settings is let through: the restore runs and the work log names it', async (t) => {
    const h = host(t, []);
    h.db.updateSettings({ restoreAllowedReaders: ['monitor'] });
    const vols = path.join(h.dir, 'vols');
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }),
      makeContainer({ name: 'monitor', mounts: [{ type: 'bind', source: '/', destination: '/rootfs', readOnly: true }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(vols, 'app.txt'), 'app v2');
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.equal(out.err, null);
    assert.equal(fs.readFileSync(path.join(vols, 'app.txt'), 'utf8'), 'app v1');
    const log = h.db.listWorkLogs().find((w) => w.stackName === 'app' && w.outcome === 'rolled-back');
    assert.match(log?.details ?? '', /Left running, read-only above the folder .*: monitor \(\/\)/);
  });

  it('a reader above two restored folders is named once in the work log, not once per folder', async (t) => {
    const h = host(t, []);
    h.db.updateSettings({ restoreAllowedReaders: ['monitor'] });
    const a = path.join(h.dir, 'a');
    const b = path.join(h.dir, 'b');
    write(path.join(a, 'a.txt'), 'a v1');
    write(path.join(b, 'b.txt'), 'b v1');
    h.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: a, destination: '/a' }, { type: 'bind', source: b, destination: '/b' }] }),
      makeContainer({ name: 'monitor', mounts: [{ type: 'bind', source: '/', destination: '/rootfs', readOnly: true }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.equal(out.err, null);
    const log = h.db.listWorkLogs().find((w) => w.stackName === 'app' && w.outcome === 'rolled-back');
    assert.equal((log?.details ?? '').split('monitor (/)').length - 1, 1, log?.details ?? 'no work log');
  });

  it('any other read-only mount above it (a sync or backup agent on the stacks folder) refuses; nothing is stopped', async (t) => {
    const h = host(t, []);
    const vols = path.join(h.dir, 'vols');
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }),
      makeContainer({ name: 'syncer', mounts: [{ type: 'bind', source: h.dir, destination: '/opt/stacks', readOnly: true }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(vols, 'app.txt'), 'app v2');
    h.ops.length = 0;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /syncer .*also mounts .*a folder above it/);
    assert.deepEqual(h.ops, []);
    assert.equal(fs.readFileSync(path.join(vols, 'app.txt'), 'utf8'), 'app v2');
  });

  describe("a read-only reader of Docker's data root (as docker info reports it) is let through; nothing else is", () => {
    /** A bind folder under a fake data root `<tmp>/docker`, at volumes/v/_data, and one reader from `reader`. */
    async function rootRestore(t: TestContext, dockerRoot: string | Error | ((dir: string) => string), reader: (root: string) => { source: string; readOnly: boolean }) {
      // host() reads dockerRoot when the restore runs, so it can be set once the temp folder exists.
      const opts: { dockerRoot: string | Error } = { dockerRoot: new Error('unset') };
      const h = host(t, [], [], opts);
      h.db.updateSettings({ restoreAllowedReaders: ['cadvisor'] }); // listed, so only the shape decides below
      const root = path.join(h.dir, 'docker');
      opts.dockerRoot = typeof dockerRoot === 'function' ? dockerRoot(h.dir) : dockerRoot;
      const data = path.join(root, 'volumes', 'v', '_data');
      write(path.join(data, 'app.txt'), 'app v1');
      const r = reader(root);
      h.db.upsertDiscoveredContainers([
        makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: data, destination: '/data' }] }),
        makeContainer({ name: 'cadvisor', mounts: [{ type: 'bind', source: r.source, destination: '/watched', ...(r.readOnly ? { readOnly: true } : {}) }] }),
      ]);
      const rec = await h.mgr.createBackup(h.stack(), '3.20');
      assert.ok(rec);
      write(path.join(data, 'app.txt'), 'app v2');
      h.ops.length = 0;
      const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
      return { h, out, root, now: fs.readFileSync(path.join(data, 'app.txt'), 'utf8') };
    }
    const refusedBy = (r: Awaited<ReturnType<typeof rootRestore>>) => {
      assert.match(r.out.err ?? '', /cadvisor .*also mounts .*a folder above it/);
      assert.deepEqual(r.h.ops, []);
      assert.equal(r.now, 'app v2');
    };

    it('the data root mounted read-only: the restore runs and the work log names the reader with its mount', async (t) => {
      const r = await rootRestore(t, (dir) => path.join(dir, 'docker'), (root) => ({ source: root, readOnly: true }));
      assert.equal(r.out.err, null);
      assert.equal(r.now, 'app v1');
      const log = r.h.db.listWorkLogs().find((w) => w.stackName === 'app' && w.outcome === 'rolled-back');
      assert.match(log?.details ?? '', /Left running, read-only above the folder/);
      assert.ok((log?.details ?? '').includes(`cadvisor (${r.root})`), log?.details ?? 'no work log');
    });

    it('the data root mounted read-write refuses', async (t) => {
      refusedBy(await rootRestore(t, (dir) => path.join(dir, 'docker'), (root) => ({ source: root, readOnly: false })));
    });

    it('the volumes folder under the data root, read-only, refuses', async (t) => {
      refusedBy(await rootRestore(t, (dir) => path.join(dir, 'docker'), (root) => ({ source: path.join(root, 'volumes'), readOnly: true })));
    });

    it('the root Docker reports is the one honoured: with a data root of /mnt/x/docker, a read-only reader of this one refuses', async (t) => {
      refusedBy(await rootRestore(t, '/mnt/x/docker', (root) => ({ source: root, readOnly: true })));
    });

    it('docker info failing leaves only /: a read-only reader of the data root refuses', async (t) => {
      refusedBy(await rootRestore(t, new Error('docker info: connection refused'), (root) => ({ source: root, readOnly: true })));
    });
  });

  it("Quietus's own container mounting the folder itself refuses (only its mounts strictly above are left out)", async (t) => {
    // Read when the restore runs, so the folder can be filled in once the temp dir exists.
    const self = { id: 'id-quietus', mounts: [] as Array<{ source: string; destination: string }> };
    const h = host(t, [], [], { self });
    const vols = path.join(h.dir, 'vols');
    self.mounts.push({ source: h.dir, destination: h.dir });
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }),
      makeContainer({ name: 'quietus', mounts: [{ type: 'bind', source: h.dir, destination: h.dir }, { type: 'bind', source: vols, destination: '/restore-here' }] }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(vols, 'app.txt'), 'app v2');
    h.ops.length = 0;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /quietus .*also mounts .*the same folder/);
    assert.deepEqual(h.ops, []);
    assert.equal(fs.readFileSync(path.join(vols, 'app.txt'), 'utf8'), 'app v2');
  });

  it('a hidden container (qreh-foo, a rehearsal) holding a read-write bind of the folder refuses', async (t) => {
    // Filled in once the temp dir exists; the fake list reads it when the restore runs.
    const hidden: ContainerRecord[] = [];
    const h = host(t, [], [], { hidden });
    const vols = path.join(h.dir, 'vols');
    hidden.push(makeContainer({ name: 'qreh-foo', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }));
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] })]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(vols, 'app.txt'), 'app v2');
    h.ops.length = 0;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /qreh-foo .*also mounts .*the same folder/);
    assert.deepEqual(h.ops, []);
    assert.equal(fs.readFileSync(path.join(vols, 'app.txt'), 'utf8'), 'app v2');
  });

  it('(b) refuses when the target mounts a second folder inside the destination (/data and /data/media); media is untouched', async (t) => {
    const h = host(t, []);
    const data = path.join(h.dir, 'data');
    const media = path.join(data, 'media');
    write(path.join(data, 'db.txt'), 'v1');
    write(path.join(media, 'movie.txt'), 'a film');
    h.db.upsertDiscoveredContainers([
      makeContainer({
        name: 'app',
        image: 'alpine:3.20',
        currentTag: '3.20',
        mounts: [
          { type: 'bind', source: data, destination: '/data' },
          { type: 'bind', source: media, destination: '/data/media' },
        ],
      }),
    ]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(media, 'movie2.txt'), 'added after the backup');
    h.ops.length = 0;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /inside it/);
    assert.deepEqual(h.ops, []);
    assert.deepEqual(fs.readdirSync(media).sort(), ['movie.txt', 'movie2.txt']);
  });
});

describe('R05 round 3: a named volume is restored by a helper that mounts that volume alone', () => {
  /** Stack app with named volume appdata at /data; the fake docker shows FAKE_VOL_DIR as the volume's content. */
  function volumeHost(t: TestContext, extraMounts: ContainerRecord['mounts'] = []) {
    const h = host(t, [], [], { image: 'quietus:test', dockerCp: true });
    const bins = fakeDockerBin(t, h.dir);
    const vol = path.join(h.dir, 'volume-content');
    write(path.join(vol, 'state.json'), '{"v":1}');
    write(path.join(vol, 'sub', 'note.txt'), 'kept');
    process.env.FAKE_VOL_DIR = vol;
    // Built outside the literal: `name` is a field the code before the fix does not have.
    const volumeMount = { type: 'volume' as const, source: '/var/lib/docker/volumes/appdata/_data', destination: '/data', name: 'appdata' };
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [volumeMount, ...extraMounts] })]);
    return { ...h, bins, vol };
  }

  it('mounts `-v appdata:/r` (never --volumes-from), labelled, memory-capped, no network; the data comes back exactly', async (t) => {
    const h = volumeHost(t);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(h.vol, 'new.txt'), 'added after the backup');
    write(path.join(h.vol, 'state.json'), '{"v":2}');

    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.equal(out.err, null);
    const run = h.bins.calls().find((c) => c.startsWith('docker run') && c.includes(' quietus-restore-'));
    assert.ok(run, `no helper ran: ${h.bins.calls().join(' | ')}`);
    assert.match(run, / -v appdata:\/r /);
    assert.doesNotMatch(run, /--volumes-from/);
    assert.match(run, / --label quietus\.helper=restore /);
    assert.match(run, / --memory \S+ /);
    assert.match(run, / --network none /);
    assert.equal(fs.existsSync(path.join(h.vol, 'new.txt')), false);
    assert.equal(fs.readFileSync(path.join(h.vol, 'state.json'), 'utf8'), '{"v":1}');
    assert.equal(fs.readFileSync(path.join(h.vol, 'sub', 'note.txt'), 'utf8'), 'kept');
    assert.deepEqual(h.ops, ['stop app', 'start app']);
  });

  it('(b) a second mount inside the volume destination is refused before anything stops; no helper runs', async (t) => {
    const media = { type: 'bind' as const, source: '/srv/media-elsewhere', destination: '/data/media' };
    const h = volumeHost(t, [media]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    h.ops.length = 0;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /\/data\/media inside it is another mount/);
    assert.deepEqual(h.ops, []);
    assert.equal(h.bins.calls().some((c) => c.startsWith('docker run') && c.includes(' quietus-restore-')), false);
  });

  it('a helper that hangs is killed after the time limit and removed by name; the stack is held', async (t) => {
    const h = volumeHost(t);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    // Set through the whole settings object: the field is new.
    h.db.updateSettings(Object.assign(h.db.getSettings(), { restoreTimeoutMin: 0.005 }));
    process.env.FAKE_RUN_HANG = '1';
    const started = Date.now();
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.ok(Date.now() - started < 4500, 'the hung helper was waited for to the end');
    assert.match(out.err ?? '', /no result after .*restore time limit/);
    assert.ok(h.bins.calls().some((c) => /^docker rm -f quietus-restore-/.test(c)), `the helper was not removed: ${h.bins.calls().join(' | ')}`);
    assert.match(h.db.getStack('app')?.hold?.reason ?? '', /restore of backup .* failed/);
    assert.deepEqual(h.ops, ['stop app'], 'the app was started on an emptied volume');
  });
});

describe('R05 round 3 P1-2: only a folder Quietus sees at the same host path is read or emptied directly', () => {
  it('a bind under a Quietus mount with a different host source: backup goes through a Docker reader of the host path, restore is refused', async (t) => {
    const pre = tmpDir(t, 'quietus-r05r3-');
    // Quietus sees `pre` at its own path, but on the host that path is /srv/other: a different folder.
    const h = host(t, [], [], { self: { id: 'self0000', mounts: [{ source: '/srv/other', destination: pre }] }, dockerCp: true });
    const bins = fakeDockerBin(t, h.dir);
    const seen = path.join(pre, 'vol');
    write(path.join(seen, 'quietus-own.txt'), 'Quietus own folder, not the app data');
    const real = path.join(h.dir, 'what-the-container-sees');
    write(path.join(real, 'app.txt'), 'the real app data');
    process.env.FAKE_VOL_DIR = real;
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: seen, destination: '/data' }] })]);

    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    assert.ok(
      bins.calls().some((c) => c.startsWith('docker run') && c.includes(` --mount type=bind,source=${seen},target=/m,readonly `)),
      `the backup read Quietus's own folder: ${bins.calls().join(' | ')}`,
    );
    assert.equal(fs.existsSync(path.join(path.dirname(rec.location), 'app__data.tar.zst')), true);
    h.ops.length = 0;

    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /cannot see .* at the same path/);
    assert.match(out.err ?? '', /restore this one by hand from /);
    assert.deepEqual(h.ops, []);
    assert.deepEqual(fs.readdirSync(seen), ['quietus-own.txt']);
  });

  it('a bind under a Quietus mount whose host source is the same path is backed up, and restored through a fresh helper (R07 round 4 P3-1)', async (t) => {
    const pre = tmpDir(t, 'quietus-r05r3-');
    const h = host(t, [], [], { self: { id: 'self0000', mounts: [{ source: pre, destination: pre }] }, image: 'quietus:test' });
    const bins = fakeDockerBin(t, h.dir);
    const seen = path.join(pre, 'vol');
    write(path.join(seen, 'app.txt'), 'v1');
    process.env.FAKE_VOL_DIR = seen; // the helper's /r is the host folder itself
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: seen, destination: '/data' }] })]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(seen, 'app.txt'), 'v2');
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.equal(out.err, null);
    assert.equal(fs.readFileSync(path.join(seen, 'app.txt'), 'utf8'), 'v1');
    // Quietus's own mount namespace may not see a host mount made after it started: the load runs in a fresh helper.
    const run = bins.calls().find((c) => c.startsWith('docker run') && c.includes(' quietus-restore-'));
    assert.ok(run, `the bind was loaded in Quietus's own namespace: ${bins.calls().join(' | ')}`);
    assert.ok(run.includes(` --mount type=bind,source=${seen},target=/r `), run);
    assert.match(run, / --label quietus\.helper=restore .* --network none /);
  });

  it('with Quietus on the host a bind is loaded by a local sh, no helper (R07 round 4 P3-1)', async (t) => {
    const h = host(t, [], [], { self: null });
    const bins = fakeDockerBin(t, h.dir);
    const seen = path.join(h.dir, 'vol');
    write(path.join(seen, 'app.txt'), 'v1');
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: seen, destination: '/data' }] })]);
    const rec = await h.mgr.createBackup(h.stack(), '3.20');
    assert.ok(rec);
    write(path.join(seen, 'app.txt'), 'v2');
    assert.equal((await settle(h.mgr.restoreBackup(h.stack(), rec.id))).err, null);
    assert.equal(fs.readFileSync(path.join(seen, 'app.txt'), 'utf8'), 'v1');
    assert.equal(bins.calls().some((c) => c.startsWith('docker run')), false);
  });
});

describe('R05 round 3 P1-3: any restore that fails after the stop or once the load began holds the stack', () => {
  it('a custom restore command that fails holds the stack, whoever called the restore', async (t) => {
    const h = host(t, []);
    h.db.updateStack('app', { customRestoreCmd: 'echo no such dump >&2; exit 7 # MARKER' });
    const b: BackupRecord = { id: 'cust0001', stackName: 'app', driver: 'custom', backend: 'zstd', fromTag: '3.20', location: h.dir, sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z', verified: true };
    h.db.addBackup(b);
    const out = await settle(h.mgr.restoreBackup(h.stack(), b.id));
    assert.notEqual(out.err, null);
    assert.match(h.db.getStack('app')?.hold?.reason ?? '', /restore of backup cust0001 \(3\.20\) failed/);
    assert.match(h.db.getStack('app')?.hold?.reason ?? '', /exit code 7\. no such dump/);
    assert.ok(!h.db.getStack('app')?.hold?.reason.includes('MARKER'), 'the command itself is not in the hold');
    assert.deepEqual(h.ops, ['stop app'], 'the app was started after the failed restore');
  });

  it('a Postgres load that fails stops the database (psql dies with it) and holds the stack', async (t) => {
    const dir = tmpDir(t, 'quietus-r05r3-');
    fakeDockerBin(t, dir);
    process.env.FAKE_DOCKER_EXIT = '3';
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16', envHints: { POSTGRES_USER: 'app' } }),
      makeContainer({ name: 'pg-app', stackName: 'pg', serviceName: 'app', image: 'example/app:1' }),
    ]);
    const sql = path.join(dir, 'dump.sql');
    fs.writeFileSync(sql, 'CREATE DATABASE app;\n');
    db.addBackup({ id: 'pgb00001', stackName: 'pg', driver: 'postgres', backend: 'zstd', fromTag: '1', location: sql, sizeBytes: 50, createdAt: '2026-01-01T00:00:00Z', verified: true });
    const ops: string[] = [];
    const docker = new FakeDocker({
      listContainers: async () => db.getStack('pg')?.containers ?? [],
      containerLifecycle: async (n, op) => {
        ops.push(`${op} ${n}`);
        return op;
      },
      selfImage: async () => null,
    });
    const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
    const out = await settle(mgr.restoreBackup(db.getStack('pg')!, 'pgb00001'));
    assert.match(out.err ?? '', /on hold until an operator clears it/);
    assert.deepEqual(ops, ['stop pg-app', 'stop pg-db'], 'the database was left running after its load failed');
    assert.match(db.getStack('pg')?.hold?.reason ?? '', /restore of backup pgb00001 \(1\) failed/);
  });

  it('a refusal before anything stopped sets no hold', async (t) => {
    const h = host(t, []);
    const b: BackupRecord = { id: 'old00001', stackName: 'app', driver: 'volume-tar', backend: 'zstd', fromTag: '3.20', location: h.dir, sizeBytes: 1, createdAt: '2026-01-01T00:00:00Z', verified: true };
    h.db.addBackup(b);
    const out = await settle(h.mgr.restoreBackup(h.stack(), b.id));
    assert.match(out.err ?? '', /Restore it by hand/);
    assert.equal(h.db.getStack('app')?.hold ?? null, null);
  });
});

describe('R05 third review P1: no automatic job backs up or prunes a held stack', () => {
  /** Stack app with four backups, retention 1 and a schedule that is due now. */
  function heldWithBackups(t: TestContext) {
    const h = host(t, []);
    h.db.updateStack('app', { backupSchedule: 'every-12h', retentionCount: 1 });
    for (const n of [1, 2, 3, 4]) {
      h.db.addBackup({ id: `old0000${n}`, stackName: 'app', driver: 'volume-tar', backend: 'zstd', fromTag: '3.20', location: h.dir, sizeBytes: 1, createdAt: `2026-01-0${n}T00:00:00Z`, verified: true });
    }
    hold(h.db, 'app', 'restore of backup x failed');
    return h;
  }

  it('a held stack with a due schedule gets no backup and no prune; every backup stays', async (t) => {
    const h = heldWithBackups(t);
    const calls: string[] = [];
    const realPrune = h.mgr.pruneRetention.bind(h.mgr);
    Object.assign(h.mgr, {
      createBackup: async (stack: { name: string }) => {
        calls.push(`createBackup ${stack.name}`);
        return h.db.listBackups(stack.name)[0] ?? null;
      },
      pruneRetention: (stack: Parameters<typeof realPrune>[0]) => {
        calls.push(`pruneRetention ${stack.name}`);
        return realPrune(stack);
      },
    });
    assert.equal(await h.mgr.runDueScheduledBackups(), 0);
    assert.deepEqual(calls, []);
    assert.equal(h.db.listBackups('app').length, 4);
  });

  it('pruneRetention called directly for a held stack deletes nothing', async (t) => {
    const h = heldWithBackups(t);
    assert.equal(await h.mgr.pruneRetention(h.stack()), 0);
    assert.deepEqual(h.db.listBackups('app').map((b) => b.id).sort(), ['old00001', 'old00002', 'old00003', 'old00004']);
  });

  it('a database that does not come back healthy on the old image gets no dump loaded; the stack is held', async (t) => {
    const dir = tmpDir(t, 'quietus-r05r3-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'pg', 'services:\n  db:\n    image: postgres:16\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16', currentTag: '16', composeFile: composePath })]);
    db.updateStack('pg', {
      tier: 'auto-minor',
      tags: ['window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: { serviceName: 'db', containerName: 'pg-db', currentTag: '16', newTag: '16.1', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      composeUp: async () => 'up',
      composeStop: async () => 'stopped',
      listContainers: async () => [{ ...makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db' }), health: 'unhealthy' }],
    });
    const restores: string[] = [];
    class Recorded extends BackupManager {
      override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
        const b: BackupRecord = { id: 'pgdump01', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '16', location: '', sizeBytes: 1, createdAt: '', verified: true, target: { service: 'db', container: 'pg-db' } };
        db.addBackup(b);
        return b;
      }
      override async restoreBackup(_stack: StackRecord, id: string): Promise<void> {
        restores.push(id);
      }
    }
    const updater = new StackUpdater(db, docker, new Recorded(db, docker, path.join(dir, 'backups')), stacksDir);
    Object.assign(updater, { escalate: async () => undefined });
    await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0));
    assert.deepEqual(restores, [], 'the dump was loaded into a database that never became healthy');
    const failed = db.listWorkLogs().find((w) => w.outcome === 'rollback-failed');
    assert.match(failed?.details ?? '', /did not become healthy, so the dump was not loaded/);
    assert.match(db.getStack('pg')?.hold?.reason ?? '', /Rollback of db after failed update to 16\.1 FAILED/);
  });
});

describe('R05 round 3 P2: nothing starts a held stack but the operator clearing the hold', () => {
  it('a queue item pending from before the hold is cancelled with the reason; the agent never runs', async (t) => {
    const dir = tmpDir(t, 'quietus-r05r3-');
    const bins = fakeDockerBin(t, dir);
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'app' })]);
    const item = db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'app is unhealthy' });
    assert.ok(item);
    hold(db, 'app', 'restore of backup x failed');
    const docker = new FakeDocker();
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    const worker = new WorkQueueWorker(db, docker, new StackUpdater(db, docker, backups, path.join(dir, 'stacks')), new EventHub(), 'http://127.0.0.1:1', 'http://127.0.0.1:1');
    await worker.tick();
    const row = db.listQueue().find((q) => q.id === item.id);
    assert.equal(row?.status, 'cancelled');
    assert.match(row?.lastError ?? '', /on hold .*restore of backup x failed/);
    assert.deepEqual(docker.called(), []);
    assert.deepEqual(bins.calls(), []);
  });

  /** A real DockerClient whose docker CLI calls are recorded (none reach Docker) and whose project has no containers. */
  class Recording extends DockerClient {
    calls: string[][] = [];
    constructor() {
      super('/nonexistent.sock', () => []);
      this.setStackLocks(UNLOCKED_FOR_TESTS);
    }
    protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
      this.calls.push(args);
      return { stdout: args.includes('config') ? JSON.stringify({ services: { web: { image: 'nginx:1.25' } } }) : '', stderr: '' };
    }
    protected override async projectContainers() {
      return [];
    }
    override async listContainers(): Promise<ContainerRecord[]> {
      return [];
    }
    override async listVolumes() {
      return [];
    }
    override async listNetworks() {
      return [];
    }
    override async inspectContainer(idOrName: string): Promise<Awaited<ReturnType<DockerClient['inspectContainer']>>> {
      return { Id: `id-${idOrName}`, Name: `/${idOrName}`, Config: { Labels: { 'com.docker.compose.project': 'app' } } };
    }
    override async composeConfigValidate(_target: ComposeTarget): Promise<ComposeConfigResult> {
      return { ok: true };
    }
    /** The commands that would start something: compose up/restart/start, docker start/restart. */
    starts(): string[] {
      return this.calls.map((a) => a.filter((x) => ['up', 'restart', 'start'].includes(x)).join(' ')).filter(Boolean);
    }
  }

  async function heldApp(t: TestContext) {
    const dir = tmpDir(t, 'quietus-r05r3-');
    const bins = fakeDockerBin(t, dir);
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: nginx:1.25\n');
    const cfg: RuntimeConfig = {
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      stacksDir,
      backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'),
      publicUrl: 'http://127.0.0.1:1',
      trustProxyHeader: '',
      dbPath: path.join(dir, 'quietus.db'),
    };
    const db = new QuietusDB(cfg.dbPath, cfg.trustProxyHeader);
    db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
    db.updateSettings({ operatorApiEnabled: true });
    db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', image: 'nginx:1.25', currentTag: '1.25', composeFile: composePath })]);
    const docker = new Recording();
    const backups = new BackupManager(db, docker, cfg.backupsDir);
    const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
    const events = new EventHub();
    class AgentTokenWorker extends WorkQueueWorker {
      override validateAgentToken(token: string) {
        return token === 'agent-tok' ? { stackName: 'app', queueId: 'q-held', mode: 'live' as const } : null;
      }
    }
    db.updateStack('app', { apiTier: 'L2' });
    const worker = new AgentTokenWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
    monitor.syncAndCheck = async () => true;
    const locks = new OperationLockManager();
    const { app } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
    const cookie = `quietus_session=${db.createSession('admin')}`;
    const { rawKey } = db.createOperatorApiKey({ name: 'r05', scope: 'lifecycle-ops', allowEnvAccess: true });
    const send = (method: string, url: string, auth: Record<string, string>, body: unknown = {}) =>
      app.request(url, { method, headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) });
    hold(db, 'app', 'restore of backup x failed');
    return {
      db,
      docker,
      bins,
      composePath,
      stacksDir,
      locks,
      ui: (m: string, u: string, b?: unknown) => send(m, u, { Cookie: cookie }, b),
      op: (u: string) => send('POST', u, { Authorization: `Bearer ${rawKey}` }),
      agent: (action: string) => send('POST', '/api/agent/action', { Authorization: 'Bearer agent-tok' }, { stack: 'app', action }),
    };
  }

  const ROUTES: Array<[string, (a: Awaited<ReturnType<typeof heldApp>>) => Response | Promise<Response>]> = [
    ['UI lifecycle up', (a) => a.ui('POST', '/api/stacks/app/lifecycle/up')],
    ['UI lifecycle restart', (a) => a.ui('POST', '/api/stacks/app/lifecycle/restart')],
    ['UI lifecycle clean-orphans', (a) => a.ui('POST', '/api/stacks/app/lifecycle/clean-orphans')],
    ['UI container start', (a) => a.ui('POST', '/api/stacks/app/containers/app-web/start')],
    ['UI container restart', (a) => a.ui('POST', '/api/stacks/app/containers/app-web/restart')],
    ['UI save file with recreate', (a) => a.ui('PUT', '/api/stacks/app/file', { path: 'notes.txt', content: 'x', recreate: true })],
    ['operator up', (a) => a.op('/api/v1/stacks/app/up')],
    ['operator restart', (a) => a.op('/api/v1/stacks/app/restart')],
    ['operator clean-orphans', (a) => a.op('/api/v1/stacks/app/clean-orphans')],
    ['agent compose.up', (a) => a.agent('compose.up')],
    ['agent stack.restart', (a) => a.agent('stack.restart')],
  ];
  for (const [name, call] of ROUTES) {
    it(`${name} is refused with 409 and the reason; nothing is started`, async (t) => {
      const a = await heldApp(t);
      const res = await call(a);
      const body = (await res.json()) as { error?: string; message?: string };
      assert.equal(res.status, 409, `${name}: ${res.status} ${JSON.stringify(body)}`);
      assert.match(`${body.error ?? ''} ${body.message ?? ''}`, /on hold .*restore of backup x failed/);
      assert.deepEqual(a.docker.starts(), []);
      assert.deepEqual(a.bins.calls(), []);
    });
  }

  it('bulk label macro with recreate saves the file but reports the refusal; nothing is started', async (t) => {
    const a = await heldApp(t);
    const res = await a.ui('POST', '/api/label-macros/run', { action: 'set', entries: ['quietus.tier=manual'], targets: [{ stackName: 'app' }], dryRun: false, recreate: true });
    const body = (await res.json()) as { results?: Array<{ error?: string }> };
    assert.equal(res.status, 200);
    assert.match(body.results?.[0]?.error ?? '', /recreate failed: .*on hold/);
    assert.deepEqual(a.docker.starts(), []);
  });

  it('compose with global flags before the verb (--profile x up) is refused on a held stack; nothing runs', async (t) => {
    const a = await heldApp(t);
    const compose: unknown = Reflect.get(a.docker, 'compose');
    assert.equal(typeof compose, 'function');
    const run = (compose as (target: ComposeTarget, command: string[], timeoutMs: number) => Promise<string>).bind(a.docker);
    const out = await settle(run({ stackName: 'app', stacksDir: a.stacksDir, composeFile: a.composePath }, ['--profile', 'x', 'up'], 5000));
    assert.match(out.err ?? '', /on hold .*restore of backup x failed/);
    assert.deepEqual(a.docker.calls, []);
  });

  it('the operator clearing the hold with start: true clears it, then starts the stack', async (t) => {
    const a = await heldApp(t);
    const res = await a.ui('POST', '/api/stacks/app/hold/clear', { start: true });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    assert.equal(a.db.getStack('app')?.hold ?? null, null);
    assert.deepEqual(a.docker.starts(), ['up']);
  });

  it('round 5 P2-3: clearing the hold (UI and operator API) gives each container its recorded restart policy back', async (t) => {
    for (const via of ['ui', 'operator'] as const) {
      const a = await heldApp(t);
      a.db.setStackHold('app', { reason: 'restore of backup x failed', since: '2026-01-02T00:00:00.000Z', restartPolicies: { 'app-web': 'always', 'app-cron': 'no' } });
      const res = via === 'ui' ? await a.ui('POST', '/api/stacks/app/hold/clear', {}) : await a.op('/api/v1/stacks/app/hold/clear');
      assert.equal(res.status, 200, `${via}: ${JSON.stringify(await res.clone().json())}`);
      assert.equal(a.db.getStack('app')?.hold ?? null, null);
      assert.deepEqual(a.docker.calls.filter((c) => c[0] === 'update'), [['update', '--restart=always', 'app-web']], via);
      assert.deepEqual(a.docker.starts(), [], via);
    }
  });

  for (const via of ['ui', 'operator'] as const) {
    it(`r05 review P2-2: a ${via} hold clear while a restore runs answers 409 "restore in progress" and keeps the hold`, async (t) => {
      const a = await heldApp(t);
      let finish = () => {};
      const restore = a.locks.withStackLock('app', 'restore', () => new Promise<void>((resolve) => (finish = resolve)));
      const res = via === 'ui' ? await a.ui('POST', '/api/stacks/app/hold/clear', { start: true }) : await a.op('/api/v1/stacks/app/hold/clear');
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 409, `${via}: ${JSON.stringify(body)}`);
      assert.match(body.error ?? '', /restore in progress/);
      assert.ok(a.db.getStack('app')?.hold, `${via}: the hold was cleared during a restore`);
      assert.deepEqual(a.docker.calls.filter((c) => c[0] === 'update'), [], via);
      assert.deepEqual(a.docker.starts(), [], via);
      finish();
      await restore;
    });
  }

  it('r05 review P3: a held stack refuses down -v / --volumes and --rmi (the allowed verb does not carry them through)', async (t) => {
    const a = await heldApp(t);
    const compose: unknown = Reflect.get(a.docker, 'compose');
    const run = (compose as (target: ComposeTarget, command: string[], timeoutMs: number) => Promise<string>).bind(a.docker);
    const target = { stackName: 'app', stacksDir: a.stacksDir, composeFile: a.composePath };
    for (const cmd of [['down', '-v'], ['down', '--volumes'], ['down', '--rmi', 'all'], ['down', '--rmi=local'], ['down', '--volumes=true']]) {
      a.docker.calls.length = 0;
      const out = await settle(run(target, cmd, 5000));
      assert.match(out.err ?? '', /on hold/, `compose ${cmd.join(' ')} was not refused`);
      assert.deepEqual(a.docker.calls, [], `compose ${cmd.join(' ')} ran`);
    }
  });

  it('round 5 P3: a held stack runs only compose config, down, stop, pull, ps and logs; any other verb, or none, is refused', async (t) => {
    const a = await heldApp(t);
    const compose: unknown = Reflect.get(a.docker, 'compose');
    const run = (compose as (target: ComposeTarget, command: string[], timeoutMs: number) => Promise<string>).bind(a.docker);
    const target = { stackName: 'app', stacksDir: a.stacksDir, composeFile: a.composePath };
    for (const cmd of [['exec', 'web', 'sh'], ['run', 'web'], ['create'], ['kill'], ['unpause'], ['--profile', 'x']]) {
      a.docker.calls.length = 0;
      const out = await settle(run(target, cmd, 5000));
      assert.match(out.err ?? '', /on hold .*restore of backup x failed/, `compose ${cmd.join(' ')}`);
      assert.deepEqual(a.docker.calls, [], `compose ${cmd.join(' ')} ran`);
    }
    for (const verb of ['config', 'down', 'stop', 'pull', 'ps', 'logs']) {
      const out = await settle(run(target, [verb], 5000));
      assert.doesNotMatch(out.err ?? '', /on hold/, `compose ${verb} was refused`);
    }
  });

  it('round 5 P2-4: Settings accepts restoreAllowedReaders only as a list of names (trimmed, no duplicates)', async (t) => {
    const a = await heldApp(t);
    assert.equal((await a.ui('PATCH', '/api/settings', { restoreAllowedReaders: 'overwatch-cadvisor' })).status, 400);
    const ok = await a.ui('PATCH', '/api/settings', { restoreAllowedReaders: [' overwatch-cadvisor ', 'overwatch-cadvisor', '', 'overwatch-node-exporter'] });
    assert.equal(ok.status, 200);
    assert.deepEqual(Reflect.get(a.db.getSettings(), 'restoreAllowedReaders'), ['overwatch-cadvisor', 'overwatch-node-exporter']);
  });
});

describe('R05 round 3: outcome colours', () => {
  it('a failed rollback is red, like an error; a rollback that worked is not', () => {
    assert.equal(outcomeTone('rollback-failed'), 'destructive');
    assert.equal(outcomeTone('error'), 'destructive');
    assert.notEqual(outcomeTone('rolled-back'), 'destructive');
  });
});

/** A fake `restic` first on PATH: logs every call; `backup` reports snapshot 00000001, 00000002, ... */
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
      `  forget) if [ -f "${dir}/restic-forget-fails" ]; then echo "Fatal: unable to create lock in backend: repository is already locked" >&2; exit 1; fi ;;`,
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

/** App with a bind folder `vols` holding app.txt, backed up once (v1) and then changed to v2. */
async function backedUp(t: TestContext, others: ContainerRecord[] = []) {
  const h = host(t, []);
  const vols = path.join(h.dir, 'vols');
  write(path.join(vols, 'app.txt'), 'app v1');
  h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] }), ...others]);
  const rec = await h.mgr.createBackup(h.stack(), '3.20');
  assert.ok(rec);
  write(path.join(vols, 'app.txt'), 'app v2');
  h.ops.length = 0;
  return { ...h, vols, rec, now: () => fs.readFileSync(path.join(vols, 'app.txt'), 'utf8') };
}

/** Restart policies through the fake: each container starts at `start`; every change is logged in ops as `policy <name> <p>`. */
function withPolicies(h: { docker: FakeDocker; ops: string[] }, start: string) {
  const now = new Map<string, string>();
  Object.assign(h.docker, {
    restartPolicy: async (name: string) => now.get(name) ?? start,
    setRestartPolicy: async (name: string, p: string) => {
      now.set(name, p);
      h.ops.push(`policy ${name} ${p}`);
    },
  });
  return now;
}

/** Overwrites the backup's archive with bytes tar cannot read, so the load fails once it has begun. */
const corrupt = (rec: BackupRecord) => {
  // R07: the location of a folder backup is its manifest; the archives sit beside it.
  const mounts: unknown = Reflect.get(rec, 'mounts');
  const file: unknown = Array.isArray(mounts) ? Reflect.get(mounts[0] ?? {}, 'file') : undefined;
  fs.writeFileSync(typeof file === 'string' ? path.join(path.dirname(rec.location), file) : rec.location, 'not a tar archive');
};

describe('R05 round 5 P2-1: Restic snapshots are forgotten only by the prune, behind its hold check', () => {
  it('three manual backups of a held Restic stack forget nothing; the prune of an unheld one forgets exactly the dropped snapshots', async (t) => {
    const h = host(t, []);
    const restic = fakeRestic(t, h.dir);
    const vols = path.join(h.dir, 'vols');
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] })]);
    h.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(h.dir, 'repo'), defaultRetentionCount: 1 });
    h.db.updateStack('app', { retentionCount: 1 });
    hold(h.db, 'app', 'restore of backup x failed');
    for (const n of [1, 2, 3]) assert.ok(await h.mgr.createBackup(h.stack(), `3.2${n}`));
    assert.deepEqual(restic.calls().filter((c) => c.startsWith('restic forget')), [], 'a backup of a held stack forgot snapshots');
    assert.equal(h.db.listBackups('app').length, 3);

    h.db.setStackHold('app', null);
    await h.mgr.pruneRetention(h.stack());
    const forgets = restic.calls().filter((c) => c.startsWith('restic forget'));
    assert.equal(forgets.length, 1, forgets.join('\n'));
    assert.deepEqual(forgets[0]!.split(' ').slice(2).sort(), ['00000001', '00000002']);
    assert.deepEqual(h.db.listBackups('app').map((b) => b.location.split('#')[1]), ['00000003']);
  });

  it('r05 review P2-3: a failed forget keeps the records (error row in the work log), and the next prune forgets them', async (t) => {
    const h = host(t, []);
    const restic = fakeRestic(t, h.dir);
    const vols = path.join(h.dir, 'vols');
    write(path.join(vols, 'app.txt'), 'app v1');
    h.db.upsertDiscoveredContainers([makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: vols, destination: '/data' }] })]);
    h.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(h.dir, 'repo'), defaultRetentionCount: 1 });
    h.db.updateStack('app', { retentionCount: 1 });
    for (const n of [1, 2]) assert.ok(await h.mgr.createBackup(h.stack(), `3.2${n}`));
    fs.writeFileSync(path.join(h.dir, 'restic-forget-fails'), '');

    assert.equal(await h.mgr.pruneRetention(h.stack()), 0);
    assert.equal(h.db.listBackups('app').length, 2, 'the record went although its snapshot was not forgotten');
    assert.ok(
      h.db.listWorkLogs().some((w) => w.outcome === 'error' && /Restic forget .* failed/.test(w.summary) && /already locked/.test(w.details ?? '')),
      'the failed forget is not in the work log',
    );
    assert.equal(restic.calls().filter((c) => c.startsWith('restic prune')).length, 0, 'prune ran after a failed forget');

    fs.rmSync(path.join(h.dir, 'restic-forget-fails'));
    assert.equal(await h.mgr.pruneRetention(h.stack()), 1);
    assert.deepEqual(h.db.listBackups('app').map((b) => b.location.split('#')[1]), ['00000002']);
    assert.deepEqual(restic.calls().filter((c) => c.startsWith('restic forget')).map((c) => c.split(' ').slice(2)), [['00000001'], ['00000001']]);
    assert.equal(restic.calls().filter((c) => c.startsWith('restic prune')).length, 1);
  });

  it('r05 review P3: a pruned Restic record from before snapshot IDs gets a work-log line naming quietus:<stack>', async (t) => {
    const h = host(t, []);
    fakeRestic(t, h.dir);
    h.db.updateStack('app', { retentionCount: 1 });
    for (const [id, at] of [['old', '2026-01-01T00:00:00.000Z'], ['new', '2026-01-02T00:00:00.000Z']] as const) {
      h.db.addBackup({ id, stackName: 'app', driver: 'volume-tar', backend: 'restic', fromTag: '3.20', location: `restic://${path.join(h.dir, 'repo')}`, sizeBytes: 10, createdAt: at, verified: true });
    }
    assert.equal(await h.mgr.pruneRetention(h.stack()), 1);
    assert.ok(
      h.db.listWorkLogs().some((w) => /Restic snapshot is not forgotten/.test(w.summary) && /restic snapshots --tag quietus:app/.test(w.details ?? '')),
      'no work-log line for the legacy Restic record',
    );
  });
});

describe('R05 round 5 P2-2 and P2-3: the hold covers the restore from the first stop, restart policies included', () => {
  it('the hold is set before the first stop: a restore cut off there leaves the stack held, and the boot sweep does not queue it', async (t) => {
    const h = await backedUp(t);
    withPolicies(h, 'always');
    let release: (err: Error) => void = () => undefined;
    let atStop: unknown = 'not reached';
    Object.assign(h.docker, {
      containerLifecycle: (name: string, op: string) => {
        h.ops.push(`${op} ${name}`);
        atStop = h.db.getStack('app')?.hold ?? null;
        return new Promise((_res, rej) => (release = rej)); // Quietus is killed here: nothing after this runs
      },
    });
    h.db.updateStack('app', { failedUpdates: [{ serviceName: 'app', tag: '3.21', failedAt: '2026-01-02T00:00:00.000Z', message: INTERRUPTED }] });
    const restore = settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    for (let i = 0; i < 50 && atStop === 'not reached'; i++) await new Promise((r) => setTimeout(r, 20));
    const held = h.db.getStack('app')?.hold;
    assert.match(held?.reason ?? '', /restore of backup \w+ \(3\.20\) in progress/);
    assert.deepEqual(atStop, held, 'the hold was not in place at the first stop');
    assert.deepEqual(Reflect.get(held ?? {}, 'restartPolicies'), { app: 'always' });
    assert.deepEqual(h.ops, ['policy app no', 'stop app'], 'the restart policy was not set to no before the stop');
    // The next boot (a new updater on the same database) does not queue the stack while it is held.
    const updater = new StackUpdater(h.db, h.docker, h.mgr, path.join(h.dir, 'stacks'));
    assert.equal(updater.reportInterruptedUpdates(), 0);
    assert.deepEqual(h.db.listQueue(10), []);
    release(new Error('killed'));
    await restore;
  });

  it('r05 review P2-1: a container of the stack already stopped before the restore is pinned too (stopped `always` + corrupt archive)', async (t) => {
    const h = await backedUp(t, [{ ...makeContainer({ name: 'app-worker', stackName: 'app', serviceName: 'worker' }), state: 'exited' }]);
    withPolicies(h, 'always');
    corrupt(h.rec);
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.match(out.err ?? '', /on hold until an operator clears it/);
    // The worker was never running, so it is not stopped, but a Docker restart would start it: its policy is `no` too.
    assert.ok(h.ops.indexOf('policy app-worker no') !== -1 && h.ops.indexOf('policy app-worker no') < h.ops.indexOf('stop app'), h.ops.join(', '));
    assert.ok(!h.ops.includes('stop app-worker'), h.ops.join(', '));
    assert.deepEqual(Reflect.get(h.db.getStack('app')?.hold ?? {}, 'restartPolicies'), { app: 'always', 'app-worker': 'always' });
  });

  it('r05 review P3: restart policies that do not go back after a verified restore are said, not a failure', async (t) => {
    const h = await backedUp(t);
    withPolicies(h, 'always');
    Object.assign(h.docker, {
      setRestartPolicy: async (name: string, p: string) => {
        if (p !== 'no') throw new Error(`Error response from daemon: cannot update ${name}`);
        h.ops.push(`policy ${name} ${p}`);
      },
    });
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.equal(out.err, null);
    assert.equal(h.now(), 'app v1');
    assert.equal(h.db.getStack('app')?.hold ?? null, null);
    assert.ok(h.ops.includes('start app'), h.ops.join(', '));
    assert.ok(
      h.db.listWorkLogs().some((w) => /Restored and verified; restart policies not given back/.test(`${w.summary} ${w.details ?? ''}`)),
      'the work log does not say the policies were not given back',
    );
  });

  it('r05 review P3: clearing a hold whose container is gone ("No such container") has nothing to give back', async (t) => {
    const h = host(t, []);
    h.db.setStackHold('app', { reason: 'restore of backup x failed', since: '2026-01-02T00:00:00.000Z', restartPolicies: { 'app-gone': 'always' } });
    Object.assign(h.docker, {
      setRestartPolicy: async (name: string) => {
        throw new Error(`Error response from daemon: No such container: ${name}`);
      },
    });
    assert.deepEqual(await clearHold(h.db, h.docker, 'app'), []);
    assert.equal(h.db.getStack('app')?.hold ?? null, null);
  });

  it('a load that fails after the stop keeps the policies in the hold; a restore that works gives them back before it starts', async (t) => {
    const bad = await backedUp(t);
    withPolicies(bad, 'unless-stopped');
    corrupt(bad.rec);
    const out = await settle(bad.mgr.restoreBackup(bad.stack(), bad.rec.id));
    assert.match(out.err ?? '', /on hold until an operator clears it/);
    assert.deepEqual(bad.ops, ['policy app no', 'stop app']);
    assert.deepEqual(Reflect.get(bad.db.getStack('app')?.hold ?? {}, 'restartPolicies'), { app: 'unless-stopped' });

    const good = await backedUp(t);
    withPolicies(good, 'always');
    Object.assign(good.docker, {
      containerLifecycle: async (name: string, op: string) => {
        if (op === 'start' && good.db.getStack('app')?.hold) throw new Error(`refusing to start ${name}: held`);
        good.ops.push(`${op} ${name}`);
        return op;
      },
    });
    const ok = await settle(good.mgr.restoreBackup(good.stack(), good.rec.id));
    assert.equal(ok.err, null);
    assert.equal(good.now(), 'app v1');
    assert.equal(good.db.getStack('app')?.hold ?? null, null);
    assert.deepEqual(good.ops, ['policy app no', 'stop app', 'policy app always', 'start app']);
  });

  it('a stop that fails before anything stopped lifts the in-progress hold and gives the policy back', async (t) => {
    const h = await backedUp(t);
    withPolicies(h, 'always');
    Object.assign(h.docker, {
      containerLifecycle: async () => {
        throw new Error('daemon busy');
      },
    });
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.match(out.err ?? '', /daemon busy/);
    assert.equal(h.db.getStack('app')?.hold ?? null, null);
    assert.deepEqual(h.ops, ['policy app no', 'policy app always']);
    assert.equal(h.now(), 'app v2');
  });
});

describe('R05 round 5 P2-3: a failed rollback pins what the stack stop left stopped', () => {
  it('every stopped container of the stack gets restart policy no, its old one kept in the hold', async (t) => {
    const dir = tmpDir(t, 'quietus-r05r5-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'pg', 'services:\n  db:\n    image: postgres:16\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16', currentTag: '16', composeFile: composePath })]);
    db.updateStack('pg', {
      tier: 'auto-minor',
      tags: ['window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: { serviceName: 'db', containerName: 'pg-db', currentTag: '16', newTag: '16.1', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    const policyCalls: string[] = [];
    const docker = new FakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => new Map(),
      composeUp: async () => 'up',
      composeStop: async () => 'stopped',
      listContainers: async () => [{ ...makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db' }), state: 'exited', health: 'unhealthy' }],
    });
    Object.assign(docker, {
      restartPolicy: async () => 'always',
      setRestartPolicy: async (n: string, p: string) => void policyCalls.push(`${n} ${p}`),
    });
    class Recorded extends BackupManager {
      override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
        const b: BackupRecord = { id: 'pgdump01', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '16', location: '', sizeBytes: 1, createdAt: '', verified: true, target: { service: 'db', container: 'pg-db' } };
        db.addBackup(b);
        return b;
      }
    }
    const updater = new StackUpdater(db, docker, new Recorded(db, docker, path.join(dir, 'backups')), stacksDir);
    Object.assign(updater, { escalate: async () => undefined });
    await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0));
    const held = db.getStack('pg')?.hold;
    assert.match(held?.reason ?? '', /Rollback of db after failed update to 16\.1 FAILED/);
    assert.deepEqual(Reflect.get(held ?? {}, 'restartPolicies'), { 'pg-db': 'always' });
    assert.deepEqual(policyCalls, ['pg-db no']);
  });
});

describe('R05 round 5 P2-4: a read-only reader above the folder is let through only when named in Settings', () => {
  it('an unlisted monitor mounting / read-only refuses, and the refusal names the setting that allows it', async (t) => {
    const h = await backedUp(t, [makeContainer({ name: 'monitor', mounts: [{ type: 'bind', source: '/', destination: '/rootfs', readOnly: true }] })]);
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.match(out.err ?? '', /monitor .*also mounts \/ at \/rootfs read-only, a folder above it/);
    assert.ok((out.err ?? '').includes('to allow it, add monitor to Settings → Backups & Retention → Allowed read-only readers'), out.err ?? '');
    assert.deepEqual(h.ops, []);
    assert.equal(h.now(), 'app v2');
  });

  it('a listed reader that fails the shape (read-write /) still refuses, with no hint', async (t) => {
    const h = await backedUp(t, [makeContainer({ name: 'monitor', mounts: [{ type: 'bind', source: '/', destination: '/rootfs' }] })]);
    h.db.updateSettings({ restoreAllowedReaders: ['monitor'] });
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.match(out.err ?? '', /monitor .*also mounts \/ at \/rootfs, a folder above it/);
    assert.doesNotMatch(out.err ?? '', /to allow it/);
    assert.deepEqual(h.ops, []);
  });
});

describe('R05 round 5 P2-5: the neighbour check resolves symlinks where Quietus sees the host path', () => {
  it("another stack's read-write bind of a symlink to the folder refuses; nothing is stopped", async (t) => {
    const g = await backedUp(t, []);
    // The other stack binds <tmp>/link, a symlink to the app's folder.
    const glink = path.join(g.dir, 'link');
    fs.symlinkSync(g.vols, glink);
    g.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: g.vols, destination: '/data' }] }),
      makeContainer({ name: 'other', stackName: 'other', mounts: [{ type: 'bind', source: glink, destination: '/srv' }] }),
    ]);
    const out = await settle(g.mgr.restoreBackup(g.stack(), g.rec.id));
    assert.match(out.err ?? '', /other \(stack other\) also mounts .*link at \/srv, the same folder/);
    assert.deepEqual(g.ops, []);
    assert.equal(g.now(), 'app v2');
  });

  it('a bind source through a symlink Quietus cannot resolve (a loop) at the folder refuses', async (t) => {
    const g = await backedUp(t, []);
    // C05 round 3 P2-2: a dangling link now resolves (its missing target is appended as text); a loop cannot.
    const loop = path.join(g.vols, 'loop');
    fs.symlinkSync(loop, loop);
    g.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: g.vols, destination: '/data' }] }),
      makeContainer({ name: 'other', stackName: 'other', mounts: [{ type: 'bind', source: path.join(loop, 'x'), destination: '/srv' }] }),
    ]);
    const out = await settle(g.mgr.restoreBackup(g.stack(), g.rec.id));
    assert.match(out.err ?? '', /other \(stack other\) mounts .*loop\/x, which passes through a symlink Quietus cannot resolve/);
    assert.deepEqual(g.ops, []);
  });

  it('C05 round 5 P3(2): a dangling link whose target sits under the restored folder refuses; nothing is stopped', async (t) => {
    const g = await backedUp(t, []);
    const dl = path.join(g.dir, 'dl');
    fs.symlinkSync(path.join(g.vols, 'sub', 'nothere'), dl);
    g.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: g.vols, destination: '/data' }] }),
      makeContainer({ name: 'other', stackName: 'other', mounts: [{ type: 'bind', source: dl, destination: '/srv' }] }),
    ]);
    const out = await settle(g.mgr.restoreBackup(g.stack(), g.rec.id));
    assert.match(out.err ?? '', /other \(stack other\) also mounts .*dl at \/srv, a folder inside it/);
    assert.deepEqual(g.ops, []);
    assert.equal(g.now(), 'app v2');
  });

  it('C05 round 3 P2-2 (closes R05 P2-4): an unrelated bind through a symlink loop does not block the restore', async (t) => {
    const g = await backedUp(t, []);
    const loop = path.join(g.dir, 'elsewhere', 'loop');
    fs.mkdirSync(path.dirname(loop));
    fs.symlinkSync(loop, loop);
    g.db.upsertDiscoveredContainers([
      makeContainer({ name: 'app', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: g.vols, destination: '/data' }] }),
      makeContainer({ name: 'other', stackName: 'other', mounts: [{ type: 'bind', source: path.join(loop, 'x'), destination: '/srv' }] }),
    ]);
    const out = await settle(g.mgr.restoreBackup(g.stack(), g.rec.id));
    assert.equal(out.err, null);
    assert.equal(g.now(), 'app v1');
  });
});

describe('R05 round 5 P3: what a failed restore says', () => {
  it('a failed restore names the read-only readers it left running, in the error and in the hold', async (t) => {
    const h = await backedUp(t, [makeContainer({ name: 'monitor', mounts: [{ type: 'bind', source: '/', destination: '/rootfs', readOnly: true }] })]);
    h.db.updateSettings({ restoreAllowedReaders: ['monitor'] });
    corrupt(h.rec);
    const out = await settle(h.mgr.restoreBackup(h.stack(), h.rec.id));
    assert.match(out.err ?? '', /read-only above the folder .*monitor \(\/\)/);
    assert.match(h.db.getStack('app')?.hold?.reason ?? '', /read-only above the folder .*monitor \(\/\)/);
  });

  it('a database that fails to stop after its load failed adds that to the reason', async (t) => {
    const dir = tmpDir(t, 'quietus-r05r5-');
    fakeDockerBin(t, dir);
    process.env.FAKE_DOCKER_EXIT = '3';
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'pg-db', stackName: 'pg', serviceName: 'db', image: 'postgres:16', envHints: { POSTGRES_USER: 'app' } }),
      makeContainer({ name: 'pg-app', stackName: 'pg', serviceName: 'app', image: 'example/app:1' }),
    ]);
    const sql = path.join(dir, 'dump.sql');
    fs.writeFileSync(sql, 'CREATE DATABASE app;\n');
    db.addBackup({ id: 'pgb00001', stackName: 'pg', driver: 'postgres', backend: 'zstd', fromTag: '1', location: sql, sizeBytes: 50, createdAt: '2026-01-01T00:00:00Z', verified: true });
    const docker = new FakeDocker({
      listContainers: async () => db.getStack('pg')?.containers ?? [],
      containerLifecycle: async (n, op) => {
        if (n === 'pg-db') throw new Error('daemon gone');
        return op;
      },
      selfImage: async () => null,
    });
    const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
    const out = await settle(mgr.restoreBackup(db.getStack('pg')!, 'pgb00001'));
    assert.match(out.err ?? '', /stopping pg-db failed: daemon gone/);
    assert.match(db.getStack('pg')?.hold?.reason ?? '', /stopping pg-db failed: daemon gone/);
  });
});
