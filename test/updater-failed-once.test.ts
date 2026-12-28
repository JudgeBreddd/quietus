import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { loadConfig, type RuntimeConfig } from '../src/server/config.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { parseWatcherPayload } from '../src/server/watchers.js';
import { DOWNLOAD_RETRY_HOURS, INTERRUPTED, INTERRUPTED_REPORTED, isFailedUpdate, isPassingDownloadError } from '../src/shared/failed-update.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-r02-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
// Real digest shapes: since C03 an update with a digest pins it, and a malformed digest is refused before anything runs.
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

/** Real retention pruning over the real DB; createBackup only records a row, so the count is what the disk would hold. */
class CountingBackups extends BackupManager {
  /** Updates tried: every try asks Compose to validate once. */
  tries = 0;
  made = 0;
  constructor(
    private readonly store: QuietusDB,
    docker: UnlockedFakeDocker,
    backupsDir: string,
  ) {
    super(store, docker, backupsDir);
  }
  override async createBackup(stack: StackRecord, fromTag: string): Promise<BackupRecord | null> {
    this.made += 1;
    const record: BackupRecord = {
      id: `b${this.made}`,
      stackName: stack.name,
      driver: 'none',
      backend: 'zstd',
      fromTag,
      location: path.join(root, 'elsewhere', `b${this.made}`),
      sizeBytes: 0,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, this.made)).toISOString(),
      verified: false,
    };
    this.store.addBackup(record);
    return record;
  }
}

/**
 * An auto-all stack (services web and worker) with a pending update of web to `tag`, retention 1, and Docker whose
 * `compose config` always fails. Both run one image, so an update moves both (0.2.2), unless `workerImage` is another. `escalationCalls` counts every enqueue (the queue itself folds repeats into one item).
 */
function setup(tag = '2.0.0', digest?: string, workerImage = 'example/app:1.0.0') {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', `services:\n  web:\n    image: example/app:1.0.0\n  worker:\n    image: ${workerImage}\n`);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile: composePath }),
    makeContainer({ id: 'w1', name: 'app-worker', stackName: 'app', serviceName: 'worker', image: workerImage, currentTag: '1.0.0', composeFile: composePath }),
  ]);
  db.updateStack('app', { tier: 'auto-all', retentionCount: 1, pendingUpdate: pending(tag, digest) });
  const escalationCalls: string[] = [];
  const enqueue = db.enqueue.bind(db);
  db.enqueue = (input) => {
    escalationCalls.push(input.summary);
    return enqueue(input);
  };
  const docker: UnlockedFakeDocker = new UnlockedFakeDocker({ composeConfigValidate: async () => ((backups.tries += 1), { ok: false, error: 'forced failure' }) });
  const backups: CountingBackups = new CountingBackups(db, docker, path.join(dir, 'backups'));
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const escalations = () => db.listQueue().filter((q) => q.stackName === 'app');
  return { dir, stacksDir, db, docker, backups, locks, updater, escalations, escalationCalls };
}

function pending(newTag: string, digest?: string, serviceName = 'web'): NonNullable<StackRecord['pendingUpdate']> {
  return {
    serviceName,
    containerName: serviceName === 'web' ? 'app' : `app-${serviceName}`,
    currentTag: '1.0.0',
    newTag,
    semverDiff: 'major',
    watcher: 'diun',
    detectedAt: new Date().toISOString(),
    ...(digest ? { digest } : {}),
  };
}

/** Docker on which every update succeeds: config valid, pull ok, up ok, the service healthy. */
function healthyDocker(db: QuietusDB) {
  return new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    composeUp: async () => 'up',
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
}

const failedOf = (db: QuietusDB, service = 'web') => db.getStack('app')?.failedUpdates?.find((f) => f.serviceName === service);

describe('A failed automatic update is tried once (R02)', () => {
  it('two scheduler ticks with an always-failing update: one attempt, one escalation, backups within retention', async () => {
    const { db, backups, updater, escalations, escalationCalls } = setup();
    // Two backups on disk, one over the retention of 1: the failure prunes.
    for (let i = 0; i < 2; i++) await backups.createBackup(db.getStack('app')!, '1.0.0');
    await updater.runDueWindowedUpdates();
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 1, 'executeUpdate ran more than once');
    // One escalation call for 2.0.0 (the queue folds repeats, so count the calls, not the items).
    assert.deepEqual(
      escalationCalls.map((sum) => sum.match(/-> (\S+) failed/)?.[1]),
      ['2.0.0'],
    );
    assert.match(escalationCalls[0] ?? '', /Quietus will not try 2\.0\.0 again on its own/);
    assert.equal(escalations().length, 1);
    assert.ok(db.listBackups('app').length <= 1, `backups kept: ${db.listBackups('app').length}, retention 1`);
    assert.equal(failedOf(db)?.tag, '2.0.0');
  });

  it('a newer tag after a failed one is attempted', async () => {
    const { db, backups, updater, escalations } = setup();
    await updater.runDueWindowedUpdates();
    db.updateStack('app', { pendingUpdate: pending('2.0.1') });
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 2);
    // The open escalation from 2.0.0 absorbs this one: enqueue keeps one active item per stack and kind.
    assert.equal(escalations().length, 1);
    assert.equal(failedOf(db)?.tag, '2.0.1');
  });

  it('0.2.2: a failed try whose log asks for a manual move is recorded so, and a newer version is not tried', async () => {
    const { db, backups, stacksDir, locks, escalationCalls } = setup();
    db.updateStack('app', { tags: ['blue-green'], startupGraceSec: 1 });
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ((backups.tries += 1), { ok: true }),
      pullImage: async () => 'pulled',
      composeUp: async () => 'up',
      serviceShape: async () => new Map(),
      listContainers: async () => (db.getStack('app')?.containers ?? []).map((c) => ({ ...c, state: 'exited' as const, exitCode: 1 })),
      getContainerLogs: async () => 'starting\nError: SQLite is no longer supported\nbye',
    });
    const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
    await updater.runDueWindowedUpdates();
    assert.equal(failedOf(db)?.manualMove, 'Error: SQLite is no longer supported');
    assert.match(escalationCalls[0] ?? '', /It needs a manual move first: Error: SQLite is no longer supported/);
    const tries = backups.tries;
    db.updateStack('app', { pendingUpdate: pending('2.0.1') });
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, tries, 'a newer version was tried');
  });

  it('0.2.2: an update reads the ports of the running version first and waits for one of them', async () => {
    const { db, backups, stacksDir, locks } = setup('2.0.0', undefined, 'example/worker:1.0.0');
    db.updateStack('app', { tags: ['blue-green'], startupGraceSec: 1 });
    let up = false;
    let looks = 0;
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      composeUp: async () => ((up = true), 'up'),
      serviceShape: async () => new Map(),
      listContainers: async () => (db.getStack('app')?.containers ?? []).map((c) => ({ ...c, state: 'running' as const, health: 'none' })),
      listeningPorts: async () => (!up || ++looks > 1 ? [80] : []),
    });
    await new StackUpdater(db, docker, backups, stacksDir, undefined, locks).runDueWindowedUpdates();
    assert.equal(looks, 2, 'the first look found the port closed, the second open');
    assert.equal(failedOf(db), undefined);
  });

  it('a tick while the stack lock is held neither runs nor drops the pending update', async () => {
    const { db, docker, locks, updater } = setup();
    let ranInside = -1;
    await locks.withStackLock('app', 'manual-update', async () => {
      ranInside = await updater.runDueWindowedUpdates();
    });
    assert.equal(ranInside, 0);
    assert.deepEqual(docker.called(), []);
    assert.equal(db.getStack('app')?.pendingUpdate?.newTag, '2.0.0');
    assert.deepEqual(db.getStack('app')?.failedUpdates ?? [], []);
  });

  it('GET /api/stacks carries the failed tag for the UI, and a successful manual update clears it', async () => {
    const { dir, stacksDir, db, docker, backups, locks, updater } = setup();
    await updater.runDueWindowedUpdates();
    const cfg: RuntimeConfig = {
      port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
    };
    db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
    const events = new EventHub();
    const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
    const { app } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
    const res = await app.request('/api/stacks', { headers: { Cookie: `quietus_session=${db.createSession('admin')}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { stacks: StackRecord[] };
    const failed = body.stacks.find((st) => st.name === 'app')?.failedUpdates?.find((f) => f.serviceName === 'web');
    assert.equal(failed?.tag, '2.0.0');
    assert.equal(failed?.serviceName, 'web');
    assert.ok(failed?.failedAt && !Number.isNaN(Date.parse(failed.failedAt)));

    // A manual update that succeeds clears the record (blue-green skips the backup; the fake reports the service healthy).
    db.updateStack('app', { tags: ['blue-green'], startupGraceSec: 1 });
    const ok = new StackUpdater(db, healthyDocker(db), backups, stacksDir, undefined, locks);
    const done = await ok.executeUpdate(db.getStack('app')!, 'web', '2.0.0');
    assert.equal(done.ok, true, done.message);
    assert.equal(failedOf(db), undefined);
  });

  it('P1: a failed floating tag blocks that digest only; a new image under the same tag is tried', async () => {
    const { db, backups, updater } = setup('latest', DIGEST_A);
    await updater.runDueWindowedUpdates();
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 1, 'the same digest was tried again');
    db.updateStack('app', { pendingUpdate: pending('latest', DIGEST_B) });
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 2, 'a new digest under the failed tag was not tried');
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 2, 'the new digest was tried twice');
    assert.equal(failedOf(db)?.digest, DIGEST_B);
  });

  it('r02b P3: a failure recorded without a digest blocks only a target without one; a digest-carrying image is tried', async () => {
    const { db, backups, updater } = setup('latest');
    await updater.runDueWindowedUpdates();
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 1, 'the same tag with no digest was tried again');
    db.updateStack('app', { pendingUpdate: pending('latest', DIGEST_B) });
    await updater.runDueWindowedUpdates();
    assert.equal(backups.tries, 2, 'an image with a known digest was blocked by a record that has none');
    assert.equal(failedOf(db)?.digest, DIGEST_B);
  });

  it('a target without a digest still matches a record that has one (the tag alone decides from that side)', () => {
    const stack = { failedUpdates: [{ serviceName: 'web', tag: 'latest', digest: 'sha256:aaa', failedAt: '2026-01-01T00:00:00Z', message: 'x' }] };
    assert.equal(isFailedUpdate(stack, { serviceName: 'web', tag: 'latest' }), true);
    assert.equal(isFailedUpdate(stack, { serviceName: 'web', tag: 'latest', digest: 'sha256:aaa' }), true);
    assert.equal(isFailedUpdate(stack, { serviceName: 'web', tag: 'latest', digest: 'sha256:bbb' }), false);
    const noDigest = { failedUpdates: [{ serviceName: 'web', tag: 'latest', failedAt: '2026-01-01T00:00:00Z', message: 'x' }] };
    assert.equal(isFailedUpdate(noDigest, { serviceName: 'web', tag: 'latest', digest: 'sha256:bbb' }), false);
    assert.equal(isFailedUpdate(noDigest, { serviceName: 'web', tag: 'latest' }), true);
  });

  it('P1: WUD and Diun payloads carry the digest into the event (field names from WUD 9.10 and Diun 4.34)', () => {
    const wud = parseWatcherPayload('wud', {
      name: 'app',
      image: { name: 'library/app', tag: { value: 'latest' }, digest: { watch: true, value: 'sha256:old' } },
      result: { tag: 'latest', digest: 'sha256:new' },
      updateAvailable: true,
    });
    assert.equal(wud?.digest, 'sha256:new');
    const diun = parseWatcherPayload('diun', { image: 'docker.io/library/app:latest', digest: 'sha256:new', metadata: { ctn_names: 'app' } });
    assert.equal(diun?.digest, 'sha256:new');
    assert.equal(parseWatcherPayload('wud', { name: 'app', result: { tag: '2.0.0' } })?.digest, undefined);
  });

  it('P2: an update is recorded before it starts, so a restart mid-update does not retry it', async () => {
    const { dir, stacksDir, db } = setup();
    const hung = new UnlockedFakeDocker({ composeConfigValidate: () => new Promise<never>(() => undefined) });
    const first = new StackUpdater(db, hung, new CountingBackups(db, hung, path.join(dir, 'backups')), stacksDir);
    void first.runDueWindowedUpdates();
    // The edit before compose config may run git, so wait in real time (up to 5 s).
    for (let i = 0; i < 500 && !hung.called().includes('composeConfigValidate'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(hung.called().includes('composeConfigValidate'), 'the update never reached compose config');
    assert.equal(failedOf(db)?.message, 'interrupted', 'nothing recorded while the update runs');

    // "Restart": a new process opens the same database and its scheduler ticks.
    const db2 = new QuietusDB(path.join(dir, 'quietus.db'));
    const docker2 = healthyDocker(db2);
    const backups2 = new CountingBackups(db2, docker2, path.join(dir, 'backups'));
    assert.equal(await new StackUpdater(db2, docker2, backups2, stacksDir).runDueWindowedUpdates(), 0);
    assert.equal(backups2.made, 0, 'the interrupted update was tried again after the restart');
    assert.deepEqual(docker2.called(), []);
  });

  it('P3: records are per service: worker pending the tag web failed is tried, and its success keeps web\'s record', async () => {
    const { db, stacksDir, backups, updater } = setup('2.0.0', undefined, 'example/worker:1.0.0');
    await updater.runDueWindowedUpdates();
    assert.equal(failedOf(db)?.tag, '2.0.0');
    db.updateStack('app', { pendingUpdate: pending('2.0.0', undefined, 'worker'), tags: ['blue-green'], startupGraceSec: 1 });
    const ok = new StackUpdater(db, healthyDocker(db), backups, stacksDir);
    assert.equal(await ok.runDueWindowedUpdates(), 1, 'worker was skipped because web failed the same tag');
    assert.equal(failedOf(db, 'worker'), undefined);
    assert.equal(failedOf(db)?.tag, '2.0.0', "worker's success cleared web's record");
  });
});

describe('r02b: WUD sync with two services on one floating tag, and interrupted updates at boot', () => {
  /** WUD's /api/containers rows: each reported container on `latest` with its own new digest (web DIGEST_A, worker DIGEST_B). */
  const wudRows = (names: string[]) =>
    names.map((name) => ({
      name,
      image: { name: 'example/app', tag: { value: 'latest' } },
      result: { tag: 'latest', digest: name === 'app' ? DIGEST_A : DIGEST_B },
      updateAvailable: true,
    }));

  it('P2: decides once per service, never again on a later sync, and keeps detectedAt', async (t) => {
    const { dir, stacksDir, db, docker, backups, locks, updater, escalationCalls } = setup();
    db.updateStack('app', { tier: 'agent-only', pendingUpdate: null });
    const cfg: RuntimeConfig = {
      port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
    };
    const events = new EventHub();
    const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
    const { syncWudFromApi } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
    let reported = ['app', 'app-worker'];
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(wudRows(reported))));
    // C03: a new image under the same floating tag is unclassified (UNKNOWN), no longer DIGEST.
    const decided = () => escalationCalls.filter((s) => /^UNKNOWN update/.test(s)).map((s) => s.match(/\((\w+)\)$/)?.[1]);

    const items = () => db.listQueue().filter((q) => q.stackName === 'app' && q.kind === 'major-update');
    const itemFor = (service: string) => items().find((q) => q.payload.serviceName === service);

    // R04 carried P2: web's update goes to the agent queue, and worker, which keeps its own pending update (R14), is decided too. The
    // queue keeps one active item per stack and kind, so worker's ask is folded into web's item for now.
    await syncWudFromApi('http://wud.test');
    assert.deepEqual(decided(), ['web', 'worker'], 'first sync');
    assert.ok(itemFor('web'));
    assert.equal(itemFor('worker'), undefined);
    const detectedAt = db.getStack('app')?.pendingUpdate?.detectedAt;
    await syncWudFromApi('http://wud.test');
    assert.equal(decided().filter((s) => s === 'web').length, 1, 'the second sync asked about web again');
    assert.equal(db.getStack('app')?.pendingUpdate?.detectedAt, detectedAt);
    assert.deepEqual(db.getStack('app')?.pendingUpdates?.map((p) => p.serviceName), ['web', 'worker'], 'R14: each service keeps its own pending update');

    // web's item is done: the next sync queues worker's own item, once.
    db.updateQueueItem(itemFor('web')!.id, { status: 'resolved' });
    await syncWudFromApi('http://wud.test');
    assert.equal(itemFor('worker')?.status, 'pending', "worker's update was lost behind web's item");
    assert.equal(itemFor('worker')?.payload.newTag, 'latest');
    const asked = decided().length;
    reported = ['app-worker'];
    await syncWudFromApi('http://wud.test');
    await syncWudFromApi('http://wud.test');
    assert.equal(decided().length, asked, 'worker was asked again after its item existed');
    assert.equal(items().filter((q) => q.payload.serviceName === 'worker').length, 1);
  });

  it('P3: at boot each interrupted update is queued once for review and still blocks an automatic retry', async () => {
    const { db, updater, backups, escalationCalls } = setup();
    db.updateStack('app', { failedUpdates: [{ serviceName: 'web', tag: '2.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED }] });
    assert.equal(updater.reportInterruptedUpdates(), 1);
    assert.equal(escalationCalls.length, 1);
    assert.match(escalationCalls[0] ?? '', /cut off by a Quietus stop/);
    const item = db.listQueue().find((q) => q.stackName === 'app');
    assert.equal(item?.kind, 'health-fix');
    assert.equal(item?.containerName, 'app');
    assert.equal(failedOf(db)?.message, INTERRUPTED_REPORTED);
    assert.equal(failedOf(db)?.failedAt, '2026-01-01T00:00:00Z');
    assert.equal(updater.reportInterruptedUpdates(), 0, 'a second boot queued it again');
    assert.equal(escalationCalls.length, 1);
    assert.equal(await updater.runDueWindowedUpdates(), 0);
    assert.equal(backups.tries, 0, 'the interrupted tag was tried after the boot report');
  });

  it('R04 carried P2: web holding the slot with a tag that already failed does not starve worker; worker is decided once', async (t) => {
    const { dir, stacksDir, db, docker, backups, locks, updater } = setup();
    db.updateStack('app', {
      pendingUpdate: null,
      failedUpdates: [{ serviceName: 'web', tag: 'latest', digest: DIGEST_A, failedAt: '2026-01-01T00:00:00Z', message: 'x' }],
    });
    const cfg: RuntimeConfig = {
      port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
    };
    const events = new EventHub();
    const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
    const { syncWudFromApi } = createApp({ cfg, db, docker, backups, locks, updater, events, idempotency: new IdempotencyCache(), worker, monitor });
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(wudRows(['app', 'app-worker']))));

    await syncWudFromApi('http://wud.test');
    // The auto update of worker runs in the background; it fails (compose config) and leaves its record.
    for (let i = 0; i < 500 && locks.isStackLocked('app'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(failedOf(db, 'worker')?.tag, 'latest', 'worker was never decided');
    assert.notEqual(failedOf(db, 'worker')?.message, INTERRUPTED, 'the worker update did not finish');
    assert.equal(db.getStack('app')?.pendingUpdates?.find((p) => p.serviceName === 'worker')?.containerName, 'app-worker');
    const made = backups.tries;
    await syncWudFromApi('http://wud.test');
    assert.equal(backups.tries, made, 'a later sync decided again');
    assert.equal(db.getStack('app')?.pendingUpdates?.find((p) => p.serviceName === 'worker')?.containerName, 'app-worker');
  });

  it("C03: web holding the slot with a registry pending update with no digest (never runs) does not delay worker's WUD update", async (t) => {
    const { dir, stacksDir, db, docker, backups, locks, updater } = setup();
    db.updateStack('app', {
      pendingUpdate: { serviceName: 'web', containerName: 'app', currentTag: 'latest', newTag: 'latest', semverDiff: 'unknown', watcher: 'registry', detectedAt: '2026-01-01T00:00:00Z' },
    });
    const cfg: RuntimeConfig = {
      port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
    };
    const events = new EventHub();
    const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
    const { syncWudFromApi } = createApp({ cfg, db, docker, backups, locks, updater, events, idempotency: new IdempotencyCache(), worker, monitor });
    // worker is reported first, while web's registry pending update still holds the slot. (One with a digest runs, so
    // it keeps the slot as a WUD one does.)
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(wudRows(['app-worker', 'app']))));

    await syncWudFromApi('http://wud.test');
    for (let i = 0; i < 500 && locks.isStackLocked('app'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(failedOf(db, 'worker')?.tag, 'latest', "worker's update waited behind a registry pending update");
  });

  it("R14 (was C03 'worker waits its turn'): web's registry pending update with a digest no longer holds worker back; web keeps its own", async (t) => {
    const { dir, stacksDir, db, docker, backups, locks, updater } = setup();
    const pending = { serviceName: 'web', containerName: 'app', currentTag: 'latest', newTag: 'latest', semverDiff: 'unknown' as const, watcher: 'registry' as const, detectedAt: '2026-01-01T00:00:00Z', digest: DIGEST_A };
    db.updateStack('app', { pendingUpdate: pending });
    const cfg: RuntimeConfig = {
      port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
      dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
    };
    const events = new EventHub();
    const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
    const { syncWudFromApi } = createApp({ cfg, db, docker, backups, locks, updater, events, idempotency: new IdempotencyCache(), worker, monitor });
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(wudRows(['app-worker', 'app']))));

    await syncWudFromApi('http://wud.test');
    for (let i = 0; i < 500 && locks.isStackLocked('app'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(failedOf(db, 'worker')?.tag, 'latest', "worker's update waited behind web's pending update");
    assert.equal(db.getStack('app')?.pendingUpdates?.find((p) => p.serviceName === 'web')?.digest, DIGEST_A, "web's pending update was lost");
  });

  it('R04 carried P3: two services cut off in one stack are one item naming both', () => {
    const { db, updater } = setup();
    db.updateStack('app', {
      failedUpdates: [
        { serviceName: 'web', tag: '2.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED },
        { serviceName: 'worker', tag: '3.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED },
      ],
    });
    assert.equal(updater.reportInterruptedUpdates(), 1);
    const items = db.listQueue().filter((q) => q.stackName === 'app');
    assert.equal(items.length, 1);
    assert.match(items[0]?.summary ?? '', /web to 2\.0\.0, worker to 3\.0\.0/);
    assert.deepEqual(db.getStack('app')?.failedUpdates?.map((f) => f.message), [INTERRUPTED_REPORTED, INTERRUPTED_REPORTED]);
  });

  it('R04 carried P2: when the queue hands back another item (one already pending), the record stays interrupted for the next boot', () => {
    const { db, updater } = setup();
    db.enqueue({ stackName: 'app', containerName: 'app', kind: 'health-fix', summary: 'app is unhealthy' });
    db.updateStack('app', { failedUpdates: [{ serviceName: 'web', tag: '2.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED }] });
    assert.equal(updater.reportInterruptedUpdates(), 0);
    assert.equal(failedOf(db)?.message, INTERRUPTED);
    const pendingFix = db.listQueue().find((q) => q.stackName === 'app');
    assert.ok(pendingFix);
    db.updateQueueItem(pendingFix.id, { status: 'resolved' });
    assert.equal(updater.reportInterruptedUpdates(), 1, 'the next boot reported it once the other item was done');
    assert.equal(failedOf(db)?.message, INTERRUPTED_REPORTED);
  });

  it('R04 review P3: the scheduler tick retries the report (not only boot), and skips a stack whose update is running', async (t) => {
    const { db, locks, updater } = setup();
    db.updateStack('app', { pendingUpdate: null, failedUpdates: [{ serviceName: 'web', tag: '2.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED }] });
    t.mock.timers.enable({ apis: ['setInterval'] });
    updater.startWindowScheduler();
    t.after(() => updater.stopWindowScheduler());

    // An update holding the stack lock has its record 'interrupted' legitimately: the tick leaves it alone.
    let release!: () => void;
    const running = locks.withStackLock('app', 'update', () => new Promise<void>((r) => (release = r)));
    t.mock.timers.tick(15 * 60_000);
    assert.equal(failedOf(db)?.message, INTERRUPTED, 'a running update was reported as cut off');
    release();
    await running;

    t.mock.timers.tick(15 * 60_000);
    assert.equal(failedOf(db)?.message, INTERRUPTED_REPORTED, 'the tick did not report it');
    assert.equal(db.listQueue().filter((q) => q.stackName === 'app').length, 1);
  });

  it('the window tick comes from QUIETUS_WINDOW_TICK_MS (a live check runs two real ticks in minutes); junk, under 1 s or over 24 h keeps 15 minutes', async (t) => {
    const was = process.env.QUIETUS_WINDOW_TICK_MS;
    t.after(() => (was === undefined ? delete process.env.QUIETUS_WINDOW_TICK_MS : (process.env.QUIETUS_WINDOW_TICK_MS = was)));
    // Over 2^31-1 ms setInterval fires every 1 ms, so 24 h is the ceiling.
    const cases = [['60000', 60_000], ['86400000', 86_400_000], ['86400001', undefined], ['2147483648', undefined], ['999', undefined], ['abc', undefined], ['', undefined]] as const;
    for (const [v, want] of cases) {
      process.env.QUIETUS_WINDOW_TICK_MS = v;
      assert.equal(loadConfig().windowTickMs, want, `QUIETUS_WINDOW_TICK_MS=${v}`);
    }

    const { db, updater } = setup();
    db.updateStack('app', { pendingUpdate: null, failedUpdates: [{ serviceName: 'web', tag: '2.0.0', failedAt: '2026-01-01T00:00:00Z', message: INTERRUPTED }] });
    t.mock.timers.enable({ apis: ['setInterval'] });
    updater.startWindowScheduler(undefined, 60_000);
    t.after(() => updater.stopWindowScheduler());
    t.mock.timers.tick(60_000);
    assert.equal(failedOf(db)?.message, INTERRUPTED_REPORTED, 'no tick at the 60 s interval');
  });
});

describe('0.2.2: a download that failed for a passing reason is tried again', () => {
  function rig(error: Error) {
    const s = setup('2.0.0');
    s.db.updateStack('app', { tags: ['blue-green'], startupGraceSec: 1 });
    const state = { fails: true, pulls: 0 };
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      composeUp: async () => 'up',
      serviceShape: async () => new Map(),
      listContainers: async () => s.db.getStack('app')?.containers ?? [],
      pullImage: async () => {
        state.pulls += 1;
        if (state.fails) throw error;
        return 'pulled';
      },
    });
    const updater = new StackUpdater(s.db, docker, s.backups, s.stacksDir, undefined, s.locks);
    /** The wait is over: the record's retry time is in the past. */
    const wait = () => s.db.updateStack('app', { failedUpdates: s.db.getStack('app')!.failedUpdates!.map((f) => ({ ...f, ...(f.retryAt ? { retryAt: new Date(0).toISOString() } : {}) })) });
    return { ...s, updater, state, wait };
  }
  const busy = () => new Error('Command failed: docker pull example/app:2.0.0\ntoomanyrequests: You have reached your pull rate limit');

  it('it waits an hour, asks nobody, then runs by itself and works', async () => {
    const r = rig(busy());
    await r.updater.runDueWindowedUpdates();
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.state.pulls, 1, 'it did not wait');
    assert.equal(r.escalations().length, 0);
    const wait = Date.parse(failedOf(r.db)!.retryAt!) - Date.now();
    assert.ok(wait > 59 * 60_000 && wait <= 60 * 60_000, `wait ${wait}`);
    assert.match(failedOf(r.db)!.message, /Nothing was changed\. Quietus tries again in about 1 hour\.$/);
    r.wait();
    r.state.fails = false;
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.state.pulls, 2);
    assert.equal(failedOf(r.db), undefined);
  });

  it('after the last wait it is a failure like any other: one job, no more tries', async () => {
    const r = rig(busy());
    for (let i = 0; i < DOWNLOAD_RETRY_HOURS.length + 3; i++) {
      await r.updater.runDueWindowedUpdates();
      r.wait();
    }
    assert.equal(r.state.pulls, DOWNLOAD_RETRY_HOURS.length + 1);
    assert.equal(failedOf(r.db)?.retryAt, undefined);
    assert.equal(r.escalations().length, 1);
  });

  it('an image that is not there is final at once', async () => {
    const r = rig(new Error('manifest for example/app:2.0.0 not found: manifest unknown'));
    await r.updater.runDueWindowedUpdates();
    r.wait();
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.state.pulls, 1);
    assert.equal(r.escalations().length, 1);
  });

  it("the owner's click says nothing was changed, and does not use up a try", async () => {
    const r = rig(Object.assign(new Error('Command failed: docker pull example/app:2.0.0'), { killed: true }));
    for (let i = 0; i < 6; i++) {
      const res = await r.updater.executeUpdate(r.db.getStack('app')!, 'web', '2.0.0', undefined, { clicked: true });
      assert.match(res.message, /Nothing was changed\.$/);
    }
    assert.equal(failedOf(r.db)?.tries, 0);
  });

  it('which errors pass', () => {
    const ref = 'ghcr.io/x/app:1.429.503';
    for (const m of ['received unexpected HTTP status: 503 Service Unavailable', 'net/http: TLS handshake timeout', 'dial tcp: lookup ghcr.io: no such host', 'read: connection reset by peer', 'unexpected EOF', 'context deadline exceeded']) {
      assert.equal(isPassingDownloadError(m, ref), true, m);
    }
    for (const m of [`docker pull ${ref}: manifest unknown`, 'pull access denied, repository does not exist', 'no space left on device', 'no matching manifest for linux/amd64']) {
      assert.equal(isPassingDownloadError(m, ref), false, m);
    }
  });
});
