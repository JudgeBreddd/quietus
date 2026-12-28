import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { QuietusSettings } from '../src/shared/types.js';
import { composeRefusal } from './helpers/compose-rules.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { OperationLockManager } from '../src/server/locks.js';
import { type DockerRun, dumpToFile, inContainerTimeout } from '../src/server/rehearsal/helper.js';
import { checkLoad } from '../src/server/rehearsal/mounts.js';
import { SOCK_SERVICE, addSockProxy, looksSecret } from '../src/server/rehearsal/networks.js';
import { decide, summaryLines } from '../src/server/rehearsal/pass-rule.js';
import { decide as proxyDecide } from '../src/server/rehearsal/proxy.js';
import { createRehearsalRoutes } from '../src/server/rehearsal/routes.js';
import { LOCK_KEY, type RehearsalReport, RehearsalRunner, isFilesystemRoot, liveOneShot, liveRestarts, makeSockDir, redact, restartNotes, restartWindowS, routeHelperArgs } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { allocateSubnets, assignSubnets, parseProcRoute, subnetsInUse } from '../src/server/rehearsal/subnets.js';

const TABLE =
  "CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)";
const memStore = (): RehearsalStore => {
  const db = new DatabaseSync(':memory:');
  db.exec(TABLE);
  return new RehearsalStore(db);
};
const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('rehearsal subnets (coordinator F)', () => {
  it('skips a subnet in use and gives each network its own /27', () => {
    assert.deepEqual(allocateSubnets('10.213.0.0/16', ['172.17.0.0/16', '10.213.0.0/27', 'fd00::/64'], 2), ['10.213.0.32/27', '10.213.0.64/27']);
    // A wider network overlapping the pool start blocks every /27 inside it.
    assert.deepEqual(allocateSubnets('10.213.0.0/16', ['10.213.0.0/24'], 1), ['10.213.1.0/27']);
    const c = assignSubnets({ networks: { 'qreh-a-out': {}, 'qreh-a-net': { internal: true } } }, ['10.213.0.0/27', '10.213.0.32/27']);
    assert.deepEqual(c.networks['qreh-a-net'], { internal: true, ipam: { driver: 'default', config: [{ subnet: '10.213.0.0/27' }] } });
    assert.deepEqual(subnetsInUse([{ IPAM: { Config: [{ Subnet: '10.0.0.0/8' }] } }, { IPAM: { Config: null } }]), ['10.0.0.0/8']);
  });
  it('refuses a full pool with a clear message, and a bad pool', () => {
    assert.throws(() => allocateSubnets('10.213.0.0/26', ['10.213.0.0/27'], 2), /rehearsal subnet pool 10\.213\.0\.0\/26 is full: 2 \/27 needed, 1 free; remove old qreh- networks or widen the pool setting/);
    assert.throws(() => allocateSubnets('10.213.0.0/30', [], 1), /not an IPv4 range of \/27 or larger/);
  });
  it("the proxy still refuses the pool's own addresses", () => {
    assert.equal(proxyDecide('pypi.org', 443, ['10.213.0.5'], ['pypi.org']).ok, false);
  });
});

describe('open-mode secret check (looksSecret)', () => {
  it('positives: a listed word, user:pass@, a long token', () => {
    assert.equal(looksSecret('DB_PASSWORD', 'x'), true);
    assert.equal(looksSecret('DATABASE_URL', 'postgres://app:hunter2@db/app'), true);
    assert.equal(looksSecret('X', 'aB3dE5fG7hJ9kL1mN3pQ5rS7'), true);
    assert.equal(looksSecret('MY_SPECIAL', 'x', 'SPECIAL'), true);
  });
  it('negatives: a plain hostname URL and a long file path', () => {
    assert.equal(looksSecret('UPSTREAM_URL', 'https://downloads.example.org/releases/latest'), false);
    assert.equal(looksSecret('MEDIA_ROOT', '/srv/media/library/2026/photos/originals/archive1234567'), false);
    assert.equal(looksSecret('TZ', ''), false);
  });
});

describe('sock proxy wiring (R1)', () => {
  // p15 (watchtower row): the proxy is root with every capability dropped, so in a folder a non-root Quietus made
  // with 0755 it could not create its socket: "the docker socket proxy did not start", and the stack was not rehearsed.
  it('the socket folder is writable by the proxy whoever Quietus runs as, whatever the umask', async () => {
    const dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'qreh-sock-')), 'sock');
    const old = process.umask(0o077);
    try {
      await makeSockDir(dir);
    } finally {
      process.umask(old);
    }
    assert.equal((await stat(dir)).mode & 0o7777, 0o777);
  });
  // p15 (watchtower row): the stopped proxy leaves its socket file behind. The runner waits for that file before it
  // starts the stack, so with the old file still there it did not wait, and a service started first got the dead
  // socket for good ("503 Service Unavailable" from the stack's own socket proxy). Each start begins with no file.
  it('a socket file left by the stopped proxy is removed before the proxy starts again', async () => {
    const dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'qreh-sock-')), 'sock');
    await makeSockDir(dir);
    await writeFile(path.join(dir, 'docker.sock'), '');
    await makeSockDir(dir);
    assert.deepEqual(await readdir(dir), []);
  });
  it('is sealed: no network, real socket read-only, read-only root; users get the scratch socket', () => {
    const c = addSockProxy({ services: { traefik: { volumes: [] } } }, 'r1', 'img', '/scratch/r1/sock', { traefik: '/var/run/docker.sock' });
    const s = c.services[SOCK_SERVICE] as Record<string, unknown>;
    assert.equal(s.network_mode, 'none');
    assert.equal(s.read_only, true);
    assert.deepEqual((s.volumes as { source: string; read_only?: boolean }[])[0], { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', read_only: true });
    assert.deepEqual(c.services.traefik?.volumes, [{ type: 'bind', source: '/scratch/r1/sock/docker.sock', target: '/var/run/docker.sock' }]);
  });
});

describe('redact', () => {
  it('masks secret values and URL credentials', () => {
    assert.equal(redact('connect postgres://app:hunter2@db/x with supersecret', ['supersecret']), 'connect postgres://***@db/x with ***');
  });
});

/** A docker CLI fake answering by command; records every call. */
function fakeDocker(answers: (args: string[]) => string | undefined): { run: DockerRun; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args);
      // Like real Compose: `up` on a copy definition Compose would refuse fails here too (c01 P1).
      const f = args[0] === 'compose' && args.includes('up') ? args[args.indexOf('-f') + 1] : undefined;
      const bad = f ? composeRefusal(JSON.parse(await readFile(f, 'utf8'))) : null;
      if (bad) throw new Error(bad);
      return answers(args) ?? '';
    },
  };
}

describe('runner', () => {
  it('settle: healthy settles, a quick non-zero exit is the fast-fail case, exit 0 is a one-shot', async () => {
    let t = Date.parse('2026-12-10T00:00:00Z');
    const started = new Date(t).toISOString();
    const state = (Name: string, State: Record<string, unknown>) => ({ Name, Image: 'x', Config: { Image: 'x' }, State: { StartedAt: started, ExitCode: 0, ...State }, RestartCount: 0 });
    const { run } = fakeDocker((a) =>
      a[0] === 'inspect'
        ? JSON.stringify([state('/q-app', { Status: 'running', Health: { Status: 'healthy' } }), state('/q-new', { Status: 'exited', ExitCode: 1 }), state('/q-init', { Status: 'exited', ExitCode: 0 })])
        : undefined,
    );
    const r = new RehearsalRunner({
      run, logs: async () => 'ERROR boom', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store: memStore(), owner: 'me',
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', sleep: async () => undefined, now: () => (t += 1000),
    });
    const out = await r.settle(['q-app', 'q-new', 'q-init'], ['app', 'new', 'init'], 300, 30);
    assert.deepEqual(out.map((s) => [s.service, s.settled, s.exitedFast ?? false, s.oneShot ?? false]), [['app', true, false, false], ['new', false, true, false], ['init', true, false, true]]);
    assert.deepEqual(out[0]?.logLines, ['ERROR boom']);
  });

  it('P1: a candidate exiting 0 where the baseline stayed up did not settle, and the result is failed', async () => {
    let t = Date.parse('2026-12-10T00:00:00Z');
    const started = new Date(t).toISOString();
    let candidateUp = false;
    const { run } = fakeDocker((a) =>
      a[0] === 'inspect'
        ? JSON.stringify([{ Name: '/q-app', Image: 'x', Config: { Image: 'x' }, State: candidateUp ? { Status: 'exited', ExitCode: 0, StartedAt: started } : { Status: 'running', ExitCode: 0, StartedAt: started, Health: { Status: 'healthy' } }, RestartCount: 0 }])
        : undefined,
    );
    const r = new RehearsalRunner({
      run, logs: async () => '', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store: memStore(), owner: 'me',
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', sleep: async () => undefined, now: () => (t += 1000),
    });
    const baseline = await r.settle(['q-app'], ['app'], 300);
    assert.equal(baseline[0]?.oneShot, undefined);
    candidateUp = true;
    const oneShots = new Set(baseline.filter((s) => s.oneShot).map((s) => s.service));
    const candidate = await r.settle(['q-app'], ['app'], 300, undefined, undefined, oneShots);
    assert.equal(candidate[0]?.settled, false);
    assert.equal(decide({ baseline, candidate, notRehearsed: [], notes: [], advisory: [] }).result, 'failed');
    // Without the baseline's answer (old behaviour) exit 0 would have settled: the oneShots set is what changes it.
    assert.equal((await r.settle(['q-app'], ['app'], 300))[0]?.settled, true);
  });

  it('C02 round 3: a protected stack with a postgres service gets its dump step (rehearse is allowed); cleanup runs on the copy only', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qreh-run-'));
    const stacksDir = path.join(root, 'stacks');
    const data = path.join(root, 'pgdata');
    await mkdir(path.join(stacksDir, 's1'), { recursive: true });
    await mkdir(data);
    const reh = path.join(root, 'reh');
    await mkdir(reh);
    await writeFile(path.join(stacksDir, 's1', 'compose.yml'), 'services:\n  db:\n    image: postgres:16\n');
    const config = { services: { db: { image: 'postgres:16', environment: { POSTGRES_PASSWORD: 'supersecret' }, volumes: [{ type: 'bind', source: data, target: '/var/lib/postgresql/data' }] } } };
    let rowAtCleanup: unknown = 'never';
    let runId = '';
    const { run, calls } = fakeDocker((a) => {
      if (a[0] === 'ps' && rowAtCleanup === 'never') rowAtCleanup = store.get('s1', runId)?.finishedAt;
      if (a[0] === 'compose' && a.includes('config')) return JSON.stringify(config);
      if (a[0] === 'inspect') return JSON.stringify([{ Name: '/s1-db-1', Image: 'sha256:img', Config: { Image: 'postgres:16', Env: ['POSTGRES_PASSWORD=supersecret'] }, State: { Status: 'running', StartedAt: '', ExitCode: 0 }, RestartCount: 0 }]);
      if (a[0] === 'image') return JSON.stringify([`postgres@${DIGEST}`]);
      if (a[0] === 'run') return 'fstype:ext4\nsniffed\nhit:/src/PG_VERSION\n12\t/src\ndu-rc:0\n';
      return undefined;
    });
    const store = memStore();
    const stack = makeStack({ name: 's1', tags: ['protected'], containers: [makeContainer({ name: 's1-db-1', serviceName: 'db' })] });
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({ rehearsalDir: reh }) as QuietusSettings, getStack: () => stack }, store, locks: new OperationLockManager(),
      stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me',
    });
    const { id, done } = runner.start({ stack: 's1', service: 'db', newDigest: `sha256:${'b'.repeat(64)}` });
    runId = id;
    const rep = await done;
    // The guard allows rehearse on a protected stack (spec-phase-13), so the dump step is planned and not refused:
    // the run goes on to write the copy definition (network ls), where this fake's empty network list stops it.
    assert.deepEqual(rep.mounts, [{ svc: 'db', target: '/var/lib/postgresql/data', cls: 'db-dump' }]);
    assert.doesNotMatch(rep.reasons.join('\n'), /protected stack/);
    assert.ok(calls.some((c) => c[0] === 'network' && c[1] === 'ls'), `went past the plan: ${rep.reasons.join('; ')}`);
    assert.equal(rep.oldDigest, `postgres@${DIGEST}`);
    assert.ok(!calls.some((c) => c[0] === 'compose' && c.includes('up')), 'no copy started');
    assert.ok(calls.some((c) => c[0] === 'ps' && c.includes('label=quietus.rehearsal.owner=me')), 'the per-run sweep ran');
    assert.ok(!JSON.stringify(store.get('s1', id)).includes('supersecret'));
    assert.equal(store.get('s1', id)?.result, 'not rehearsed');
    // The row is written after cleanup (finished = the copy is gone), and the cleanup lines are in its log.
    assert.equal(rowAtCleanup, null);
    assert.ok(rep.log.some((l) => l.startsWith('cleanup:')));
  });

  it('rehearsals are off until the rehearsal dir is set', async () => {
    const store = memStore();
    const runner = new RehearsalRunner({
      run: fakeDocker(() => undefined).run, db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store,
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', owner: 'me',
    });
    const rep = await runner.start({ stack: 's1', service: 'db' }).done;
    assert.deepEqual(rep.reasons, ['not rehearsed: rehearsals are off: no rehearsal folder is set (Settings, Rehearsed updates)']);
  });

  it("the row's old is the live service's digest at start (image id with no digest), even when the run is refused", async () => {
    const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-db-1', serviceName: 'db' })] });
    for (const [digests, want] of [[[`postgres@${DIGEST}`], `postgres@${DIGEST}`], [[], 'sha256:img']] as const) {
      const store = memStore();
      const { run } = fakeDocker((a) => {
        if (a[0] === 'inspect') return JSON.stringify([{ Name: '/s1-db-1', Image: 'sha256:img', Config: { Image: 'postgres:16' }, State: { Status: 'running', StartedAt: '', ExitCode: 0 } }]);
        if (a[0] === 'image') return JSON.stringify(digests);
        return undefined;
      });
      const runner = new RehearsalRunner({
        run, db: { getSettings: () => ({}) as QuietusSettings, getStack: () => stack }, store,
        locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', owner: 'me',
      });
      const { id, done } = runner.start({ stack: 's1', service: 'db' });
      const rep = await done;
      assert.match(rep.reasons.join(), /rehearsals are off/);
      assert.equal(store.get('s1', id)?.oldDigest, want);
    }
  });

  it('C01-ui P3-3: a hung inspect of the live service does not hold up a refusal (liveOld is capped)', async () => {
    const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-db-1', serviceName: 'db' })] });
    const store = memStore();
    const run: DockerRun = (a) => (a[0] === 'inspect' ? new Promise<string>(() => {}) : Promise.resolve(''));
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({}) as QuietusSettings, getStack: () => stack }, store,
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', owner: 'me', liveOldMs: 50,
    });
    const t0 = Date.now();
    const { id, done } = runner.start({ stack: 's1', service: 'db' });
    // The cap's timer is unref'd and the inspect never answers, so hold the event loop open as the real server does.
    const alive = setInterval(() => {}, 1_000);
    const rep = await done.finally(() => clearInterval(alive));
    assert.match(rep.reasons.join(), /rehearsals are off/);
    assert.ok(Date.now() - t0 < 2_000, `refusal took ${Date.now() - t0} ms`);
    assert.equal(store.get('s1', id)?.oldDigest ?? null, null);
  });
});

describe('rehearsal routes', () => {
  const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-db-1', serviceName: 'db' })] });
  const setup = () => {
    const store = memStore();
    const locks = new OperationLockManager();
    const started: unknown[] = [];
    const runner = new RehearsalRunner({
      run: fakeDocker(() => undefined).run, db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store,
      locks, stacksDir: '/x', selfImage: async () => 'img', owner: 'me',
    });
    runner.start = (req) => {
      started.push(req);
      store.start({ id: 'r1', stack: 's1', service: 'db', oldDigest: null, newDigest: null, network: 'sealed' });
      return { id: 'r1', done: new Promise<RehearsalReport>(() => undefined) };
    };
    const app = createRehearsalRoutes({ runner, store, locks, guard: () => null, getStack: (n) => (n === 's1' ? stack : undefined) });
    const post = (name: string, body: unknown) => app.request(`/stacks/${name}/rehearse`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    return { app, post, locks, started };
  };
  it('validates, starts in the background, lists and reads', async () => {
    const { app, post, started } = setup();
    assert.equal((await post('nope', { service: 'db' })).status, 404);
    assert.equal((await post('s1', { service: 'web' })).status, 400);
    assert.equal((await post('s1', { service: 'db', newDigest: 'latest' })).status, 400);
    assert.equal((await post('s1', { service: 'db', network: 'host' })).status, 400);
    const ok = await post('s1', { service: 'db', newDigest: DIGEST });
    assert.equal(ok.status, 202);
    assert.deepEqual(await ok.json(), { id: 'r1' });
    assert.deepEqual(started, [{ stack: 's1', service: 'db', newDigest: DIGEST }]);
    const list = (await (await app.request('/stacks/s1/rehearsals')).json()) as { rehearsals: { id: string }[] };
    assert.deepEqual(list.rehearsals.map((r) => r.id), ['r1']);
    assert.equal((await app.request('/stacks/s1/rehearsals/r1')).status, 200);
    assert.equal((await app.request('/stacks/s1/rehearsals/zz')).status, 404);
  });
  it('one rehearsal at a time', async () => {
    const { post, locks } = setup();
    let release = (): void => undefined;
    const held = locks.withGlobalLock(LOCK_KEY, 'rehearsal x', () => new Promise<void>((r) => (release = r)));
    assert.equal((await post('s1', { service: 'db' })).status, 409);
    release();
    await held;
  });
  it('cancel: 404 unknown, 409 not running, 202 running; the run ends through the same cleanup', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qreh-cancel-'));
    const stacksDir = path.join(root, 'stacks');
    await mkdir(path.join(stacksDir, 's1'), { recursive: true });
    await writeFile(path.join(stacksDir, 's1', 'compose.yml'), 'services:\n  db:\n    image: postgres:16\n');
    const reh = path.join(root, 'reh');
    await mkdir(reh);
    let open = (): void => undefined;
    const gate = new Promise<void>((r) => (open = r));
    let configAsked = (): void => undefined;
    const asked = new Promise<void>((r) => (configAsked = r));
    const calls: string[][] = [];
    const run: DockerRun = async (a) => {
      calls.push(a);
      if (a[0] === 'compose' && a.includes('config')) {
        configAsked();
        await gate;
        return JSON.stringify({ services: { db: { image: 'postgres:16' } } });
      }
      if (a[0] === 'inspect') return JSON.stringify([{ Name: '/s1-db-1', Image: 'sha256:img', Config: { Image: 'postgres:16', Env: [] }, State: { Status: 'running', StartedAt: '', ExitCode: 0 }, RestartCount: 0 }]);
      if (a[0] === 'image') return JSON.stringify([`postgres@${DIGEST}`]);
      if (a[0] === 'network' && a[1] === 'inspect') return '[]';
      return '';
    };
    const store = memStore();
    const s1 = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-db-1', serviceName: 'db' })] });
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({ rehearsalDir: reh }) as QuietusSettings, getStack: () => s1 }, store, locks: new OperationLockManager(),
      stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me',
    });
    const app = createRehearsalRoutes({ runner, store, locks: new OperationLockManager(), guard: () => null, getStack: () => s1 });
    const cancel = (id: string) => app.request(`/stacks/s1/rehearsals/${id}/cancel`, { method: 'POST' });
    assert.equal((await cancel('zz')).status, 404);
    const { id, done } = runner.start({ stack: 's1', service: 'db' });
    await asked;
    assert.equal((await cancel(id)).status, 202);
    open();
    const rep = await done;
    assert.deepEqual(rep.reasons, ['not rehearsed: cancelled by the owner']);
    assert.equal(rep.dryRun, true);
    // The copy definition was written, so the finally path took the copy down by its own file, then swept.
    const file = path.join(reh, 'qreh', id, 'baseline.json');
    assert.ok(calls.some((c) => c.join(' ') === `compose -p qreh-${id} -f ${file} down -v --remove-orphans`));
    assert.ok(!calls.some((c) => c[0] === 'compose' && c.includes('up')), 'no copy started');
    assert.equal((await cancel(id)).status, 409);
  });
});

describe('c01-runner review fixes', () => {
  const settled = (service: string) => ({ service, settled: true, settleS: 1, restarts: 0, logLines: [] });

  it('P0: isFilesystemRoot reads mountinfo (escaped paths, bind mounts of a sub folder are not roots)', () => {
    const info = [
      '29 1 8:1 / / rw - ext4 /dev/sda1 rw',
      '40 29 9:0 / /mnt/pool rw - ext4 /dev/md0 rw',
      '41 29 9:0 /lab/reh /mnt/pool/lab/reh rw - ext4 /dev/md0 rw',
      '42 29 9:0 /photos /mnt/photo\\040lib rw - ext4 /dev/md0 rw',
    ].join('\n');
    assert.equal(isFilesystemRoot('/mnt/pool', info), true);
    assert.equal(isFilesystemRoot('/mnt/pool/lab/reh', info), false);
    assert.equal(isFilesystemRoot('/mnt/photo lib', info), false);
    assert.equal(isFilesystemRoot('/mnt/pool/lab', info), false);
    assert.equal(isFilesystemRoot('/', info), true);

    // checkRehearsalDir itself: test/rehearsal-confinement.test.ts.
  });

  it('P0: a live mount inside the rehearsal dir is refused before anything is copied', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qreh-inside-'));
    const stacksDir = path.join(root, 'stacks');
    await mkdir(path.join(stacksDir, 's1'), { recursive: true });
    await writeFile(path.join(stacksDir, 's1', 'compose.yml'), 'services:\n  app:\n    image: app:1\n');
    const data = path.join(root, 'photos');
    await mkdir(data);
    const config = { services: { app: { image: 'app:1', volumes: [{ type: 'bind', source: data, target: '/photos' }] } } };
    const { run, calls } = fakeDocker((a) => {
      if (a[0] === 'compose' && a.includes('config')) return JSON.stringify(config);
      if (a[0] === 'inspect') return JSON.stringify([{ Name: '/s1-app-1', Image: 'sha256:img', Config: { Image: 'app:1', Env: [] }, State: { Status: 'running', StartedAt: '', ExitCode: 0 }, RestartCount: 0 }]);
      if (a[0] === 'image') return JSON.stringify([`app@${DIGEST}`]);
      if (a[0] === 'run') return 'fstype:ext4\nsniffed\n12\t/src\ndu-rc:0\n';
      return undefined;
    });
    const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({ rehearsalDir: root }) as QuietusSettings, getStack: () => stack }, store: memStore(), locks: new OperationLockManager(),
      stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me',
    });
    const rep = await runner.start({ stack: 's1', service: 'app' }).done;
    assert.match(rep.reasons.join('\n'), /live data .*photos is inside the rehearsal dir/);
    assert.ok(!calls.some((c) => c[0] === 'run' && c.includes('cp')), 'nothing copied');
    assert.ok(existsSync(data));
  });

  it('P3: host routes from /proc/net/route count as subnets in use (default route left out)', () => {
    const route = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t0101A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
      'wg0\t0000D50A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    ].join('\n');
    assert.deepEqual(parseProcRoute(route), ['192.168.0.0/24', '10.213.0.0/16']);
    assert.throws(() => allocateSubnets('10.213.0.0/16', parseProcRoute(route), 1), /is full/);
  });

  it('P3: a dry run is labelled and never counts toward an auto-update', () => {
    const d = decide({ baseline: [settled('app')], candidate: [settled('app')], notRehearsed: [], notes: [], advisory: [], dryRun: true });
    assert.equal(d.result, 'passed');
    assert.equal(d.countsForAutoUpdate, false);
    assert.match(summaryLines(d, { classes: [], notes: [], advisory: [], notRehearsed: [] })[0] ?? '', /^dry run/);
    assert.equal(decide({ baseline: [settled('app')], candidate: [settled('app')], notRehearsed: [], notes: [], advisory: [] }).countsForAutoUpdate, true);
  });

  it('P2: an empty dump with an unknown live count is not rehearsed', () => {
    assert.match(checkLoad({ tables: 0, complete: true }, 0, null) ?? '', /no tables and the live table count is unknown/);
    assert.equal(checkLoad({ tables: 0, complete: true }, 0, 0), null);
  });

  it('P3: the dump runs under timeout inside the container and stops at the free-space bound', async () => {
    assert.deepEqual(inContainerTimeout(110, ['psql', '-c', 'x']), ['timeout', '-s', 'KILL', '110', 'psql', '-c', 'x']);
    const bin = await mkdtemp(path.join(os.tmpdir(), 'qreh-bin-'));
    const argsFile = path.join(bin, 'args');
    await writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" > ${argsFile}\nyes xxxxxxxxxxxxxxxx | head -c 200000\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    try {
      await assert.rejects(dumpToFile('live-db', ['pg_dumpall'], path.join(bin, 'out.sql'), 60_000, 1000), /passed 0 MB, the free-space bound/);
    } finally {
      process.env.PATH = oldPath;
    }
    assert.equal((await readFile(argsFile, 'utf8')).trim(), 'exec live-db timeout -s KILL 50 pg_dumpall');
  });

  it('P2: exit 0 settles only a service whose LIVE container is a one-shot (exited 0, or exited with no restart policy; never running)', async () => {
    const live = (Status: string, ExitCode: number, Name?: string) => ({ State: { Status, ExitCode, StartedAt: '' }, HostConfig: Name === undefined ? null : { RestartPolicy: { Name } } });
    assert.equal(liveOneShot(live('exited', 0, 'unless-stopped')), true);
    // Running is never a one-shot, with or without a restart policy (c01-runner review 3 P2).
    assert.equal(liveOneShot(live('running', 0, 'no')), false);
    assert.equal(liveOneShot(live('running', 0, '')), false);
    assert.equal(liveOneShot(live('running', 0)), false);
    assert.equal(liveOneShot(live('exited', 1, 'no')), true);
    assert.equal(liveOneShot(live('exited', 2)), true);
    assert.equal(liveOneShot(live('running', 0, 'unless-stopped')), false);
    assert.equal(liveOneShot(live('exited', 1, 'always')), false);

    // A live service up under a restart policy whose baseline copy exits 0: the baseline did not settle.
    let t = Date.parse('2026-12-10T00:00:00Z');
    const started = new Date(t).toISOString();
    const { run } = fakeDocker((a) => (a[0] === 'inspect' ? JSON.stringify([{ Name: '/q-app', Image: 'x', Config: { Image: 'x' }, State: { Status: 'exited', ExitCode: 0, StartedAt: started }, RestartCount: 0 }]) : undefined));
    const r = new RehearsalRunner({
      run, logs: async () => '', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store: memStore(), owner: 'me',
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', sleep: async () => undefined, now: () => (t += 1000),
    });
    const liveOneShots = new Set([['app', live('running', 0, 'unless-stopped')] as const].filter(([, c]) => liveOneShot(c)).map(([s]) => s));
    const baseline = await r.settle(['q-app'], ['app'], 300, undefined, undefined, liveOneShots);
    assert.equal(baseline[0]?.settled, false);
    assert.equal(decide({ baseline, candidate: null, notRehearsed: [], notes: [], advisory: [] }).result, 'not rehearsed');
    assert.equal((await r.settle(['q-app'], ['app'], 300, undefined, undefined, new Set(['app'])))[0]?.settled, true);
    // p15: a baseline one-shot that exits non-zero keeps its exit code for the reason; a settled one has none.
    assert.equal(baseline[0]?.exitCode, undefined);
    const failing = fakeDocker((a) => (a[0] === 'inspect' ? JSON.stringify([{ Name: '/q-app', Image: 'x', Config: { Image: 'x' }, State: { Status: 'exited', ExitCode: 1, StartedAt: started }, RestartCount: 0 }]) : undefined));
    const r2 = new RehearsalRunner({
      run: failing.run, logs: async () => 'Error: connect ECONNREFUSED', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store: memStore(), owner: 'me',
      locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', sleep: async () => undefined, now: () => (t += 1000),
    });
    const exited = await r2.settle(['q-app'], ['app'], 300, undefined, undefined, new Set(['app']));
    assert.deepEqual([exited[0]?.settled, exited[0]?.exitCode], [false, 1]);
    assert.match(decide({ baseline: exited, candidate: null, notRehearsed: [], notes: [], advisory: [] }).reasons[0] ?? '', /app exited with code 1; its last log lines: "Error: connect ECONNREFUSED"/);
  });

  it('p15: a service that live would restart is started again after a non-zero exit, baseline and candidate alike, until the settle ceiling', async () => {
    const policy = (Name: string) => ({ State: { Status: 'running', ExitCode: 0, StartedAt: '' }, HostConfig: { RestartPolicy: { Name } } });
    assert.deepEqual(['always', 'unless-stopped', 'on-failure', 'no', ''].map((p) => liveRestarts(policy(p))), [true, true, true, false, false]);
    assert.equal(liveRestarts({ State: { Status: 'running', ExitCode: 0, StartedAt: '' } }), false);

    // `upAfter` starts: the copy exits 1 until it was started again that many times (its database was not ready yet).
    const copy = (upAfter: number) => {
      let t = Date.parse('2026-12-10T00:00:00Z');
      const began = t;
      const started = new Date(t).toISOString();
      const starts: string[] = [];
      const { run } = fakeDocker((a) => {
        if (a[0] === 'start') {
          starts.push(a[1] ?? '');
          return '';
        }
        if (a[0] !== 'inspect') return undefined;
        const State = starts.length >= upAfter ? { Status: 'running', ExitCode: 0, StartedAt: started, Health: { Status: 'healthy' } } : { Status: 'exited', ExitCode: 1, StartedAt: started };
        return JSON.stringify([{ Name: '/q-app', Image: 'x', Config: { Image: 'x' }, State, RestartCount: 0 }]);
      });
      const r = new RehearsalRunner({
        run, logs: async () => 'Error: connect ECONNREFUSED', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store: memStore(), owner: 'me',
        locks: new OperationLockManager(), stacksDir: '/x', selfImage: async () => 'img', sleep: async () => undefined, now: () => (t += 1000),
      });
      return { r, starts, tookS: () => (t - began) / 1000 };
    };
    const restarts = new Set(['app']);

    // Baseline: the old image lost the start race twice, then came up, as it does live under its restart policy.
    const raced = copy(2);
    const baseline = await raced.r.settle(['q-app'], ['app'], 300, undefined, undefined, undefined, restarts);
    assert.deepEqual([baseline[0]?.settled, baseline[0]?.restarts, baseline[0]?.exitCode, raced.starts], [true, 2, undefined, ['q-app', 'q-app']]);
    // The same race on the candidate: started again too, not called a fast exit.
    const racedNew = copy(1);
    const candidate = await racedNew.r.settle(['q-app'], ['app'], 300, 30, undefined, undefined, restarts);
    assert.deepEqual([candidate[0]?.settled, candidate[0]?.restarts, candidate[0]?.exitedFast], [true, 1, undefined]);

    // A baseline that never comes up still ends at the ceiling, with its exit code for the reason.
    const dead = copy(Infinity);
    const never = await dead.r.settle(['q-app'], ['app'], 300, undefined, undefined, undefined, restarts);
    assert.deepEqual([never[0]?.settled, never[0]?.exitCode, dead.tookS() >= 300, dead.starts.length > 1], [false, 1, true, true]);
    assert.match(decide({ baseline: never, candidate: null, notRehearsed: [], notes: [], advisory: [] }).reasons[0] ?? '', /the baseline did not settle \(app exited with code 1/);
    // A candidate that crash-loops fails at the ceiling, and still as "exits": the runner then starts the old image again.
    const loop = copy(Infinity);
    const looping = await loop.r.settle(['q-app'], ['app'], 300, 30, undefined, undefined, restarts);
    assert.deepEqual([looping[0]?.settled, looping[0]?.exitedFast, loop.tookS() >= 300], [false, true, true]);
    const d = decide({ baseline, candidate: looping, oldRunsAgain: true, notRehearsed: [], notes: [], advisory: [] });
    assert.deepEqual([d.result, d.reasons[0]], ['failed', 'new image exits on this data, old image still runs (app)']);

    // p15 round 3: the candidate is started again only for three times the baseline's settle time (at least 60 s), so
    // a plainly failing swap does not wait for the ceiling; the baseline keeps the whole ceiling (`never`, above).
    const ran = (settleS: number | null) => ({ settleS });
    assert.deepEqual(
      [restartWindowS([ran(2)], 300), restartWindowS([ran(69), ran(5)], 300), restartWindowS([ran(250)], 300), restartWindowS([ran(null)], 300), restartWindowS([ran(10)], 30)],
      [60, 207, 300, 60, 30],
    );
    const bounded = copy(Infinity);
    const quick = await bounded.r.settle(['q-app'], ['app'], 300, 30, undefined, undefined, restarts, 60);
    assert.deepEqual([quick[0]?.settled, quick[0]?.exitedFast, bounded.tookS() >= 60, bounded.tookS() < 90], [false, true, true, true]);
    // Slow but inside the window: a candidate that comes up at its 20th start is still not a fast exit.
    const slow = copy(20);
    const late = await slow.r.settle(['q-app'], ['app'], 300, 30, undefined, undefined, restarts, 60);
    assert.deepEqual([late[0]?.settled, late[0]?.exitedFast], [true, undefined]);

    // A service with no restart policy live is not started again: its exit stays final (and fast, for a candidate).
    const final = copy(1);
    const noPolicy = await final.r.settle(['q-app'], ['app'], 300, 30);
    assert.deepEqual([noPolicy[0]?.settled, noPolicy[0]?.exitedFast, final.starts], [false, true, []]);
  });

  it('p15 round 5: a candidate that settled after more restarts than the baseline is a note on the verdict', () => {
    const run = (service: string, restarts: number, settled = true) => ({ service, settled, settleS: settled ? 5 : null, restarts, logLines: [] });
    const baseline = [run('db', 1), run('app', 0), run('web', 2), run('job', 0)];
    // Same or fewer restarts: nothing. Not settled: the pass rule's own reason, not a note.
    assert.deepEqual(restartNotes(baseline, [run('db', 3), run('app', 1), run('web', 2), run('job', 4, false)]), [
      'db settled after 3 restarts on the new image; the old image needed 1',
      'app settled after 1 restart on the new image; the old image needed 0',
    ]);
    const more = [run('db', 3), run('app', 0), run('web', 2), run('job', 0)];
    assert.equal(decide({ baseline, candidate: more, oldRunsAgain: true, notRehearsed: [], notes: restartNotes(baseline, more), advisory: [] }).result, 'passed with notes');
    assert.equal(decide({ baseline, candidate: baseline, oldRunsAgain: true, notRehearsed: [], notes: restartNotes(baseline, baseline), advisory: [] }).result, 'passed');
  });

  it('P3: the host-route helper runs with no capabilities, no new privileges, read-only, as nobody', () => {
    assert.deepEqual(routeHelperArgs('abc', 'me', 'img'), [
      'run', '--rm', '--network', 'host', '--label', 'quietus.rehearsal=abc', '--label', 'quietus.rehearsal.owner=me',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--user', '65534:65534',
      '--entrypoint', 'cat', 'img', '/proc/net/route',
    ]);
  });

  it('P2: a rehearsal dir inside a live mount is refused; the report keeps countsForAutoUpdate', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qreh-under-'));
    const stacksDir = path.join(root, 'stacks');
    await mkdir(path.join(stacksDir, 's1'), { recursive: true });
    await writeFile(path.join(stacksDir, 's1', 'compose.yml'), 'services:\n  app:\n    image: app:1\n');
    const data = path.join(root, 'data');
    const dir = path.join(data, 'reh');
    await mkdir(dir, { recursive: true });
    const config = { services: { app: { image: 'app:1', volumes: [{ type: 'bind', source: data, target: '/data' }] } } };
    const { run, calls } = fakeDocker((a) => {
      if (a[0] === 'compose' && a.includes('config')) return JSON.stringify(config);
      if (a[0] === 'inspect') return JSON.stringify([{ Name: '/s1-app-1', Image: 'sha256:img', Config: { Image: 'app:1', Env: [] }, State: { Status: 'running', StartedAt: '', ExitCode: 0 }, RestartCount: 0 }]);
      if (a[0] === 'image') return JSON.stringify([`app@${DIGEST}`]);
      if (a[0] === 'run') return 'fstype:ext4\nsniffed\n12\t/src\ndu-rc:0\n';
      return undefined;
    });
    const store = memStore();
    const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({ rehearsalDir: dir }) as QuietusSettings, getStack: () => stack }, store, locks: new OperationLockManager(),
      stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me',
    });
    const { id, done } = runner.start({ stack: 's1', service: 'app' });
    const rep = await done;
    assert.match(rep.reasons.join('\n'), /the rehearsal dir .*reh is inside live data .*data; use a folder of its own/);
    assert.ok(!calls.some((c) => c[0] === 'run' && c.includes('cp')), 'nothing copied');
    assert.equal(rep.countsForAutoUpdate, false);
    assert.equal((store.get('s1', id)?.report as RehearsalReport | undefined)?.countsForAutoUpdate, false);
  });

  it('P3: cancel kills the Docker call in flight (its signal aborts) and the run ends cancelled', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qreh-cancel-'));
    await mkdir(path.join(root, 's1'));
    await writeFile(path.join(root, 's1', 'compose.yml'), 'services:\n  app:\n    image: app:1\n');
    let seen: AbortSignal | undefined;
    let reached: () => void = () => undefined;
    const inFlight = new Promise<void>((r) => (reached = r));
    const run: DockerRun = (args, _t, signal) => {
      if (args[0] === 'compose' && args.includes('config')) {
        seen = signal;
        reached();
        // Like execFile with a signal: rejects only when aborted.
        return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('The operation was aborted'))));
      }
      return Promise.resolve('');
    };
    const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
    const runner = new RehearsalRunner({
      run, db: { getSettings: () => ({ rehearsalDir: root }) as QuietusSettings, getStack: () => stack }, store: memStore(), locks: new OperationLockManager(),
      stacksDir: root, selfImage: async () => 'img', checkDir: async () => null, owner: 'me',
    });
    const { id, done } = runner.start({ stack: 's1', service: 'app' });
    // Ends early (with its reason) if the run never reaches the call, instead of hanging the suite.
    const early = await Promise.race([inFlight.then(() => null), done]);
    assert.equal(early, null, JSON.stringify(early?.reasons));
    assert.equal(runner.cancel(id), true);
    const rep = await done;
    assert.equal(seen?.aborted, true);
    assert.deepEqual(rep.reasons, ['not rehearsed: cancelled by the owner']);
  });
});
