import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter } from '../src/server/agent-api.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerEvent } from '../src/server/docker.js';
import { OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { decideUpdateAction } from '../src/server/watchers.js';
import type { ContainerRecord } from '../src/shared/types.js';
import { FakeDocker, UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';
import { stacksViewSource } from './helpers/stacks-view-source.js';

/**
 * R11: a container the operator stopped is left alone; its siblings are still healed. One stack `app` (tier
 * auto-minor, failure threshold 2) with two containers, `app-web` and `app-worker`, that the test moves between
 * running, stopped (exit 143) and crashed (exit 1). The real updater judges health (only its stack lock is a stand-in).
 */
function rig(t: TestContext) {
  const dir = tmpDir(t, 'q-r11-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(stacksDir);
  const box: Record<'web' | 'worker', ContainerRecord> = {
    web: makeContainer({ id: 'c-web', name: 'app-web', stackName: 'app', serviceName: 'web' }),
    worker: makeContainer({ id: 'c-worker', name: 'app-worker', stackName: 'app', serviceName: 'worker' }),
  };
  const db = new QuietusDB(path.join(dir, 'q.db'));
  db.upsertDiscoveredContainers(Object.values(box));
  db.updateStack('app', { tier: 'auto-minor' });
  let listed = true;
  const docker = new FakeDocker({ listContainers: async () => (listed ? Object.values(box) : []), subscribeEvents: () => () => undefined });
  let busy = false;
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
  t.mock.method(updater, 'isStackBusy', () => busy);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const event = (action: string, which: 'web' | 'worker' = 'web', signal?: string) =>
    monitor['handleDockerEvent']({
      type: 'container',
      action,
      containerId: box[which].id,
      containerName: box[which].name,
      stackName: 'app',
      time: Math.floor(Date.now() / 1000),
      ...(signal ? { signal } : {}),
    } satisfies DockerEvent);
  /** `docker stop`: kill (SIGTERM), die 143, stop. */
  const dockerStop = async (which: 'web' | 'worker') => {
    await event('kill', which, '15');
    set(which, { state: 'exited', exitCode: 143 });
    await event('die', which);
    await event('stop', which);
  };
  const set = (which: 'web' | 'worker', c: Partial<ContainerRecord>) => (box[which] = { ...box[which], ...c });
  return {
    dir,
    db,
    monitor,
    event,
    dockerStop,
    setBusy: (b: boolean) => (busy = b),
    /** false: Docker lists none of the stack's containers (a full `compose down`). */
    setListed: (l: boolean) => (listed = l),
    /** The container as Docker would now list it. */
    set,
    /** Running again, started now. */
    restart: (which: 'web' | 'worker') => set(which, { state: 'running', exitCode: 0, startedAt: new Date().toISOString() }),
    /** Three monitor ticks (threshold 2: a failure queues on the second). */
    ticks: async () => {
      for (let i = 0; i < 3; i++) await monitor.syncAndCheck();
    },
    jobs: () => db.listQueue(100).filter((q) => q.stackName === 'app'),
    marks: () => Object.keys(db.getStack('app')?.operatorStopped ?? {}).sort(),
  };
}

describe('R11: the monitor leaves a container the operator stopped alone', () => {
  it('docker stop (kill SIGTERM, die 143, stop): no queue item, that container shows as stopped by the operator', async (t) => {
    const r = rig(t);
    await r.dockerStop('web');
    await r.ticks();
    assert.deepEqual(r.jobs(), [], 'a stop the operator made queued a health-fix');
    assert.deepEqual(r.marks(), ['app-web'], 'only the stopped container is marked');
  });

  it('docker kill (SIGKILL by name, then die 137): marked as well', async (t) => {
    const r = rig(t);
    await r.event('kill', 'web', 'SIGKILL');
    r.set('web', { state: 'exited', exitCode: 137 });
    await r.event('die');
    assert.deepEqual(r.marks(), ['app-web']);
  });

  it('die 1 with no kill: a health-fix is queued as before', async (t) => {
    const r = rig(t);
    r.set('web', { state: 'exited', exitCode: 1 });
    await r.event('die');
    await r.ticks();
    assert.equal(r.jobs().length, 1);
    assert.equal(r.jobs()[0]?.kind, 'health-fix');
    assert.deepEqual(r.marks(), []);
  });

  it('P2-1: worker stopped, then its sibling web restarts: no queue item, and worker stays marked', async (t) => {
    const r = rig(t);
    await r.dockerStop('worker');
    r.restart('web');
    await r.event('start', 'web');
    await r.ticks();
    assert.deepEqual(r.jobs(), [], 'the stopped worker was healed after its sibling restarted');
    assert.deepEqual(r.marks(), ['app-worker']);
  });

  it('P2-1: web crashes while worker is marked: web is healed', async (t) => {
    const r = rig(t);
    await r.dockerStop('worker');
    r.set('web', { state: 'exited', exitCode: 1 });
    await r.event('die', 'web');
    await r.ticks();
    assert.equal(r.jobs().length, 1, 'a crashed sibling of a stopped container was not healed');
    assert.equal(r.jobs()[0]?.containerName, 'app-web');
    assert.deepEqual(r.marks(), ['app-worker']);
  });

  it('P2-1: worker starts again: only its mark clears, and a crash after it is handled', async (t) => {
    const r = rig(t);
    await r.dockerStop('web');
    await r.dockerStop('worker');
    r.restart('worker');
    await r.event('start', 'worker');
    assert.deepEqual(r.marks(), ['app-web'], 'the start cleared only its own container');
    r.set('worker', { state: 'exited', exitCode: 1, startedAt: new Date(Date.now() - 3_600_000).toISOString() }); // past the startup grace
    await r.event('die', 'worker');
    await r.ticks();
    assert.equal(r.jobs().length, 1, 'the crash after the start queued one health-fix');
  });

  it('a start Quietus missed (it was down) is seen on the next tick: a container started after its mark is cleared', async (t) => {
    const r = rig(t);
    r.db.markOperatorStopped('app', ['app-web', 'app-worker'], new Date(Date.now() - 900_000).toISOString());
    r.set('web', { state: 'running', exitCode: 0, startedAt: new Date(Date.now() - 600_000).toISOString() });
    r.set('worker', { state: 'exited', exitCode: 143, startedAt: new Date(Date.now() - 2_000_000).toISOString() });
    await r.monitor.syncAndCheck();
    assert.deepEqual(r.marks(), ['app-worker']);
  });

  it('review r2: the mark of a container that is gone (removed, renamed) is dropped on the next tick', async (t) => {
    const r = rig(t);
    await r.dockerStop('worker');
    r.db.markOperatorStopped('app', ['app-old']);
    await r.monitor.syncAndCheck();
    assert.deepEqual(r.marks(), ['app-worker']);
  });

  it('review r2: a full down lists no containers, and keeps every mark', async (t) => {
    const r = rig(t);
    createStackOnDisk(path.join(r.dir, 'stacks'), 'app', 'services:\n  web:\n    image: nginx:1.25\n  worker:\n    image: nginx:1.25\n');
    await r.dockerStop('web');
    await r.dockerStop('worker');
    r.setListed(false);
    await r.ticks();
    assert.deepEqual(r.marks(), ['app-web', 'app-worker']);
    assert.deepEqual(r.jobs(), []);
  });

  it('a kill while Quietus itself holds the stack (an update, a backup) is not an operator stop', async (t) => {
    const r = rig(t);
    r.setBusy(true);
    await r.event('kill', 'web', '15');
    r.setBusy(false);
    await r.event('die');
    assert.deepEqual(r.marks(), []);
  });

  it('P3-2: a HUP (a reload) and then a crash within the 10 minutes is a crash', async (t) => {
    const r = rig(t);
    await r.event('kill', 'web', '1');
    await r.event('kill', 'web', 'SIGHUP');
    r.set('web', { state: 'exited', exitCode: 1 });
    await r.event('die');
    await r.ticks();
    assert.deepEqual(r.marks(), [], 'a crash after a reload signal read as an operator stop');
    assert.equal(r.jobs().length, 1);
  });

  it('a stop-signal kill with no die (it did not stop) is not a stop, and a crash an hour later is still a crash', async (t) => {
    const r = rig(t);
    await r.event('kill', 'web', '15');
    assert.deepEqual(r.marks(), []);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
    r.set('web', { state: 'exited', exitCode: 1 });
    await r.event('die');
    await r.ticks();
    assert.deepEqual(r.marks(), []);
    assert.equal(r.jobs().length, 1);
  });

  it('P3-2: the kills waiting for a die do not pile up: old ones are dropped', async (t) => {
    const r = rig(t);
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    await r.event('kill', 'web', '15');
    t.mock.timers.tick(11 * 60_000);
    await r.event('kill', 'worker', 'SIGHUP');
    assert.equal(r.monitor['killed'].size, 0);
  });

  it('oom and unhealthy events on the stopped container queue nothing; on its sibling they count', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { failureThreshold: 1 });
    await r.dockerStop('worker');
    await r.event('oom', 'worker');
    await r.event('health_status: unhealthy', 'worker');
    assert.deepEqual(r.jobs(), []);
    await r.event('oom', 'web');
    assert.equal(r.jobs().length, 1);
  });

  it('the mark is in the database: it survives a Quietus restart', async (t) => {
    const r = rig(t);
    await r.dockerStop('web');
    const again = new QuietusDB(path.join(r.dir, 'q.db'));
    assert.deepEqual(Object.keys(again.getStack('app')?.operatorStopped ?? {}), ['app-web']);
  });

  it('old data: a row of the first R11 shape (one time for the stack) reads as every container marked', (t) => {
    const r = rig(t);
    r.db.sqlite.exec(`UPDATE stacks SET operator_stopped_at = '2026-12-01T00:00:00.000Z' WHERE name = 'app'`);
    const reopened = new QuietusDB(path.join(r.dir, 'q.db'));
    assert.deepEqual(reopened.getStack('app')?.operatorStopped, { 'app-web': '2026-12-01T00:00:00.000Z', 'app-worker': '2026-12-01T00:00:00.000Z' });
    reopened.clearOperatorStopped('app', ['app-web']);
    assert.deepEqual(reopened.getStack('app')?.operatorStopped, { 'app-worker': '2026-12-01T00:00:00.000Z' }, 'the next write moves it to the new shape');
  });

  it('old data: a database written before R11 (neither column) still reads, not stopped', (t) => {
    const r = rig(t);
    r.db.sqlite.exec('ALTER TABLE stacks DROP COLUMN operator_stopped_json');
    r.db.sqlite.exec('ALTER TABLE stacks DROP COLUMN operator_stopped_at');
    const reopened = new QuietusDB(path.join(r.dir, 'q.db'));
    assert.equal(reopened.getStack('app')?.operatorStopped, undefined, 'the columns are added back, empty');
    assert.equal(reopened.getStack('app')?.tier, 'auto-minor');
  });
});

describe('R11: UI and Operator API stops mark the containers, starts clear them', () => {
  const opts = { composeStop: async () => 'stopped' };
  const marks = (r: { db: QuietusDB }) => Object.keys(r.db.getStack('plain')?.operatorStopped ?? {});
  it('UI compose stop marks every container; UI compose up clears them', async (t) => {
    const r = await protectedRig(t, opts);
    assert.equal((await r.ui('POST', '/api/stacks/plain/lifecycle/stop')).status, 200);
    assert.deepEqual(marks(r), ['plain-app'], 'stop marked it');
    assert.equal((await r.ui('POST', '/api/stacks/plain/lifecycle/up')).status, 200);
    assert.deepEqual(marks(r), [], 'up cleared it');
  });

  it('UI container stop marks that container; UI container start clears it', async (t) => {
    const r = await protectedRig(t, opts);
    assert.equal((await r.ui('POST', '/api/stacks/plain/containers/plain-app/stop')).status, 200);
    assert.deepEqual(marks(r), ['plain-app']);
    assert.equal((await r.ui('POST', '/api/stacks/plain/containers/plain-app/start')).status, 200);
    assert.deepEqual(marks(r), []);
  });

  it('Operator API down marks it; Operator API up clears it', async (t) => {
    const r = await protectedRig(t, opts);
    assert.equal((await r.operator('POST', '/api/v1/stacks/plain/down')).status, 200);
    assert.deepEqual(marks(r), ['plain-app']);
    assert.equal((await r.operator('POST', '/api/v1/stacks/plain/up')).status, 200);
    assert.deepEqual(marks(r), []);
  });

  it("the owner's Update click runs on a stopped stack, and clears the mark of the service it starts", async (t) => {
    const r = await protectedRig(t, opts);
    r.db.updateStack('plain', { tier: 'auto-all', pendingUpdate: { serviceName: 'app', containerName: 'plain-app', currentTag: '1.36', newTag: '1.37', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() } });
    r.db.markOperatorStopped('plain', ['plain-app', 'plain-other']); // plain-other: a container the stack no longer lists (after a down)
    let duringUpdate: string[] = [];
    const runs = t.mock.method(StackUpdater.prototype, 'executeUpdate', async () => {
      duringUpdate = marks(r);
      return { ok: true, rolledBack: false, backupId: null, message: 'updated' };
    });
    const res = await r.ui('POST', '/api/stacks/plain/update', { serviceName: 'app', newTag: '1.37' });
    assert.equal(res.status, 200, await res.text());
    assert.equal(runs.mock.callCount(), 1, 'the click ran the update');
    assert.deepEqual(duringUpdate, [], 'the marks were still on while the update judged health');
    assert.deepEqual(marks(r), [], 'the click cleared the service it started and the mark of a container that is gone');
  });

  it('review r2: an Update click that is held starts nothing, and keeps the marks', async (t) => {
    const r = await protectedRig(t, opts);
    r.db.updateStack('plain', { tier: 'auto-all', pendingUpdate: { serviceName: 'app', containerName: 'plain-app', currentTag: '1.36', newTag: '1.37', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() } });
    r.db.markOperatorStopped('plain', ['plain-app'], '2026-12-01T00:00:00.000Z');
    t.mock.method(StackUpdater.prototype, 'executeUpdate', async () => ({ ok: false, rolledBack: false, backupId: null, message: 'held', held: 'a recipe waits for approval' }));
    assert.equal((await r.ui('POST', '/api/stacks/plain/update', { serviceName: 'app', newTag: '1.37' })).status, 409);
    assert.deepEqual(r.db.getStack('plain')?.operatorStopped, { 'plain-app': '2026-12-01T00:00:00.000Z' });
  });

  it('the stacks list shows "stopped by you"', () => {
    const view = stacksViewSource();
    assert.match(view, /operatorStopped[\s\S]{0,200}'stopped by you'/);
  });
});

describe('R11: nothing automatic starts or recreates a stack the operator stopped', () => {
  const pending = { serviceName: 'web', containerName: 'app-web', currentTag: '1.0.0', newTag: '1.1.0', semverDiff: 'minor' as const, watcher: 'wud' as const, detectedAt: new Date().toISOString() };
  /** Stack `app` (web and db) at tier auto-all with a pending minor update of web; the real updater and queue worker, no sandbox runs. */
  function autoRig(t: TestContext, dbState: Partial<ContainerRecord> = {}) {
    const dir = tmpDir(t, 'q-r11-auto-');
    const db = new QuietusDB(path.join(dir, 'q.db'));
    const web = makeContainer({ id: 'c-web', name: 'app-web', stackName: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0' });
    const dbc = makeContainer({ id: 'c-db', name: 'app-db', stackName: 'app', serviceName: 'db', image: 'postgres:16', currentTag: '16', ...dbState });
    db.upsertDiscoveredContainers([web, dbc]);
    db.updateStack('app', { tier: 'auto-all', pendingUpdate: pending });
    const docker = new FakeDocker({ listContainers: async () => [web, dbc], getContainerLogs: async () => '' });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
    const runs = t.mock.method(updater, 'executeUpdate', async () => ({ ok: true, rolledBack: false, backupId: null, message: 'updated' }));
    const sandbox: string[][] = [];
    const worker = new WorkQueueWorker(db, docker, updater, new EventHub(), 'http://quietus-api:8088', 'http://x', {
      exec: async (_f, args) => (sandbox.push(args), { stdout: '', stderr: '' }),
      selfRef: 'self',
    });
    const row = (id: string) => db.listQueue(100).find((q) => q.id === id);
    return { db, updater, worker, runs, sandbox, row, stopAll: () => db.markOperatorStopped('app', ['app-web', 'app-db']) };
  }

  it('the update-window scheduler skips a stack with even one container stopped; the pending update stays, and runs once it is started', async (t) => {
    const r = autoRig(t);
    r.db.markOperatorStopped('app', ['app-db']);
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    assert.equal(r.runs.mock.callCount(), 0, 'the scheduler updated (recreated) a stack the operator stopped part of');
    assert.equal(r.db.getStack('app')?.pendingUpdate?.newTag, '1.1.0', 'the pending update is kept');
    r.db.clearOperatorStopped('app', ['app-db']);
    assert.equal(await r.updater.runDueWindowedUpdates(), 1, 'started again, the stack updates as before');
  });

  it('the watcher decision (webhook, WUD sync) is notify-only, whatever the tier', (t) => {
    const r = autoRig(t);
    r.db.markOperatorStopped('app', ['app-db']);
    const stack = r.db.getStack('app')!;
    const ev = { containerName: 'app-web', image: 'example/app', currentTag: '1.0.0', newTag: '2.0.0', watcher: 'wud' as const };
    assert.equal(decideUpdateAction(stack, { ...ev, semverDiff: 'minor' }), 'notify-only');
    assert.equal(decideUpdateAction({ ...stack, tier: 'agent-only' }, { ...ev, semverDiff: 'major' }), 'notify-only', 'no agent job either');
  });

  it('a queued agent job (and a deferred one once promoted) is cancelled when the worker picks it up; the owner\'s own job still runs', async (t) => {
    const r = autoRig(t);
    const update = r.db.enqueue({ stackName: 'app', kind: 'major-update', summary: 'update', payload: { ...pending } })!;
    const fix = r.db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'fix', payload: {} })!;
    r.db.updateQueueItem(fix.id, { status: 'deferred', deferredUntil: new Date(Date.now() - 1000).toISOString() });
    r.stopAll();
    await r.worker.tick();
    await r.worker.tick();
    for (const id of [update.id, fix.id]) {
      assert.equal(r.row(id)?.status, 'cancelled');
      assert.match(r.row(id)?.lastError ?? '', /stopped by you/);
    }
    assert.ok(!r.sandbox.some((a) => a[0] === 'run'), 'an agent sandbox ran on a stack the operator stopped');
    assert.equal(r.db.getStack('app')?.pendingUpdate?.newTag, '1.1.0', 'the pending update is kept');
    const mine = r.db.enqueue({ actor: 'admin', stackName: 'app', kind: 'manual-task', summary: 'owner asked', payload: {} })!;
    await r.worker.tick();
    assert.doesNotMatch(r.row(mine.id)?.lastError ?? '', /stopped by you/, "the owner's own job was refused");
    assert.notEqual(r.row(mine.id)?.status, 'pending');
  });

  it("a health fix for a sibling of a stopped container is not cancelled (the agent API keeps the stopped one down)", async (t) => {
    const r = autoRig(t);
    r.db.markOperatorStopped('app', ['app-db']);
    const fix = r.db.enqueue({ stackName: 'app', containerName: 'app-web', kind: 'health-fix', summary: 'fix', payload: {} })!;
    await r.worker.tick();
    assert.doesNotMatch(r.row(fix.id)?.lastError ?? '', /stopped by you/);
  });

  it('P3-1: an update job cancelled while stopped is asked again by the next sync once the stack is started', async (t) => {
    const r = autoRig(t);
    const ev = { containerName: 'app-web', image: 'example/app', currentTag: '1.0.0', newTag: '2.0.0', semverDiff: 'major' as const, watcher: 'wud' as const };
    const first = r.db.queueAgentUpdate('app', 'web', ev)!;
    r.stopAll();
    await r.worker.tick();
    assert.equal(r.row(first.id)?.status, 'cancelled');
    r.db.clearOperatorStopped('app');
    assert.ok(r.db.queueAgentUpdate('app', 'web', ev), 'the next sync did not ask the agent again');
    assert.equal(r.db.queueAgentUpdate('app', 'web', ev), null, 'a second sync asked twice');
    const open = r.db.listQueue(100).filter((q) => q.kind === 'major-update' && q.status === 'pending');
    assert.equal(open.length, 1);
  });

  it('review r2: a health fix for a sibling of a stopped container ends resolved, not escalated', async (t) => {
    const r = autoRig(t, { state: 'exited', exitCode: 143 });
    r.db.updateStack('app', { startupGraceSec: 1 });
    r.db.markOperatorStopped('app', ['app-db']);
    const fix = r.db.enqueue({ stackName: 'app', containerName: 'app-web', kind: 'health-fix', summary: 'fix', payload: {} })!;
    // The judge the worker runs after the agent's sandbox exits (the sandbox itself is queue-outcomes' to test).
    const verdict = await r.worker['judge'](fix, r.db.getStack('app')!, undefined);
    assert.equal(verdict.status, 'resolved', `the job ended ${verdict.status}: ${verdict.summary}`);
  });

  /** Stack `app` (web running, db stopped by the owner, exit 143) behind the agent API at tier L3; the token's job is `jobId`. */
  function agentRig(t: TestContext) {
    const dir = tmpDir(t, 'q-r11-agent-');
    const stacksDir = path.join(dir, 'stacks');
    const composeFile = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: nginx:1.25\n  db:\n    image: postgres:16\n');
    const db = new QuietusDB(path.join(dir, 'q.db'));
    const listed = [
      makeContainer({ id: 'c-web', name: 'app-web', stackName: 'app', serviceName: 'web', image: 'nginx:1.25', currentTag: '1.25', composeFile }),
      makeContainer({ id: 'c-db', name: 'app-db', stackName: 'app', serviceName: 'db', image: 'postgres:16', currentTag: '16', composeFile, state: 'exited', exitCode: 143 }),
    ];
    db.upsertDiscoveredContainers(listed);
    db.updateStack('app', { apiTier: 'L3' });
    db.markOperatorStopped('app', ['app-db']);
    const ups: string[] = [];
    const docker = new UnlockedFakeDocker({
      listContainers: async () => listed,
      composeUp: async (_t, service) => (ups.push(service ?? 'all'), 'up'),
      restartContainer: async (name: string) => void ups.push(`restart ${name}`),
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    let jobId = 'q';
    class OneTokenWorker extends WorkQueueWorker {
      override validateAgentToken(token: string) {
        return token === 'tok' ? { stackName: 'app', queueId: jobId, mode: 'live' as const } : null;
      }
    }
    const worker = new OneTokenWorker(db, docker, updater, new EventHub(), 'http://127.0.0.1:1', 'http://127.0.0.1:1');
    const app = createAgentApiRouter({ db, docker, backups: new BackupManager(db, docker, path.join(dir, 'backups')), updater, worker, events: new EventHub(), stacksDir, locks: new OperationLockManager() });
    const action = (name: string, params: object) =>
      app.request('/action', { method: 'POST', headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, body: JSON.stringify({ stack: 'app', action: name, params }) });
    /** The token now belongs to a running job of this kind and actor. */
    const runAs = (kind: 'health-fix' | 'manual-task', actor?: 'admin') => {
      const job = db.enqueue({ ...(actor ? { actor } : {}), stackName: 'app', kind, summary: 'job', payload: {} })!;
      db.updateQueueItem(job.id, { status: 'running' });
      jobId = job.id;
    };
    return { action, ups, runAs };
  }

  it('the agent API refuses to start a container the owner stopped, and starts its siblings by name', async (t) => {
    const r = agentRig(t);
    r.runAs('health-fix');
    for (const [name, params] of [['compose.up', {}], ['compose.up', { service: 'db' }], ['stack.restart', { container: 'app-db' }]] as const) {
      const res = await r.action(name, params);
      assert.equal(res.status, 409, `${name} ${JSON.stringify(params)} was not refused`);
      assert.equal(((await res.json()) as { error?: string }).error, 'stopped-by-owner');
    }
    assert.deepEqual(r.ups, []);
    assert.equal((await r.action('compose.up', { service: 'web' })).status, 200);
    assert.deepEqual(r.ups, ['web']);
  });

  it("review r2: the agent's health.check does not count the stopped container as a failure", async (t) => {
    const r = agentRig(t);
    const res = await r.action('health.check', {});
    const body = (await res.json()) as { healthy?: boolean; reason?: string };
    assert.equal(body.healthy, true, `health.check said: ${body.reason}`);
    assert.doesNotMatch(body.reason ?? '', /app-db/);
  });

  for (const [kind, actor, what] of [['manual-task', undefined, 'a manual task'], ['health-fix', 'admin', 'an admin click']] as const) {
    it(`review r2: ${what} (the owner asked) may start the stopped container`, async (t) => {
      const r = agentRig(t);
      r.runAs(kind, actor);
      assert.equal((await r.action('compose.up', { service: 'db' })).status, 200);
      assert.deepEqual(r.ups, ['db']);
    });
  }
});
