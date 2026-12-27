import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { type DockerApi, DockerClient } from '../src/server/docker.js';
import { protectedChange } from '../src/server/guard.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R07 round 3. Written to load on the code before the fix: new methods and options are reached through Reflect or
// HTTP, and overrides are plain objects, so that code fails each test by assertion, not by a missing symbol.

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

/** Stack `app`: web (bind /data) and cache (bind /cache), each holding one file. */
function setup(t: TestContext, over: Partial<DockerApi> = {}) {
  const dir = tmpDir(t, 'quietus-r07r3-');
  const data = path.join(dir, 'data');
  const cache = path.join(dir, 'cache');
  write(path.join(data, 'app.txt'), 'data v1');
  write(path.join(cache, 'c.txt'), 'cache v1');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', mounts: [{ type: 'bind', source: data, destination: '/data' }] }),
    makeContainer({ name: 'app-cache', stackName: 'app', serviceName: 'cache', mounts: [{ type: 'bind', source: cache, destination: '/cache' }] }),
  ]);
  const ops: string[] = [];
  const docker = new FakeDocker({
    listContainers: async () => db.listStacks().flatMap((s) => s.containers),
    containerLifecycle: async (name: string, op: 'start' | 'stop' | 'restart') => {
      ops.push(`${op} ${name}`);
      return op;
    },
    ...over,
  });
  const mgr = new BackupManager(db, docker, path.join(dir, 'backups'));
  mgr.freeBytes = () => 1000 * GB;
  return { dir, db, docker, mgr, ops, data, cache, stack: () => db.getStack('app')! };
}

/** Quietus on the host (no container, no own image): the reader runs its script on the host path itself. */
function hostClient() {
  const client = Object.assign(new DockerClient('/nonexistent.sock', () => []), { selfImage: async () => null });
  Reflect.set(client, 'inContainer', false);
  return client;
}

const measure = (client: DockerClient, mount: { type: string; source: string }, opts?: { nestedOnly?: boolean }) =>
  settle(Reflect.apply(client.measureMount, client, [mount, 5000, opts]) as ReturnType<DockerClient['measureMount']>);

describe('R07 round 3 P1-1: a folder holding another file system', () => {
  it('the reader names the mount below the folder (host fallback, a real sh over /proc/self/mountinfo)', async (t) => {
    const client = hostClient();
    // `/` always holds mounts below it (/proc at least), in any sandbox.
    const root = await measure(client, { type: 'bind', source: '/' }, { nestedOnly: true });
    assert.equal(root.err, null);
    const nested: unknown = root.v ? Reflect.get(root.v, 'nested') : undefined;
    assert.equal(typeof nested, 'string', `no mount found below /: ${JSON.stringify(root.v)}`);
    assert.match(String(nested), /^\/[^/]/);
    // A plain folder holds none, and is measured as before.
    const dir = tmpDir(t, 'quietus-r07r3-');
    write(path.join(dir, 'a.txt'), 'x');
    const plain = await measure(client, { type: 'bind', source: dir });
    assert.equal(plain.err, null);
    assert.equal(plain.v?.kind, 'dir');
    assert.equal(plain.v ? Reflect.get(plain.v, 'nested') : 'no result', undefined);
  });

  it('the backup refuses, naming the inner path and the tag, before anything is copied', async (t) => {
    const seen = { kind: 'dir' as const, bytes: 0, empty: false, nested: '/inner' };
    const plain = { kind: 'dir' as const, bytes: 1024, empty: false };
    const h = setup(t, { measureMount: async (m: { source: string }) => (m.source.endsWith('data') ? seen : plain) });
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.equal(
      out.err,
      'Backup of app refused before anything was copied: web /data holds another filesystem at /data/inner; Quietus cannot restore that. ' +
        'Tag the folder backup:skip=/data or move the inner one to its own mount.',
    );
    assert.equal(h.docker.called().includes('archiveMount'), false);
    assert.deepEqual(h.db.listBackups('app'), []);
  });

  it('the restore refuses before anything is stopped when a mount appeared inside the folder since the backup', async (t) => {
    let inner = false;
    const seen = { kind: 'dir' as const, bytes: 0, empty: false, nested: '/inner' };
    const h = setup(t, {
      measureMount: async (m: { source: string }, _ms: number, opts?: { nestedOnly?: boolean }) => {
        if (inner && opts?.nestedOnly && m.source.endsWith('data')) return seen;
        return { kind: 'dir' as const, bytes: 1024, empty: false };
      },
    });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    inner = true;
    fs.writeFileSync(path.join(h.data, 'app.txt'), 'data v2');
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /Refusing to empty \/data of app-web: it holds another filesystem at \/data\/inner; Quietus cannot restore that/);
    assert.deepEqual(h.ops, [], 'something was stopped');
    assert.equal(fs.readFileSync(path.join(h.data, 'app.txt'), 'utf8'), 'data v2', 'the folder was touched');
    assert.equal(h.db.getStack('app')?.hold ?? null, null);
  });
});

describe('R07 round 3 P2-1: host fallback, a missing source', () => {
  it('is an error ("missing or unreadable"), never "not a folder"', async () => {
    const out = await measure(hostClient(), { type: 'bind', source: '/nonexistent-quietus-r07r3/data' });
    assert.match(out.err ?? '', /nonexistent-quietus-r07r3\/data is missing or unreadable/);
  });

  it('a backup with a limit set refuses it, and does not pass with the folder listed as not a folder', async (t) => {
    const client = hostClient();
    const h = setup(t, { measureMount: (...a: Parameters<DockerApi['measureMount']>) => Reflect.apply(client.measureMount, client, a) as ReturnType<DockerApi['measureMount']> });
    fs.rmSync(path.join(h.cache, 'c.txt'));
    fs.rmdirSync(h.cache);
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /cache \/cache .*could not be measured \(.*missing or unreadable\)/);
    assert.deepEqual(h.db.listBackups('app'), []);
  });
});

describe('R07 round 3 P2-2: a restore with a failed give-back, then a failed start', () => {
  it('keeps the original policy of the container whose give-back failed, and the reason says so', async (t) => {
    const policy: Record<string, string> = { 'app-web': 'always', 'app-cache': 'unless-stopped' };
    let restored = false;
    const h = setup(t, {
      restartPolicy: async (name: string) => policy[name] ?? 'no',
      setRestartPolicy: async (name: string, p: string) => {
        if (restored && name === 'app-web' && p !== 'no') throw new Error('daemon said no');
        policy[name] = p;
      },
      containerLifecycle: async (name: string, op: 'start' | 'stop' | 'restart') => {
        if (op === 'start' && name === 'app-cache') throw new Error('start failed');
        return op;
      },
    });
    const rec = await h.mgr.createBackup(h.stack(), '1.0');
    assert.ok(rec);
    restored = true;
    const out = await settle(h.mgr.restoreBackup(h.stack(), rec.id));
    assert.match(out.err ?? '', /start failed/);
    const hold = h.db.getStack('app')?.hold;
    assert.ok(hold, 'not held');
    assert.deepEqual(hold.restartPolicies, { 'app-web': 'always', 'app-cache': 'unless-stopped' });
    assert.match(hold.reason, /restart policies not given back \(set them by hand\): app-web \(always\): daemon said no/);
    assert.match(out.err ?? '', /restart policies not given back/);
  });
});

describe('R07 round 3 P3-1: free space between archives', () => {
  it('a disk that fills during the backup stops it before the next archive; nothing is recorded', async (t) => {
    const h = setup(t);
    let calls = 0;
    h.mgr.freeBytes = () => (calls++ === 0 ? 1000 * GB : 1024);
    const out = await settle(h.mgr.createBackup(h.stack(), '1.0'));
    assert.match(out.err ?? '', /Backup of app stopped after 1 of 2 folders/);
    assert.deepEqual(h.db.listBackups('app'), []);
    assert.deepEqual(fs.existsSync(path.join(h.dir, 'backups', 'app')) ? fs.readdirSync(path.join(h.dir, 'backups', 'app')) : [], []);
  });
});

/** A fake `restic` first on PATH: logs every call; `backup` gives 00000001, ...; `forget` fails; `snapshots` prints $FAKE_SNAPSHOTS. */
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
      '  snapshots) printf "%s\\n" "${FAKE_SNAPSHOTS:-[]}" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const saved = { PATH: process.env.PATH, RESTIC_PASSWORD: process.env.RESTIC_PASSWORD, FAKE_SNAPSHOTS: process.env.FAKE_SNAPSHOTS };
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

describe('R07 round 3 P3-2: a forget Quietus gave up on', () => {
  it('a record whose snapshot was forgotten by hand since is dropped at a prune, looked for at most once a day (round 4 P3-3)', async (t) => {
    const h = setup(t);
    const restic = fakeRestic(t, h.dir);
    let clock = Date.parse('2026-06-01T00:00:00Z');
    Reflect.set(h.mgr, 'now', () => clock);
    process.env.FAKE_SNAPSHOTS = '[{"id":"x"}]';
    h.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(h.dir, 'repo') });
    h.db.updateStack('app', { retentionCount: 1 });
    for (const n of [1, 2]) assert.ok(await h.mgr.createBackup(h.stack(), `1.${n}`));
    for (let i = 0; i < 6; i++) await h.mgr.pruneRetention(h.stack());
    assert.equal(h.db.listBackups('app').length, 2, 'the gave-up record is kept while its snapshot is listed');
    const looks = () => restic.calls().filter((c) => c.startsWith('restic snapshots') && !c.includes('--tag')).length; // --tag: the daily unlisted-snapshot sweep
    const before = looks();
    process.env.FAKE_SNAPSHOTS = '[]';
    clock += 60 * 60_000;
    assert.equal(await h.mgr.pruneRetention(h.stack()), 0, 'looked again within the day');
    assert.equal(looks(), before, 'restic snapshots ran again within the day');
    clock += 24 * 60 * 60_000;
    assert.equal(await h.mgr.pruneRetention(h.stack()), 1);
    assert.equal(looks(), before + 1);
    assert.deepEqual(h.db.listBackups('app').map((b) => b.location.slice(-8)), ['00000002']);
  });

  it('Retry forget on a record whose snapshot was forgotten by hand drops the record now, with no forget', async (t) => {
    const dir = tmpDir(t, 'quietus-r07r4-');
    const restic = fakeRestic(t, dir);
    process.env.FAKE_SNAPSHOTS = '[]';
    const r = await appRig(t, dir);
    r.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(dir, 'repo') });
    r.db.updateStack('demo', { retentionCount: 1 });
    const rec = (id: string, at: string) => ({ id, stackName: 'demo', driver: 'volume-tar' as const, backend: 'restic' as const, fromTag: '1', location: `restic://${path.join(dir, 'repo')}#${id}`, sizeBytes: 1, createdAt: at, verified: true });
    r.db.addBackup(rec('00000002', '2026-01-02T00:00:00.000Z'));
    r.db.addBackup(rec('00000001', '2026-01-01T00:00:00.000Z'));
    for (let i = 0; i < 5; i++) r.db.countForgetFailure('00000001');
    const res = await r.ui('POST', '/api/stacks/demo/backups/00000001/forget-retry');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, removed: 1 });
    assert.deepEqual(r.db.listBackups('demo').map((b) => b.id), ['00000002']);
    assert.equal(restic.calls().filter((c) => c.startsWith('restic forget')).length, 0);
  });

  it('Retry forget (the backup row) sets the count back and tries again now', async (t) => {
    const dir = tmpDir(t, 'quietus-r07r3-');
    const restic = fakeRestic(t, dir);
    process.env.FAKE_SNAPSHOTS = '[{"id":"x"}]';
    const r = await appRig(t, dir);
    r.db.updateSettings({ backupBackend: 'restic', resticRepo: path.join(dir, 'repo') });
    r.db.updateStack('demo', { retentionCount: 1 });
    const rec = (id: string, at: string) => ({ id, stackName: 'demo', driver: 'volume-tar' as const, backend: 'restic' as const, fromTag: '1', location: `restic://${path.join(dir, 'repo')}#${id}`, sizeBytes: 1, createdAt: at, verified: true });
    r.db.addBackup(rec('00000002', '2026-01-02T00:00:00.000Z'));
    r.db.addBackup(rec('00000001', '2026-01-01T00:00:00.000Z'));
    for (let i = 0; i < 5; i++) r.db.countForgetFailure('00000001');
    const before = restic.calls().filter((c) => c.startsWith('restic forget')).length;
    const res = await r.ui('POST', '/api/stacks/demo/backups/00000001/forget-retry');
    assert.equal(res.status, 200);
    assert.equal(restic.calls().filter((c) => c.startsWith('restic forget')).length, before + 1);
    assert.equal(r.db.listBackups('demo').find((b) => b.id === '00000001')?.forgetFailures, 1, 'the count was not set back');
    assert.equal((await r.ui('POST', '/api/stacks/demo/backups/nope/forget-retry')).status, 404);
  });
});

describe('R07 round 3 P3-3: the upgrade note', () => {
  it('is not written on a fresh install with no backups', (t) => {
    const h = setup(t);
    const note: unknown = Reflect.get(h.mgr, 'noteEveryMountOnce');
    assert.equal(typeof note, 'function');
    if (typeof note === 'function') note.call(h.mgr);
    assert.deepEqual(h.db.listWorkLogs().filter((w) => /every writable folder/.test(w.summary)), []);
  });
});

describe('R07 round 3 P3-6: the helper image', () => {
  it('is the image ID Quietus runs (.Image), not the name it was started from (Config.Image)', async () => {
    const client = Object.assign(new DockerClient('/nonexistent.sock', () => []), {
      inspectContainer: async () => ({ Id: 'me', Name: '/quietus', Image: 'sha256:0123abcd', Config: { Image: 'quietus:moved-tag' } }),
    });
    assert.equal(await (Reflect.apply(client.selfImage, client, ['me']) as Promise<string | null>), 'sha256:0123abcd');
  });
});

describe('R07 round 3 P1-2: backup:skip= tags on a protected stack', () => {
  const vault = { name: 'vault', tags: ['protected', 'backup:skip=/data'] };

  it('protectedChange: a change to the set is guarded; the same set in another order is not', () => {
    const cur = makeStack(vault);
    assert.equal(protectedChange(cur, { tags: ['protected', 'backup:skip=/data', 'backup:skip=/cache'] }), 'file-write');
    assert.equal(protectedChange(cur, { tags: ['protected'] }), 'file-write');
    assert.equal(protectedChange(cur, { tags: ['backup:skip=/data', 'protected', 'web'] }), null);
  });

  it('every tag writer: UI needs the typed name, the operator key never (even full-access), bulk and import keep them', async (t) => {
    const r = await appRig(t, tmpDir(t, 'quietus-r07r3-'));
    r.db.updateStack('demo', { tags: vault.tags });
    const add = ['protected', 'backup:skip=/data', 'backup:skip=/cache'];
    assert.equal((await r.ui('PATCH', '/api/stacks/demo', { tags: add })).status, 409);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/demo', { tags: add })).status, 403);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/demo', { tags: ['backup:skip=/data', 'protected', 'web'] })).status, 200, 'other tags still change');
    assert.deepEqual(r.db.getStack('demo')?.tags, ['backup:skip=/data', 'protected', 'web']);
    const bulk = await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['demo'], addTags: ['backup:skip=/cache', 'blue'], removeTags: ['backup:skip=/data'] });
    assert.equal(bulk.status, 200);
    assert.deepEqual([...(r.db.getStack('demo')?.tags ?? [])].sort(), ['backup:skip=/data', 'blue', 'protected', 'web']);
    const skipped = ((await bulk.json()) as { skipped?: Array<{ name: string; reason: string }> }).skipped ?? [];
    assert.ok(skipped.some((s) => s.name === 'demo' && /backup:skip=/.test(s.reason)), JSON.stringify(skipped));
    const imp = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'demo', tags: ['protected', 'backup:skip=/cache'] }] });
    assert.equal(imp.status, 200);
    assert.deepEqual([...(r.db.getStack('demo')?.tags ?? [])].sort(), ['backup:skip=/data', 'protected']);
    assert.equal((await r.ui('PATCH', '/api/stacks/demo', { tags: add, confirmName: 'demo' })).status, 200);
    assert.deepEqual(r.db.getStack('demo')?.tags, add);
  });
});

/** The whole app over stack `demo` (on disk), with an admin session and a full-access operator key. */
async function appRig(t: TestContext, dir: string) {
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'demo', 'services:\n  web:\n    image: nginx:1.25.0\n');
  const web: ContainerRecord = makeContainer({ name: 'demo-web', stackName: 'demo', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: composePath });
  const docker = new FakeDocker({ listContainers: async () => [web] });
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
  db.upsertDiscoveredContainers([web]);
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const { app } = createApp({ cfg, db, docker, backups, updater, events, locks: new OperationLockManager(), idempotency: new IdempotencyCache(), worker, monitor });
  const { rawKey } = db.createOperatorApiKey({ name: 'r07r3', scope: 'full-access', allowEnvAccess: false });
  const session = { Cookie: `quietus_session=${db.createSession('admin')}` };
  const send = (method: string, url: string, auth: Record<string, string>, body?: unknown) =>
    app.request(url, { method, headers: { 'Content-Type': 'application/json', ...auth }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return {
    db,
    ui: (method: string, url: string, body?: unknown) => send(method, url, session, body),
    operator: (method: string, url: string, body?: unknown) => send(method, url, { Authorization: `Bearer ${rawKey}` }, body),
  };
}
