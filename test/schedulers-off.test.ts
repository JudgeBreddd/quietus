import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { schedulersOff, startBackground } from '../src/server/background.js';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { DockerClient } from '../src/server/docker.js';
import { OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { helperOwnerLabel, instanceId, sandboxDataDir } from '../src/server/sandbox.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { tmpDir } from './helpers/tmp.js';

// P15-0: QUIETUS_SCHEDULERS=off. The real monitor, worker, backup manager and updater over a fake Docker, so a timer
// counted here is one the real server would register.
interface Rig {
  docker: FakeDocker;
  /** Delays of every setInterval / setTimeout call made while the rig is in place. */
  intervals: number[];
  timeouts: number[];
  /** `docker` CLI calls of the rehearsal sweep (run) and of the sandbox sweep (exec). */
  cli: string[][];
  asked: string[];
  /** Whether the queue's worker was started. */
  agents: () => boolean;
  start: (env: NodeJS.ProcessEnv, helper?: boolean) => Promise<void>;
}

function rig(t: TestContext, docker: FakeDocker): Rig {
  const dir = tmpDir(t, 'qsched-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(stacksDir);
  const dataBefore = process.env.QUIETUS_DATA_DIR;
  process.env.QUIETUS_DATA_DIR = path.join(dir, 'data'); // the sweeps read this Quietus's instance id from it
  const db = new QuietusDB(path.join(dir, 'q.db'));
  const r: Rig = { docker, intervals: [], timeouts: [], cli: [], asked: [], agents: () => false, start: async () => undefined };
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const updater = new StackUpdater(db, docker, backups, stacksDir);
  const worker = new WorkQueueWorker(db, docker, updater, new EventHub(), 'http://quietus-api:8088', 'http://x', {
    exec: async (_file, args) => {
      r.cli.push(args);
      return { stdout: '', stderr: '' };
    },
    selfRef: 'self',
  });
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const started = t.mock.method(worker, 'start');
  r.agents = () => started.mock.callCount() > 0;

  const real = { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout };
  const handles: NodeJS.Timeout[] = [];
  const spy = (kind: 'setInterval' | 'setTimeout', into: number[]) =>
    ((fn: () => void, ms?: number) => {
      into.push(ms ?? 0);
      const h = real[kind](fn, ms);
      handles.push(h);
      return h;
    }) as typeof setInterval;
  globalThis.setInterval = spy('setInterval', r.intervals);
  Reflect.set(globalThis, 'setTimeout', spy('setTimeout', r.timeouts));
  t.after(() => {
    globalThis.setInterval = real.setInterval;
    globalThis.setTimeout = real.setTimeout;
    for (const h of handles) clearTimeout(h); // clearTimeout also clears an interval
    if (dataBefore === undefined) delete process.env.QUIETUS_DATA_DIR;
    else process.env.QUIETUS_DATA_DIR = dataBefore;
  });

  const job = (name: string) => async () => {
    r.asked.push(name);
  };
  r.start = async (env, helper = false) =>
    startBackground(
      {
        helper,
        stacksDir,
        db,
        docker,
        locks: new OperationLockManager(),
        monitor,
        worker,
        backups,
        updater,
        run: async (args) => {
          r.cli.push(args);
          return '';
        },
        changed: () => undefined,
        refreshStatsCache: job('stats'),
        syncWud: job('wud'),
        checkFloatingTags: job('floating'),
        briefingTick: job('briefing'),
        movesWhole: Promise.resolve(),
        moveTick: job('move'),
        moveDaily: job('move-daily'),
      },
      schedulersOff(env),
    );
  return r;
}

/** Lets the jobs a start fired without awaiting (the sweeps, the first discovery sync) run to their end. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await new Promise((res) => setImmediate(res));
};

describe('QUIETUS_SCHEDULERS=off (P15-0)', () => {
  it('off: no timer is registered and the boot path makes no Docker call at all', async (t) => {
    const r = rig(t, new FakeDocker()); // no override: any Docker call throws and is recorded
    const lines: string[] = [];
    t.mock.method(console, 'log', (m: string) => void lines.push(m));
    await r.start({ QUIETUS_SCHEDULERS: 'off' });
    await settle();
    assert.deepEqual(r.intervals, [], 'setInterval calls');
    assert.deepEqual(r.timeouts, [], 'setTimeout calls');
    assert.deepEqual(r.docker.called(), [], 'Docker client calls');
    assert.deepEqual(r.cli, [], 'docker CLI calls of the sweeps');
    assert.equal(lines.filter((l) => l.includes('QUIETUS_SCHEDULERS=off')).length, 1, 'one line says they are off');
  });

  it('off is read whatever its case or padding', async (t) => {
    const r = rig(t, new FakeDocker());
    t.mock.method(console, 'log', () => undefined);
    await r.start({ QUIETUS_SCHEDULERS: ' OFF ' });
    await settle();
    assert.deepEqual([r.intervals, r.timeouts, r.docker.called(), r.cli], [[], [], [], []]);
  });

  for (const [what, env] of [['unset', {}], ['empty', { QUIETUS_SCHEDULERS: '' }], ['on', { QUIETUS_SCHEDULERS: 'on' }]] as const) {
    it(`${what}: the same eleven timers, three delayed first runs and startup sweeps as before`, async (t) => {
      const owners: string[] = [];
      const docker = new FakeDocker({
        removeRestoreHelpers: async (owner) => {
          owners.push(owner);
          return 0;
        },
        listContainers: async () => [],
        subscribeEvents: () => () => undefined,
      });
      const r = rig(t, docker);
      const lines: string[] = [];
      t.mock.method(console, 'log', (m: string) => void lines.push(m));
      await r.start(env);
      await settle();
      // queue worker 5 s, health monitor 30 s, stats 60 s, backups / update window / moves / WUD 15 min, floating tags / weekly digest / briefing / the day after a move 1 h
      assert.deepEqual([...r.intervals].sort((a, b) => a - b), [5_000, 30_000, 60_000, 900_000, 900_000, 900_000, 900_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000]);
      assert.deepEqual([...r.timeouts].sort((a, b) => a - b), [4_000, 10_000, 30_000]);
      assert.deepEqual(owners, [instanceId(sandboxDataDir())], 'leftover helpers are looked for, with this Quietus as the owner');
      assert.ok(docker.called().includes('subscribeEvents'), 'the monitor listens to Docker events');
      assert.ok(docker.called().includes('listContainers'), 'the monitor ran its first discovery sync');
      assert.ok(r.cli.some((a) => a.some((x) => x.startsWith('label=quietus.rehearsal.owner='))), 'the rehearsal startup sweep ran');
      assert.ok(r.cli.some((a) => a.some((x) => x.startsWith('label=quietus.sandbox.owner='))), 'the sandbox startup sweep ran');
      assert.deepEqual(lines.filter((l) => l.includes('QUIETUS_SCHEDULERS')), []);
    });
  }

  it('any other value stops the start instead of guessing (a typo must not run the schedulers on live stacks)', async (t) => {
    for (const bad of ['false', '0', 'no', 'offf']) {
      const r = rig(t, new FakeDocker());
      await assert.rejects(r.start({ QUIETUS_SCHEDULERS: bad }), /QUIETUS_SCHEDULERS is "/, bad);
      assert.deepEqual([r.intervals, r.timeouts, r.docker.called(), r.cli], [[], [], [], []], bad);
    }
  });

  // The guard is one place only while every timer and startup sweep is started from background.ts.
  it('no server file starts a timer or a startup sweep outside background.ts', () => {
    const dir = path.resolve('src/server');
    const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
    const index = read('index.ts');
    for (const started of ['setInterval(', 'setTimeout(', '.start()', 'startScheduler(', 'startWindowScheduler(', 'bootSweep(', 'recoverAfterRestart(', 'removeRestoreHelpers(']) {
      assert.ok(!index.includes(started), `index.ts calls ${started} itself`);
      assert.ok(read('background.ts').includes(started), `background.ts no longer calls ${started}`);
    }
    assert.match(index, /await startBackground\(/);
    // A repeating timer anywhere else in the server would run with the flag off: each file here is started by background.ts.
    // Two exceptions: stop.ts runs for the last seconds, after Docker asked Quietus to stop, and link/wire.ts asks an open
    // link whether its other end is still there.
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).sort();
    const withInterval = files.filter((f) => /\bsetInterval\(/.test(read(f)));
    assert.deepEqual(withInterval, ['background.ts', 'backups.ts', 'link/wire.ts', 'monitor.ts', 'queue.ts', 'stop.ts', 'updater.ts']);
    // A setTimeout (or setImmediate, or node:timers) that calls itself again is a timer too. Every use is counted
    // per file: a new one fails here, so it is looked at before it is added to this list. Today's uses: the three
    // delayed first runs in background.ts; a kill timer (dump-files.ts, backup-proof.ts, rehearsal/helper.ts, and docker.ts: R17's dump time limit); a socket timeout
    // (rehearsal/proxy.ts); waits inside one request or one job (backup-proof, registry, shadow, updater, rehearsal/runner, and
    // notify's wait between the attempts of one alert, R26; push's hold and retries for one alert, U08; auth's slow-down inside one failed login, R20 round 1); the time limits of a connection that is not let in yet and a helper's wait before it dials again (link/door, link/helper).
    const oneShot = Object.fromEntries(
      files.map((f): [string, number] => [f, (read(f).match(/\bset(Timeout|Immediate)\(|node:timers/g) ?? []).length]).filter(([, n]) => n > 0),
    );
    assert.deepEqual(oneShot, {
      'auth.ts': 1,
      'background.ts': 3,
      'backup-proof.ts': 2,
      'docker.ts': 1,
      'dump-files.ts': 1,
      'link/door.ts': 1,
      'link/helper.ts': 3,
      'link/main.ts': 2, // the time limit of one read asked of another machine; the wait for a helper that removes itself
      'link/take-away.ts': 1, // runs in a container of its own, never in Quietus
      'link/swap.ts': 1, // runs in a container of its own, never in Quietus
      'link/update.ts': 1, // the look, once a second, at a swap that is under way
      'moves/source.ts': 1, // a wait inside one job: until a copy's Postgres answers
      'notify.ts': 1,
      'push.ts': 1,
      'registry.ts': 1,
      'rehearsal/helper.ts': 1,
      'rehearsal/proxy.ts': 1,
      'rehearsal/runner.ts': 3,
      'shadow.ts': 1,
      'updater.ts': 3, // 0.2.2: the third waits for a one-time job inside one update
    });
  });

  it('agents run on a main Quietus and not on a helper; the rest runs on both', async (t) => {
    for (const helper of [false, true]) {
      const r = rig(t, new FakeDocker({ listContainers: async () => [], removeRestoreHelpers: async () => 0, subscribeEvents: () => () => undefined }));
      t.mock.method(console, 'log', () => undefined);
      t.mock.method(console, 'warn', () => undefined);
      await r.start({}, helper);
      await settle();
      assert.equal(r.agents(), !helper);
      assert.ok(r.intervals.length > 2);
    }
  });

  it('the flag is read before any other boot work: a typo stops the start first', () => {
    const index = fs.readFileSync(path.resolve('src/server/index.ts'), 'utf8');
    const firstStatement = index.split('\n').find((l) => l.trim() && !/^(import |\/\/)/.test(l)) ?? '';
    assert.match(firstStatement, /^const \w+ = schedulersOff\(\);$/, `the first statement of index.ts is: ${firstStatement}`);
    assert.equal(index.split('schedulersOff(').length - 1, 1, 'read once');
  });
});

// Review P2: the startup cleanup removed every quietus.helper container, whichever Quietus on the host had started it.
describe('helper containers carry their owner (P15-0 review)', () => {
  class CliDocker extends DockerClient {
    calls: string[][] = [];
    constructor(private readonly ps: string) {
      super('/nonexistent.sock', () => []);
    }
    protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
      this.calls.push(args);
      return { stdout: args[0] === 'ps' ? this.ps : '{}', stderr: '' };
    }
  }
  const withDataDir = (t: TestContext): string => {
    const before = process.env.QUIETUS_DATA_DIR;
    process.env.QUIETUS_DATA_DIR = tmpDir(t, 'qhelper-');
    t.after(() => {
      if (before === undefined) delete process.env.QUIETUS_DATA_DIR;
      else process.env.QUIETUS_DATA_DIR = before;
    });
    return instanceId(sandboxDataDir());
  };

  it('the startup cleanup removes its own helpers and unlabelled ones, never the helper of another Quietus', async () => {
    const docker = new CliDocker('aaa mine\nbbb other-quietus\nccc \nddd mine\n');
    assert.equal(await docker.removeRestoreHelpers('mine'), 3);
    assert.deepEqual(docker.calls, [
      ['ps', '-a', '--filter', 'label=quietus.helper', '--format', '{{.ID}} {{.Label "quietus.helper.owner"}} {{.Label "quietus.helper"}}'],
      ['rm', '-f', 'aaa', 'ccc', 'ddd'],
    ]);
  });

  it("a backup's throwaway database goes with its volume; no other helper's volume is touched", async () => {
    const docker = new CliDocker('aaa mine measure\nbbb other-quietus proof\nccc  proof\nddd mine proof\n');
    assert.equal(await docker.removeRestoreHelpers('mine'), 3);
    assert.deepEqual(docker.calls.slice(1), [['rm', '-f', 'aaa'], ['rm', '-f', '-v', 'ccc', 'ddd']]);
  });

  it('only helpers of another Quietus: nothing is removed', async () => {
    const docker = new CliDocker('bbb other-quietus\n');
    assert.equal(await docker.removeRestoreHelpers('mine'), 0);
    assert.equal(docker.calls.length, 1, 'no rm call');
  });

  it('a helper is started with this Quietus as its owner', async (t) => {
    const owner = withDataDir(t);
    const docker = new CliDocker('');
    await docker.resolveOnHost(['/x'], { id: 'self', mounts: [], image: 'img' }).catch(() => undefined);
    const run = docker.calls.find((a) => a[0] === 'run') ?? [];
    assert.ok(run.includes(`quietus.helper.owner=${owner}`), run.join(' '));
    assert.equal(helperOwnerLabel(), `quietus.helper.owner=${owner}`);
  });

  it('every place that starts a helper gives it the owner label', () => {
    for (const f of ['docker.ts', 'backups.ts', 'backup-proof.ts']) {
      const runs = fs.readFileSync(path.resolve('src/server', f), 'utf8').split('\n').filter((l) => /quietus\.helper=|RESTORE_HELPER_LABEL,/.test(l) && l.includes("'run'"));
      assert.ok(runs.length > 0, f);
      for (const l of runs) assert.ok(l.includes("'--label', helperOwnerLabel()"), `${f}: ${l.trim()}`);
    }
  });
});
