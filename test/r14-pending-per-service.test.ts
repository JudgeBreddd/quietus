import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { PendingUpdate } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R14: an auto-all stack with two services (web in container `app`, worker in `app-worker`), both on 1.0.0. WUD reports
 * web -> 1.1.0 and worker -> 1.2.0. Every update succeeds (blue-green: no backup; the fake reports the service healthy).
 * `calls` lists each executeUpdate as `service:tag`, whoever started it (WUD sync or the scheduler tick).
 */
function rig(t: TestContext) {
  const dir = tmpDir(t, 'quietus-r14-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0.0\n  worker:\n    image: example/app:1.0.0\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile: composePath }),
    makeContainer({ id: 'w1', name: 'app-worker', stackName: 'app', serviceName: 'worker', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile: composePath }),
  ]);
  db.updateStack('app', { tier: 'auto-all', tags: ['blue-green'], startupGraceSec: 1 });
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    composeUp: async () => 'up',
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const calls: string[] = [];
  const execute = updater.executeUpdate.bind(updater);
  /** What Docker's next listing shows (the monitor's discovery sync writes it): the service now runs `tag`. */
  const runs = (service: string, tag: string) =>
    db.sqlite.prepare("UPDATE containers SET current_tag = ?, image = ? WHERE stack_name = 'app' AND service_name = ?").run(tag, `example/app:${tag}`, service);
  updater.executeUpdate = async (stack, service, tag, digest, req) => {
    calls.push(`${service}:${tag}`);
    const res = await execute(stack, service, tag, digest, req);
    if (res.ok) runs(service, tag);
    return res;
  };
  const cfg: RuntimeConfig = {
    port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
  };
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const start = () => createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
  let { syncWudFromApi } = start();
  let raw: unknown[] | null = null;
  let reported: Array<[string, string]> = [['app', '1.1.0'], ['app-worker', '1.2.0']];
  // WUD keeps reporting what it last scanned: the running tag it saw then (1.0.0), and the newer one.
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify(raw ?? reported.map(([name, tag]) => ({ name, image: { name: 'example/app', tag: { value: '1.0.0' } }, result: { tag }, updateAvailable: true })))),
  );
  /** One WUD poll, then wait for the updates it started to finish. */
  const poll = async () => {
    await syncWudFromApi('http://wud.test');
    for (let i = 0; i < 500 && locks.isStackLocked('app'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(locks.isStackLocked('app'), null, 'an update never finished');
  };
  return {
    db, locks, updater, calls, poll, runs,
    syncWudFromApi: (url: string) => syncWudFromApi(url),
    report: (r: Array<[string, string]>) => (reported = r),
    /** WUD's answer as is, for the rows it could not check. */
    answer: (rows: unknown[]) => (raw = rows),
    /** Quietus restarts: a new app on the same database (nothing kept in memory). */
    restart: () => ({ syncWudFromApi } = start()),
  };
}

describe('R14: WUD sync keeps one pending update per service', () => {
  it('two services with updates, three polls: each update is triggered once', async (t) => {
    const r = rig(t);
    await r.poll();
    await r.poll();
    await r.poll();
    assert.deepEqual([...r.calls].sort(), ['web:1.1.0', 'worker:1.2.0']);
  });

  it('a poll while the stack is locked keeps both pending updates; the next tick applies both', async (t) => {
    const r = rig(t);
    await r.locks.withStackLock('app', 'manual-update', () => r.syncWudFromApi('http://wud.test'));
    assert.deepEqual(r.calls, [], 'an update ran while the stack was locked');
    await r.updater.runDueWindowedUpdates();
    assert.deepEqual([...r.calls].sort(), ['web:1.1.0', 'worker:1.2.0']);
    await r.poll();
    assert.equal(r.calls.length, 2, 'a later poll triggered an update again');
  });

  it('review r1: after a restart, an applied update WUD still reports is not run again', async (t) => {
    const r = rig(t);
    await r.poll();
    r.restart();
    await r.poll();
    assert.deepEqual([...r.calls].sort(), ['web:1.1.0', 'worker:1.2.0']);
    assert.deepEqual(r.db.getStack('app')?.pendingUpdates ?? [], [], 'an applied update was stored again');
  });

  it('review r1: after a hand rollback, the update WUD still reports is offered again', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { tier: 'unassigned' });
    await r.poll();
    // The owner applies web by hand, then rolls it back by hand (pending entry cleared both times).
    r.runs('web', '1.1.0');
    r.db.clearPendingUpdate('app', 'web');
    await r.poll();
    assert.deepEqual(r.db.getStack('app')?.pendingUpdates?.map((p) => p.serviceName), ['worker'], 'the running tag was offered as an update');
    r.runs('web', '1.0.0');
    await r.poll();
    assert.deepEqual(r.db.getStack('app')?.pendingUpdates?.map((p) => `${p.serviceName}:${p.newTag}`).sort(), ['web:1.1.0', 'worker:1.2.0']);
  });

  it('WUD stops reporting one service: only that service\'s pending update is cleared', async (t) => {
    const r = rig(t);
    await r.locks.withStackLock('app', 'manual-update', () => r.syncWudFromApi('http://wud.test'));
    r.report([['app', '1.1.0']]);
    await r.locks.withStackLock('app', 'manual-update', () => r.syncWudFromApi('http://wud.test'));
    assert.deepEqual(r.db.getStack('app')?.pendingUpdates?.map((p) => `${p.serviceName}:${p.newTag}`), ['web:1.1.0']);
  });

  it('an app Sablier put to sleep keeps its pending update; one that is awake, or that runs it by now, does not', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { tier: 'unassigned' });
    const waiting = () => (r.db.getStack('app')?.pendingUpdates ?? []).map((p) => `${p.serviceName}:${p.newTag}`).sort();
    await r.poll();
    r.db.markAsleep('app', ['app']);
    // WUD lists another app only: neither container of this one.
    r.report([['other', '2.0.0']]);
    await r.poll();
    assert.deepEqual(waiting(), ['web:1.1.0'], 'only the sleeping one is kept');
    r.runs('web', '1.1.0');
    await r.poll();
    assert.deepEqual(waiting(), [], 'it runs that version by now');
  });

  it('0.2.2: a container WUD could not check keeps its pending update; one it found up to date, or that runs it by now, does not', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { tier: 'unassigned' });
    const waiting = () => (r.db.getStack('app')?.pendingUpdates ?? []).map((p) => `${p.serviceName}:${p.newTag}`).sort();
    const row = (name: string, more: object) => ({ name, image: { name: 'example/app', tag: { value: '1.0.0' } }, updateAvailable: false, ...more });
    await r.poll();
    assert.deepEqual(waiting(), ['web:1.1.0', 'worker:1.2.0']);
    r.answer([row('app', { error: { message: 'Request failed with status code 429' } }), row('app-worker', { error: { message: 'timeout' } })]);
    await r.poll();
    assert.deepEqual(waiting(), ['web:1.1.0', 'worker:1.2.0'], 'an error was read as "up to date"');
    r.answer([]);
    await r.poll();
    assert.deepEqual(waiting(), ['web:1.1.0', 'worker:1.2.0'], 'a WUD that has not scanned yet cleared the list');
    r.runs('web', '1.1.0');
    r.answer([row('app', { error: { message: 'timeout' } }), row('app-worker', {})]);
    await r.poll();
    assert.deepEqual(waiting(), []);
  });

  it('old data: a row with one pending update stored as an object (before R14) reads as a list of one and keeps it when another service is added', (t) => {
    const r = rig(t);
    const old: PendingUpdate = { serviceName: 'web', containerName: 'app', currentTag: '1.0.0', newTag: '1.1.0', semverDiff: 'minor', watcher: 'wud', detectedAt: '2026-01-01T00:00:00Z' };
    r.db.sqlite.prepare("UPDATE stacks SET pending_update_json = ? WHERE name = 'app'").run(JSON.stringify(old));
    const s = r.db.getStack('app');
    assert.deepEqual(s?.pendingUpdates, [old]);
    assert.deepEqual(s?.pendingUpdate, old);
    r.db.updateStack('app', { pendingUpdate: { ...old, serviceName: 'worker', containerName: 'app-worker', newTag: '1.2.0' } });
    assert.deepEqual(r.db.getStack('app')?.pendingUpdates?.map((p) => `${p.serviceName}:${p.newTag}`), ['web:1.1.0', 'worker:1.2.0']);
  });
});
