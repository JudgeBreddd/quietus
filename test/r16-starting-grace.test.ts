import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord } from '../src/shared/types.js';
import { FakeDocker, UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R16: Docker health `starting` is "not yet": neither healthy nor unhealthy. The update waits for the stack's own grace
 * (no 120 s cap) before it calls the new version good or bad. U06: past the grace it waits on while Docker says `starting`.
 */
function healthRig(t: TestContext, health: (nowMs: number) => string) {
  const dir = tmpDir(t, 'q-r16-');
  const db = new QuietusDB(path.join(dir, 'q.db'));
  const app = (): ContainerRecord => makeContainer({ name: 'slow-app', stackName: 'slow', serviceName: 'app', state: 'running', health: health(Date.now()) });
  const docker = new FakeDocker({ listContainers: async () => [app()] });
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
  return { updater, stack: makeStack({ name: 'slow' }) };
}

/** Runs `p` on the fake clock, half a second at a time, until it settles; returns its value and the clock then. */
async function onFakeClock<T>(t: TestContext, p: Promise<T>, maxSec: number): Promise<{ value: T; atSec: number }> {
  let settled: { value: T } | null = null;
  void p.then((value) => (settled = { value }));
  for (let i = 0; i < maxSec * 2 + 20 && !settled; i++) {
    for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(500);
  }
  for (let k = 0; k < 5 && !settled; k++) await new Promise((r) => setImmediate(r));
  assert.ok(settled, `still waiting after ${maxSec} s of fake time`);
  return { value: (settled as { value: T }).value, atSec: Date.now() / 1000 };
}

describe('R16: starting is "not yet"', () => {
  it('checkStackHealth: a container whose health is starting is not healthy, and says it is starting', async (t) => {
    const { updater, stack } = healthRig(t, () => 'starting');
    const check = await updater.checkStackHealth(stack, 'app');
    assert.equal(check.healthy, false);
    assert.equal(check.starting, true);
  });

  it('starting for 200 s, then healthy, with grace 300: success, judged only after it turned healthy', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const { updater, stack } = healthRig(t, (now) => (now < 200_000 ? 'starting' : 'healthy'));
    const { value, atSec } = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 300), 300);
    assert.equal(value, true);
    assert.ok(atSec >= 200, `called healthy at ${atSec} s, while the container was still starting`);
  });

  it('starting, then unhealthy: not healthy (the update rolls back)', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const { updater, stack } = healthRig(t, (now) => (now < 60_000 ? 'starting' : 'unhealthy'));
    const { value } = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 300), 300);
    assert.equal(value, false);
  });

  it('U06: still starting when the grace ends: it waits on for Docker, and healthy is a success', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const { updater, stack } = healthRig(t, (now) => (now < 900_000 ? 'starting' : 'healthy'));
    const { value, atSec } = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 180), 1800);
    assert.equal(value, true);
    assert.ok(atSec >= 900 && atSec < 930, `answered at ${atSec} s`);
  });

  it('U06: past the grace, unhealthy ends the wait at once', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const { updater, stack } = healthRig(t, (now) => (now < 900_000 ? 'starting' : 'unhealthy'));
    const { value, atSec } = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 180), 1800);
    assert.equal(value, false);
    assert.ok(atSec >= 900 && atSec < 930, `answered at ${atSec} s`);
  });

  it('U06: starting for ever is given up after 30 minutes; a recipe step keeps its own limit', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const { updater, stack } = healthRig(t, () => 'starting');
    const long = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 180), 1800);
    assert.equal(long.value, false);
    assert.ok(long.atSec >= 1800, `gave up at ${long.atSec} s`);
    const exact = await onFakeClock(t, updater.waitForHealthy(stack, 'app', 60, 60), 1800);
    assert.equal(exact.value, false);
    assert.ok(exact.atSec - long.atSec < 70, `took ${exact.atSec - long.atSec} s`);
  });

  it('the monitor does not count a starting container as a failure', async (t) => {
    const dir = tmpDir(t, 'q-r16-mon-');
    fs.mkdirSync(path.join(dir, 'stacks'));
    const db = new QuietusDB(path.join(dir, 'q.db'));
    const c = makeContainer({ name: 'slow-app', stackName: 'slow', serviceName: 'app', health: 'starting' });
    db.upsertDiscoveredContainers([c]);
    db.updateStack('slow', { tier: 'auto-minor', failureThreshold: 1 });
    const docker = new FakeDocker({ listContainers: async () => [c], subscribeEvents: () => () => undefined });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
    const monitor = new HealthMonitor(db, docker, updater, () => undefined, path.join(dir, 'stacks'));
    for (let i = 0; i < 3; i++) await monitor.syncAndCheck();
    assert.deepEqual(db.listQueue(100), []);
  });
});

describe('R16: the stack grace is used as set, not cut to 120 s', () => {
  it('grace 600 is honoured: the update waits 600 s for the new version, not 120', async (t) => {
    const dir = tmpDir(t, 'q-r16-grace-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'slow', ['services:', '  app:', '    image: example/app:1.0.0'].join('\n'));
    const db = new QuietusDB(path.join(dir, 'q.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ id: 'c16', name: 'slow-app', stackName: 'slow', serviceName: 'app', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile: composePath }),
    ]);
    const stack = db.updateStack('slow', { startupGraceSec: 600 })!;
    const docker = new UnlockedFakeDocker({
      imageId: async () => null,
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      pullImage: async () => 'pulled',
      composeUp: async () => 'up',
      listContainers: async () => stack.containers,
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    const waits: number[] = [];
    t.mock.method(updater, 'waitForHealthy', async (_s: unknown, _svc: unknown, timeoutSec: number) => (waits.push(timeoutSec), true));
    const res = await updater.executeUpdate(stack, 'app', '2.0.0');
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(waits, [600]);
  });
});
