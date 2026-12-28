import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { ComposeNotStartedError } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { RehearsalRunner } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord, PendingUpdate, QuietusSettings } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// 0.2.2: services on one image (an app, its one-time migration, its worker) move to the new version in one update.

interface Svc {
  /** The image as the compose file writes it. */
  image?: string;
  state?: ContainerRecord['state'];
  policy?: string;
  /** When its last run ended (docker inspect). */
  finishedAt?: string;
}

const pend = (serviceName: string, newTag: string): PendingUpdate => ({ serviceName, containerName: `s-${serviceName}`, currentTag: '1.0', newTag, semverDiff: 'major', watcher: 'wud', detectedAt: new Date().toISOString() });

/** Stack `s` of `services` on x/app:1.0, a pending 2.0 for each; `upped` is every `up` with the image it started. */
function rig(t: TestContext, services: Record<string, Svc>, o: { env?: string; bad?: (service: string, tag: string) => 'fails' | 'refused' | 'unhealthy' | undefined } = {}) {
  const dir = tmpDir(t, 'quietus-same-image-');
  const stacksDir = path.join(dir, 'stacks');
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'f'), 'v1');
  const composePath = createStackOnDisk(stacksDir, 's', `services:\n${Object.entries(services).map(([n, s]) => `  ${n}:\n    image: ${s.image ?? 'x/app:1.0'}\n`).join('')}`, o.env);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  const containers = new Map(
    Object.entries(services).map(([n, s]) => [
      n,
      makeContainer({
        name: `s-${n}`, serviceName: n, stackName: 's', composeFile: composePath, image: 'x/app:1.0', currentTag: '1.0', imageId: 'sha256:old',
        state: s.state ?? 'running', exitCode: 0, startedAt: new Date().toISOString(),
        mounts: n === 'app' ? [{ type: 'bind', source: data, destination: '/data' }] : [],
      }),
    ]),
  );
  db.upsertDiscoveredContainers([...containers.values()]);
  for (const n of Object.keys(services)) db.updateStack('s', { pendingUpdate: pend(n, '2.0') });
  db.updateStack('s', { startupGraceSec: 1 });
  const upped: string[] = [];
  const lifecycle: string[] = [];
  const docker: UnlockedFakeDocker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    imageId: async (ref) => (ref.endsWith(':1.0') ? 'sha256:old' : 'sha256:new'),
    serviceShape: async () => new Map(),
    restartPolicy: async (name) => services[name.slice(2)]?.policy ?? 'unless-stopped',
    finishedAt: async (name) => services[name.slice(2)]?.finishedAt ?? null,
    listContainers: async () => [...containers.values()],
    containerLifecycle: async (name, op) => {
      lifecycle.push(`${op} ${name}`);
      const c = containers.get(name.slice(2))!;
      c.state = op === 'stop' ? 'exited' : 'running';
      return 'ok';
    },
    archiveMount: async (_m, out) => fs.writeFileSync(out, 'x'),
    composeUp: async (target, service) => {
      const image = (await docker.composeServiceImages(target))[service!]!;
      const how = o.bad?.(service!, image.split(':')[1]!);
      if (how === 'refused') throw new ComposeNotStartedError('refused before it started');
      upped.push(`${service} ${image}`);
      const c = containers.get(service!)!;
      const job = services[service!]!.policy === 'no';
      Object.assign(c, { image, state: job ? 'exited' : 'running', exitCode: how === 'fails' ? 1 : 0, health: how === 'unhealthy' ? 'unhealthy' : 'none' });
      return 'up';
    },
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const restores: unknown[] = [];
  Object.assign(backups, {
    createBackup: async () => ({ id: 'b1' }),
    restoreBackup: async (_s: unknown, _id: string, opts: unknown) => (restores.push(opts), []),
  });
  const updater = new StackUpdater(db, docker, backups, stacksDir);
  const go = (service = 'app', clicked = true) => updater.executeUpdate(db.getStack('s')!, service, '2.0', undefined, { clicked });
  const text = () => fs.readFileSync(composePath, 'utf8');
  const baks = () => fs.readdirSync(path.dirname(composePath)).filter((f) => f.endsWith('.bak'));
  return { db, updater, docker, go, text, baks, upped, lifecycle, restores, composePath, stack: () => db.getStack('s')! };
}

const JOB: Svc = { state: 'exited', policy: 'no' };

describe('services on one image update together', () => {
  it('the migration runs first, then the app, then the worker; every row is cleared and the log names them', async (t) => {
    const r = rig(t, { app: {}, migrate: JOB, worker: {}, other: { image: 'x/other:1.0' } });
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'app x/app:2.0', 'worker x/app:2.0']);
    assert.equal(r.text().match(/x\/app:2\.0/g)?.length, 3);
    assert.match(r.text(), /x\/other:1\.0/);
    assert.deepEqual(r.stack().pendingUpdates?.map((p) => p.serviceName), ['other']);
    assert.deepEqual(r.baks(), []);
    assert.ok(!r.lifecycle.includes('start s-worker'), 'the old worker is not started on the new data');
    assert.match(r.db.listWorkLogs(20).find((w) => w.outcome === 'updated')?.details ?? '', /updated together: migrate \(ran and finished\), worker/);
    assert.equal(r.db.serviceImage('s', 'worker')?.imageId, 'sha256:new');
  });

  it('a click on the migration moves the app too, the migration still first', async (t) => {
    const r = rig(t, { app: {}, migrate: JOB });
    const res = await r.go('migrate');
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'app x/app:2.0']);
  });

  it('a tag variable they share in the .env is edited once', async (t) => {
    const r = rig(t, { app: { image: 'x/app:${TAG}' }, worker: { image: 'x/app:${TAG}' } }, { env: 'TAG=1.0\n' });
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.upped, ['app x/app:2.0', 'worker x/app:2.0']);
    assert.equal(fs.readFileSync(path.join(path.dirname(r.composePath), '.env'), 'utf8'), 'TAG=2.0\n');
  });

  it('a migration that fails: the app never starts on the new version, everything goes back, and no row is tried again', async (t) => {
    const r = rig(t, { app: {}, migrate: JOB, worker: {} }, { bad: (s, tag) => (s === 'migrate' && tag === '2.0' ? 'fails' : undefined) });
    const before = r.text();
    const res = await r.go();
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true, res.message);
    assert.match(res.message, /s-migrate has to finish before the app starts, and it failed \(exit 1\)/);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'migrate x/app:1.0', 'app x/app:1.0']);
    assert.ok(r.lifecycle.includes('start s-worker'), 'the worker was only stopped for the backup');
    assert.deepEqual(r.restores, [{ leaveStopped: ['migrate', 'app'], leaveRefused: true }]);
    assert.equal(r.text(), before);
    assert.deepEqual(r.stack().failedUpdates?.map((f) => `${f.serviceName} ${f.tag}`).sort(), ['app 2.0', 'migrate 2.0', 'worker 2.0']);
  });

  it('a worker that is not healthy on the new version takes the app back with it', async (t) => {
    const r = rig(t, { app: {}, worker: {} }, { bad: (s, tag) => (s === 'worker' && tag === '2.0' ? 'unhealthy' : undefined) });
    const res = await r.go();
    assert.equal(res.rolledBack, true, res.message);
    assert.match(res.message, /Health check failed for s\/worker/);
    assert.deepEqual(r.upped.slice(2), ['app x/app:1.0', 'worker x/app:1.0']);
    assert.deepEqual(r.restores, [{ leaveStopped: ['app', 'worker'], leaveRefused: true }]);
    assert.equal(r.db.serviceImage('s', 'worker')?.imageId, 'sha256:old');
  });

  it('the app refused after the migration ran: the data goes back too', async (t) => {
    const r = rig(t, { app: {}, migrate: JOB }, { bad: (s, tag) => (s === 'app' && tag === '2.0' ? 'refused' : undefined) });
    const res = await r.go();
    assert.equal(res.rolledBack, true, res.message);
    assert.equal(r.restores.length, 1);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'migrate x/app:1.0', 'app x/app:1.0']);
  });

  it('a worker the owner stopped gets the new version in the file and stays stopped', async (t) => {
    const r = rig(t, { app: {}, worker: { state: 'exited' } });
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.upped, ['app x/app:2.0']);
    assert.equal(r.text().match(/x\/app:2\.0/g)?.length, 2);
  });

  it('two databases on one image stay apart, and a tag variable they share is still refused', async (t) => {
    const r = rig(t, { app: { image: 'postgres:16' }, db2: { image: 'postgres:16' } });
    r.db.upsertDiscoveredContainers(r.stack().containers.map((c) => ({ ...c, image: 'postgres:16' })));
    await r.go();
    assert.deepEqual(r.text().match(/image: .*/g), ['image: postgres:2.0', 'image: postgres:16']);

    // One that has no container is told by its image.
    const gone = rig(t, { app: { image: 'postgres:16' }, db2: { image: 'postgres:16' }, other: { image: 'x/other:1.0' } });
    gone.db.upsertDiscoveredContainers(gone.stack().containers.filter((c) => c.serviceName !== 'db2').map((c) => ({ ...c, image: 'postgres:16' })));
    await gone.go();
    assert.deepEqual(gone.text().match(/image: .*/g), ['image: postgres:2.0', 'image: postgres:16', 'image: x/other:1.0']);

    const s = rig(t, { app: { image: 'postgres:${TAG}' }, db2: { image: 'postgres:${TAG}' } }, { env: 'TAG=16\n' });
    s.db.upsertDiscoveredContainers(s.stack().containers.map((c) => ({ ...c, image: 'postgres:16' })));
    const res = await s.go();
    assert.equal(res.untouched, true);
    assert.match(res.message, /would also change db2/);
  });

  it('a newer version waiting for the worker stays offered', async (t) => {
    const r = rig(t, { app: {}, worker: {} });
    r.db.updateStack('s', { pendingUpdate: pend('worker', '3.0') });
    assert.equal((await r.go()).ok, true);
    assert.deepEqual(r.stack().pendingUpdates?.map((p) => `${p.serviceName} ${p.newTag}`), ['worker 3.0']);
  });

  const failed = (r: ReturnType<typeof rig>) => (r.stack().failedUpdates ?? []).map((f) => `${f.serviceName} ${f.tag} ${f.message}`).sort();

  it('a version skipped for one of them does not come in through the other, by itself or by a click', async (t) => {
    const r = rig(t, { app: {}, worker: {} });
    const [update] = r.stack().pendingUpdates!;
    r.db.updateStack('s', { tier: 'auto-all', pendingUpdates: r.stack().pendingUpdates!.slice(1), skippedUpdates: [{ update: update!, reason: 'not yet', reviewOn: '2999-01-01', skippedAt: new Date().toISOString() }] });
    for (const clicked of [false, true]) {
      const res = await r.go('worker', clicked);
      assert.match(res.held ?? '', /app runs the same image.*skipped for app/);
    }
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    assert.deepEqual(r.upped, []);
    assert.equal(r.stack().skippedUpdates?.length, 1);
    assert.deepEqual(failed(r), []);
  });

  it('a manual move one of them needs holds the other; a click on the one that needs it goes on, also when both wait for it', async (t) => {
    const r = rig(t, { app: {}, worker: {} });
    const needs = (serviceName: string) => ({ serviceName, tag: '2.0', failedAt: new Date().toISOString(), message: 'no', manualMove: 'Export the data first.' });
    r.db.updateStack('s', { failedUpdates: [needs('app')] });
    for (const clicked of [false, true]) assert.match((await r.go('worker', clicked)).held ?? '', /app needs a manual move first: Export the data first/);
    assert.equal(r.stack().failedUpdates?.[0]?.manualMove, 'Export the data first.');
    r.db.updateStack('s', { failedUpdates: [needs('app'), needs('worker')] });
    assert.equal((await r.go('app')).ok, true);
    assert.deepEqual(failed(r), []);
  });

  it('an update that throws, or is cut off, is recorded for all of them; one that could not move keeps its own record', async (t) => {
    const r = rig(t, { app: {}, worker: {}, other: { image: 'x/other:1.0' } });
    let during: string[] = [];
    Object.assign(r.updater, { applyUpdate: async () => { during = failed(r); throw new Error('disk full'); } });
    await assert.rejects(r.go(), /disk full/);
    assert.deepEqual(during, ['app 2.0 interrupted', 'worker 2.0 interrupted']);
    assert.deepEqual(failed(r), ['app 2.0 disk full', 'worker 2.0 disk full']);

    r.db.updateStack('s', { failedUpdates: [{ serviceName: 'worker', tag: '1.5', failedAt: new Date().toISOString(), message: 'older' }] });
    Object.assign(r.updater, { applyUpdate: async () => ({ ok: true, rolledBack: false, backupId: null, message: 'ok', movedToo: [] }) });
    await r.go();
    assert.deepEqual(failed(r), ['worker 1.5 older']);
  });

  it('an old migration that fails when it is run again does not keep the app down; the page says the rollback failed', async (t) => {
    const r = rig(t, { app: {}, migrate: JOB }, { bad: (s) => (s === 'migrate' ? 'fails' : undefined) });
    const res = await r.go();
    assert.equal(res.rolledBack, false);
    assert.match(res.message, /rollback incomplete: rollback up failed: migrate: /);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'migrate x/app:1.0', 'app x/app:1.0']);
    assert.equal(r.db.lastUpdates().get('s')?.outcome, 'rollback-failed');
  });

  it('a worker the owner stopped is no one-time job; a migration that had ended before the owner stopped the stack is', async (t) => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const r = rig(t, { app: {}, worker: { ...JOB, finishedAt: ago(0) }, migrate: { ...JOB, finishedAt: ago(60) } });
    r.db.markOperatorStopped('s', ['s-worker', 's-migrate']);
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.upped, ['migrate x/app:2.0', 'app x/app:2.0']);
    assert.equal(r.text().match(/x\/app:2\.0/g)?.length, 3);
  });
});

it('a rehearsal moves the same services: the worker on this image with the app, never a database or another image', async (t) => {
  const dir = tmpDir(t, 'quietus-same-image-reh-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(path.join(stacksDir, 's'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'reh'));
  const image: Record<string, string> = { app: 'x/app:1.0', worker: 'x/app:1.0', other: 'x/other:1.0', db: 'postgres:16' };
  fs.writeFileSync(path.join(stacksDir, 's', 'compose.yml'), `services:\n${Object.entries(image).map(([n, i]) => `  ${n}:\n    image: ${i}\n`).join('')}`);
  const [OLD, NEW, OTHER] = ['a', 'b', 'c'].map((c) => `sha256:${c.repeat(64)}`) as [string, string, string];
  const svcOf = (container: string) => Object.keys(image).find((s) => container.endsWith(`-${s}`)) ?? 'app';
  const files: Record<string, Record<string, string>> = {};
  const run = async (a: string[]): Promise<string> => {
    if (a[0] === 'compose' && a.includes('config')) return JSON.stringify({ name: 's', services: Object.fromEntries(Object.entries(image).map(([n, i]) => [n, { image: i }])) });
    if (a[0] === 'compose' && a.includes('up')) {
      const file = a[a.indexOf('-f') + 1]!;
      const c = JSON.parse(fs.readFileSync(file, 'utf8')) as { services: Record<string, { image: string }> };
      files[path.basename(file)] = Object.fromEntries(Object.keys(image).map((n) => [n, c.services[n]!.image]));
    }
    // The image id names the service's image, so the digest read below can tell them apart. The database deliberately
    // answers with the app's digest: it must stay behind because it is a database.
    if (a[0] === 'inspect') return JSON.stringify(a.slice(3).map((n) => ({ Name: `/${n}`, Image: svcOf(n) === 'other' ? 'sha256:other' : 'sha256:app', Config: { Image: image[svcOf(n)], Env: [] }, State: { Status: 'running', StartedAt: '2026-12-28T00:00:00Z', ExitCode: 0, Health: { Status: 'healthy' } }, RestartCount: 0 })));
    if (a[0] === 'image') return JSON.stringify([a.includes('sha256:other') ? `x/other@${OTHER}` : `x/app@${OLD}`]);
    if (a[0] === 'network' && a[1] === 'inspect') return '[]';
    return '';
  };
  const db = new QuietusDB(path.join(dir, 'q.db'));
  t.after(() => db.sqlite.close());
  const stack = makeStack({ name: 's', containers: Object.entries(image).map(([n, i]) => makeContainer({ name: `s-${n}`, serviceName: n, image: i })) });
  let now = Date.parse('2026-12-28T00:00:00Z');
  const runner = new RehearsalRunner({
    run, logs: async () => '', db: { getSettings: () => ({ rehearsalDir: path.join(dir, 'reh') }) as QuietusSettings, getStack: () => stack }, store: new RehearsalStore(db.sqlite), locks: new OperationLockManager(),
    stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me', sleep: async () => undefined, now: () => (now += 30_000), liveOldMs: 10,
  });
  const rep = await runner.start({ stack: 's', service: 'app', newDigest: NEW }).done;
  const was = { app: `x/app@${OLD}`, worker: `x/app@${OLD}`, other: `x/other@${OTHER}`, db: `x/app@${OLD}` };
  assert.deepEqual(files['baseline.json'], was, rep.reasons.join('; '));
  assert.deepEqual(files['candidate.json'], { ...was, app: `x/app@${NEW}`, worker: `x/app@${NEW}` }, rep.reasons.join('; '));
});
