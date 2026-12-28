import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { sablierGroups, sablierUrlRefusal } from '../src/server/sablier.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

type Which = 'app' | 'db';
const UP: Partial<ContainerRecord> = { state: 'running', health: 'healthy', exitCode: 0 };
const DOWN: Partial<ContainerRecord> = { state: 'exited', health: 'none', exitCode: 0 };

/**
 * The stack `meal`: an app and its database in one Sablier group (or the app alone), and a small Sablier that starts
 * what it is asked for. `sablier: 'broken'` answers 500 to every session, `'off'` leaves the address empty.
 */
async function rig(t: TestContext, opts: { app: Partial<ContainerRecord>; db?: Partial<ContainerRecord>; sablier?: 'broken' | 'off' }) {
  const dir = tmpDir(t, 'q-sablier-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(stacksDir);
  const labels = { 'sablier.enable': 'true', 'sablier.group': 'meal' };
  const box = new Map<string, ContainerRecord>();
  box.set('meal', makeContainer({ name: 'meal', stackName: 'meal', serviceName: 'app', labels, ...opts.app }));
  if (opts.db) box.set('meal-db', makeContainer({ name: 'meal-db', stackName: 'meal', serviceName: 'db', image: 'postgres:15', labels, ...opts.db }));
  const set = (name: string, c: Partial<ContainerRecord>) => {
    const now = box.get(name);
    if (now) box.set(name, { ...now, ...c });
  };
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== '/health') {
      const names = url.searchParams.getAll('names');
      asked.push(`${url.pathname.split('/').pop()} ${names.join('+')} ${url.searchParams.get('session_duration') ?? 'default'}`);
      if (opts.sablier !== 'broken') for (const n of names) set(n, UP);
    }
    res.statusCode = opts.sablier === 'broken' ? 500 : 200;
    res.end('');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const byHand: string[] = [];
  const docker = new FakeDocker({
    listContainers: async () => [...box.values()],
    subscribeEvents: () => () => undefined,
    containerLifecycle: async (name, action) => {
      byHand.push(`${action} ${name}`);
      set(name, action === 'stop' ? { ...DOWN, exitCode: 137 } : UP);
      return '';
    },
  });
  const db = new QuietusDB(path.join(dir, 'q.db'));
  db.upsertDiscoveredContainers([...box.values()]);
  db.updateStack('meal', { tier: 'auto-minor', startupGraceSec: 1 });
  if (opts.sablier !== 'off') db.updateSettings({ sablierUrl: url });
  db.updateSettings({ watchOnly: false });
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const stack = () => {
    const s = db.getStack('meal');
    assert.ok(s);
    return s;
  };
  return {
    db, monitor, updater, asked, byHand, set, stack, url,
    state: (which: Which) => box.get(which === 'app' ? 'meal' : 'meal-db')?.state,
    /** What an update would see, with the group awake around it. */
    update: (during: () => void = () => undefined) =>
      updater['whileAwake'](stack(), ['app'], async (s) => {
        during();
        return s.containers.map((c) => `${c.name} ${c.state}`).sort();
      }),
    event: (action: string, name: string, sablier = true) =>
      monitor['handleDockerEvent']({ type: 'container', action, containerId: `id-${name}`, containerName: name, stackName: 'meal', time: 1, ...(action === 'kill' ? { signal: '15' } : {}), ...(sablier ? { sablier } : {}) }),
    ticks: async () => {
      for (let i = 0; i < 3; i++) await monitor.syncAndCheck();
    },
    jobs: () => db.listQueue(100).map((q) => q.kind),
    said: () => db.listWorkLogs().map((w) => w.summary),
  };
}

describe('Sablier: a container it stops is asleep, not stopped by the owner', () => {
  for (const exitCode of [0, 1, 137, 143]) {
    it(`exit ${exitCode}: no owner's stop, no job, shown as sleeping`, async (t) => {
      const r = await rig(t, { app: UP, db: UP });
      for (const name of ['meal', 'meal-db']) {
        await r.event('kill', name);
        r.set(name, { ...DOWN, exitCode });
        await r.event('die', name);
        await r.event('stop', name);
      }
      await r.ticks();
      assert.equal(Object.keys(r.stack().operatorStopped ?? {}).length, 0);
      assert.deepEqual(r.jobs(), []);
      assert.deepEqual(r.stack().containers.map((c) => c.health), ['sleeping', 'sleeping']);
    });
  }

  it('the same stop without the Sablier label is still the owner\'s', async (t) => {
    const r = await rig(t, { app: UP });
    await r.event('stop', 'meal', false);
    assert.deepEqual(Object.keys(r.stack().operatorStopped ?? {}), ['meal']);
  });

  it('it runs again and then crashes: a job, the sleep is over', async (t) => {
    const r = await rig(t, { app: UP });
    r.set('meal', { ...DOWN, exitCode: 1 });
    await r.event('stop', 'meal');
    r.set('meal', UP);
    await r.event('start', 'meal');
    r.set('meal', { ...DOWN, exitCode: 1 });
    await r.event('die', 'meal');
    await r.ticks();
    assert.deepEqual(r.jobs(), ['health-fix']);
  });
});

describe('Sablier: an update runs with the app awake', () => {
  it('asleep: woken together, updated, given Sablier\'s own timer', async (t) => {
    const r = await rig(t, { app: DOWN, db: DOWN });
    assert.deepEqual(await r.update(), ['meal running', 'meal-db running']);
    assert.deepEqual(r.asked, ['blocking meal+meal-db 2h', 'poke meal+meal-db default']);
    assert.deepEqual(r.byHand, []);
  });

  it('awake: both share one timer again afterwards', async (t) => {
    const r = await rig(t, { app: UP, db: UP });
    await r.update();
    assert.deepEqual(r.asked, ['blocking meal+meal-db 2h', 'poke meal+meal-db 1h']);
  });

  it('one container that was awake gets no timer (a game server somebody plays on)', async (t) => {
    const r = await rig(t, { app: UP });
    await r.update();
    assert.deepEqual(r.asked, []);
  });

  it('the update throws: still given back, and the error is the update\'s', async (t) => {
    const r = await rig(t, { app: DOWN, db: DOWN });
    await assert.rejects(r.update(() => { throw new Error('pull failed'); }), /pull failed/);
    assert.equal(r.asked.at(-1), 'poke meal+meal-db default');
  });

  it('held after a failed restore: not asked again, which would start it', async (t) => {
    const r = await rig(t, { app: DOWN, db: DOWN });
    await r.update(() => r.db.setStackHold('meal', { reason: 'the restore failed', since: new Date().toISOString() }));
    assert.deepEqual(r.asked, ['blocking meal+meal-db 2h']);
  });

  it('what the owner stopped is not woken', async (t) => {
    const r = await rig(t, { app: UP, db: DOWN });
    r.db.markOperatorStopped('meal', ['meal-db']);
    await r.update();
    assert.deepEqual(r.asked, []);
    assert.equal(r.state('db'), 'exited');
  });

  it('a new version that crashes is not taken for asleep', async (t) => {
    const r = await rig(t, { app: DOWN, db: DOWN });
    r.db.markAsleep('meal', ['meal', 'meal-db']);
    let healthy: boolean | undefined;
    await r.updater['whileAwake'](r.stack(), ['app'], async (s) => {
      r.set('meal', { ...DOWN, exitCode: 1 });
      healthy = (await r.updater.checkStackHealth(s, 'app')).healthy;
    });
    assert.equal(healthy, false);
  });

  for (const sablier of ['off', 'broken'] as const) {
    it(`Sablier ${sablier}: started and stopped through Docker, the database last, and asleep afterwards`, async (t) => {
      const r = await rig(t, { app: DOWN, db: DOWN, sablier });
      assert.deepEqual(await r.update(), ['meal running', 'meal-db running']);
      assert.deepEqual(r.byHand.slice(0, 2).sort(), ['start meal', 'start meal-db']);
      assert.deepEqual(r.byHand.slice(2), ['stop meal', 'stop meal-db']);
      await r.ticks();
      assert.deepEqual(r.jobs(), []);
    });
  }
});

describe('Sablier: a half asleep app is woken, not handed to an agent', () => {
  // The outage of 2026-12-28: the database slept while the app restarted over and over, always inside its startup time.
  const looping = (): Partial<ContainerRecord> => ({ state: 'restarting', health: 'none', exitCode: 1, startedAt: new Date().toISOString() });

  it('the app restarts without its database: one session for both, one log line, no job', async (t) => {
    const r = await rig(t, { app: looping(), db: DOWN });
    r.db.updateStack('meal', { startupGraceSec: 180 });
    await r.ticks();
    assert.deepEqual(r.asked, ['blocking meal+meal-db 1h']);
    assert.deepEqual(r.jobs(), []);
    assert.equal(r.said().filter((s) => s.startsWith('Woke meal-db')).length, 1);
  });

  it('Docker\'s unhealthy event takes the same way', async (t) => {
    const r = await rig(t, { app: { ...UP, health: 'unhealthy' }, db: DOWN });
    await r.event('health_status: unhealthy', 'meal');
    await r.event('health_status: unhealthy', 'meal');
    assert.equal(r.asked.length, 1);
    assert.deepEqual(r.jobs(), []);
  });

  it('it fails again within the hour: the agent gets it', async (t) => {
    const r = await rig(t, { app: { ...UP, health: 'unhealthy' }, db: DOWN });
    for (let i = 0; i < 4; i++) {
      r.set('meal', { health: 'unhealthy' });
      r.set('meal-db', DOWN);
      await r.event('health_status: unhealthy', 'meal');
    }
    assert.equal(r.asked.length, 1);
    assert.deepEqual(r.jobs(), ['health-fix']);
  });

  it('watch-only and an owner\'s stop: nothing is started', async (t) => {
    const watch = await rig(t, { app: looping(), db: DOWN });
    watch.db.updateSettings({ watchOnly: true });
    await watch.ticks();
    assert.deepEqual([watch.asked, watch.byHand], [[], []]);
    const stopped = await rig(t, { app: looping(), db: DOWN });
    stopped.db.markOperatorStopped('meal', ['meal-db']);
    await stopped.ticks();
    assert.deepEqual([stopped.asked, stopped.byHand], [[], []]);
  });

  it('containers with no group label do not belong together', () => {
    const c = (name: string, labels: Record<string, string>) => makeContainer({ name, labels: { 'sablier.enable': 'true', ...labels } });
    const groups = sablierGroups([c('a', {}), c('b', {}), c('c', { 'sablier.group': 'g' }), c('d', { 'sablier.group': 'g' }), makeContainer({ name: 'plain' })]);
    assert.deepEqual(groups.map((g) => g.map((x) => x.name)), [['a'], ['b'], ['c', 'd']]);
  });
});

describe('Sablier: its address is tried when it is saved', () => {
  it('answers: fine; not a URL, nobody there, an error: said', async (t) => {
    assert.equal(await sablierUrlRefusal((await rig(t, { app: UP })).url), null);
    assert.match((await sablierUrlRefusal('sablier:10000')) ?? '', /full URL/);
    assert.match((await sablierUrlRefusal('http://127.0.0.1:1')) ?? '', /cannot reach Sablier/);
    assert.match((await sablierUrlRefusal((await rig(t, { app: UP, sablier: 'broken' })).url)) ?? '', /HTTP 500/);
  });
});
