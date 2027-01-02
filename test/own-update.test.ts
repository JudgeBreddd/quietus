import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { DockerClient, isHiddenContainer, type OwnHelper } from '../src/server/docker.js';
import { nextContainer, type Whole, wholeShape } from '../src/server/link/next-container.js';
import { SwapFiles } from '../src/server/link/swap-state.js';
import { newer, OwnUpdate } from '../src/server/link/update.js';
import { OperationConflictError, OperationLockManager } from '../src/server/locks.js';
import { instanceId } from '../src/server/sandbox.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { tmpDir } from './helpers/tmp.js';

const [OLD, NEW, SWAPPER] = ['ab12'.repeat(16), 'cd34'.repeat(16), 'ef56'.repeat(16)];
const DIGEST = `sha256:${'1'.repeat(64)}`;
const IMAGE = `ghcr.io/judgebreddd/quietus@${DIGEST}`;
const KEY = 'made-up-key';
const GB = 1024 ** 3;

const oldImage = { Size: 1 * GB, Architecture: 'amd64', Os: 'linux', Config: { Env: ['PATH=/bin', 'QUIETUS_PORT=8088'], Cmd: ['node', 'dist/server/index.js'], WorkingDir: '/app', ExposedPorts: { '8088/tcp': {} }, Labels: { 'org.opencontainers.image.version': '0.4.0' }, Healthcheck: { Test: ['CMD', 'old'] } } };
const old = (over: { Config?: Record<string, unknown>; HostConfig?: Record<string, unknown>; Mounts?: unknown; net?: Record<string, unknown> } = {}): Whole =>
  wholeShape.parse({
    Id: OLD,
    Name: '/quietus',
    Image: 'sha256:old',
    State: { StartedAt: 'then' },
    Config: {
      ...oldImage.Config, Hostname: OLD.slice(0, 12), Image: 'ghcr.io/judgebreddd/quietus:0.4.0', Env: [`QUIETUS_JOIN=${KEY}`, 'QUIETUS_STACKS_DIR=/opt/stacks', ...oldImage.Config.Env],
      Labels: { ...oldImage.Config.Labels, mine: 'yes' }, AttachStdin: false, Domainname: '', OnBuild: null, ...over.Config,
    },
    HostConfig: {
      Binds: ['/var/run/docker.sock:/var/run/docker.sock', '/srv/quietus/data:/data', '/srv/quietus/backups:/backups'], RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: 'bridge',
      Memory: 512, ContainerIDFile: '/tmp/x', ConsoleSize: [0, 0], LogConfig: { Type: 'json-file', Config: {} }, AutoRemove: false, VolumesFrom: null, ...over.HostConfig,
    },
    Mounts: over.Mounts ?? [{ Type: 'bind', Source: '/srv/quietus/data', Destination: '/data' }],
    NetworkSettings: { Networks: { bridge: { IPAMConfig: null, Aliases: null, NetworkID: 'n', IPAddress: '172.17.0.2', MacAddress: '02:42', ...over.net } } },
  });
const next = (o: Whole) => nextContainer(o, oldImage.Config, IMAGE);

describe('the container of the next version', () => {
  it('has the settings of the old one, and the new image\'s own where the old one had its image\'s', () => {
    assert.deepEqual(next(old()), {
      Image: IMAGE,
      Env: [`QUIETUS_JOIN=${KEY}`, 'QUIETUS_STACKS_DIR=/opt/stacks'],
      Labels: { mine: 'yes' },
      AttachStdin: false,
      Domainname: '',
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock', '/srv/quietus/data:/data', '/srv/quietus/backups:/backups'], RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: 'bridge',
        Memory: 512, LogConfig: { Type: 'json-file', Config: {} }, ConsoleSize: [0, 0],
      },
      NetworkingConfig: { EndpointsConfig: { bridge: {} } },
    });
  });
  it('keeps what its owner set: a command, a user, a name on the network, an address, a host name', () => {
    const body = next(old({ Config: { Cmd: ['sh'], User: '1000', Hostname: 'attic', StopTimeout: 30 }, net: { Aliases: ['q', OLD.slice(0, 12)], IPAMConfig: { IPv4Address: '10.0.0.9' } } }));
    const zero = next(old({ Config: { StopTimeout: 0 }, HostConfig: { MemorySwappiness: 0, Init: false, CpuShares: null } }));
    assert.deepEqual([zero.StopTimeout, zero.HostConfig], [0, { ...(next(old()).HostConfig as object), MemorySwappiness: 0, Init: false }], 'zero and "no" are settings too');
    assert.deepEqual([body.Cmd, body.User, body.Hostname, body.StopTimeout], [['sh'], '1000', 'attic', 30]);
    assert.deepEqual(body.NetworkingConfig, { EndpointsConfig: { bridge: { Aliases: ['q'], IPAMConfig: { IPv4Address: '10.0.0.9' } } } });
  });
  const not: Array<[string, Whole, RegExp]> = [
    ['a container setting it does not know', old({ Config: { Sparkle: 'on' } }), /does not know how to copy: Sparkle/],
    ['a machine setting it does not know', old({ HostConfig: { Glitter: 3 } }), /does not know how to copy: Glitter/],
    ['a network setting it does not know', old({ net: { Shine: ['x'] } }), /does not know how to copy: bridge: Shine/],
    ['a volume without a name', old({ Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/data' }] }), /\/data is on a volume without a name/],
    ['--rm', old({ HostConfig: { AutoRemove: true } }), /--rm/],
    ['the network of another container', old({ HostConfig: { NetworkMode: 'container:x' } }), /network of another container/],
    ['the volumes of another container', old({ HostConfig: { VolumesFrom: ['x'] } }), /VolumesFrom/],
    ['a link to another container', old({ HostConfig: { Links: ['/x:/y'] } }), /Links/],
  ];
  for (const [what, o, why] of not) it(`refuses ${what}, and never leaves it out`, () => assert.throws(() => next(o), why));
  it('takes a named volume, and an unknown setting that is not set', () => {
    next(old({ HostConfig: { Binds: ['qdata:/data'], Glitter: 0, Shine: [], Sparkle: null }, Mounts: [{ Type: 'volume', Name: 'qdata', Destination: '/data' }] }));
    next(old({ HostConfig: { Binds: null, Mounts: [{ Type: 'volume', Source: 'qdata', Target: '/data' }] }, Mounts: [{ Type: 'volume', Name: 'qdata', Destination: '/data' }] }));
  });
});

it('only a higher version is newer', () => {
  for (const [a, b, yes] of [['0.4.1', '0.4.0', true], ['0.10.0', '0.9.9', true], ['1.0.0', '0.99.99', true], ['0.4.0', '0.4.0', false], ['0.3.9', '0.4.0', false], ['0.4.1-rc1', '0.4.0', false], ['latest', '0.4.0', false]] as const) assert.equal(newer(a, b), yes, `${a} ${b}`);
});

describe('a helper hands over to a newer version', () => {
  function helper(t: TestContext, o: { dir?: string; old?: Whole; me?: Partial<OwnHelper>; image?: object; here?: boolean; next?: { status?: string; key?: string }; run?: (args: string[]) => string; free?: (dir: string) => number } = {}) {
    const dir = o.dir ?? tmpDir(t, 'q-update-');
    const before = process.env.QUIETUS_JOIN;
    process.env.QUIETUS_JOIN = KEY;
    t.after(() => void (before === undefined ? delete process.env.QUIETUS_JOIN : (process.env.QUIETUS_JOIN = before)));
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.updateSettings({ watchOnly: false });
    const cli: string[][] = [];
    const files = new SwapFiles(dir);
    const pulled = { ...oldImage, Config: { Labels: { 'org.opencontainers.image.version': '0.4.1' } }, ...o.image };
    let here = o.here ?? false;
    const made: Array<{ name: string; body: unknown; state: string | undefined }> = [];
    const docker = new FakeDocker({
      ownHelper: async () => ({ container: 'quietus', dataFolder: '/srv/quietus/data', id: OLD, image: 'sha256:old', socket: '/run/docker.sock', outside: true, volumesGo: false, data: { type: 'bind', source: '/srv/quietus/data' }, ...o.me }),
      inspectWhole: async (id) => {
        if (id === OLD) return o.old ?? old();
        if (!made.length) throw new Error('Docker API GET failed (404): {"message":"No such container: x"}');
        return { Id: NEW, State: { Status: o.next?.status ?? 'created' }, Config: { Env: [`QUIETUS_JOIN=${o.next?.key ?? KEY}`] } };
      },
      inspectImage: async (ref) => {
        if (ref === 'sha256:old') return oldImage;
        if (!here) throw new Error('No such image');
        return pulled;
      },
      createContainer: async (name, body) => (made.push({ name, body, state: files.state()?.step }), NEW),
    });
    const locks = new OperationLockManager();
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    /** What the other side does while the helper looks once more; unless a test says so, it never looks again. */
    let during = (): Promise<void> => new Promise(() => undefined);
    const make = (self = OLD) =>
      new OwnUpdate({
        docker, locks, backups, db, dataDir: dir, backupsDir: path.join(dir, 'backups'), version: '0.4.0', self, wait: () => during(), freeBytes: o.free ?? (() => 100 * GB),
        run: async (args) => {
          cli.push(args);
          const said = o.run?.(args);
          if (args[0] === 'pull') here = true;
          return said ?? (args[0] === 'run' ? SWAPPER : '');
        },
      });
    return { dir, db, cli, files, locks, backups, made, docker, make, u: make(), during: (f: () => Promise<void>) => void (during = f), verbs: () => cli.map((c) => c[0]), log: () => db.listWorkLogs(20).filter((l) => /update/i.test(l.summary)).map((l) => [l.outcome, l.summary, l.details]) };
  }
  const to = { version: '0.4.1', digest: DIGEST };
  const fail = (why: string): never => {
    throw Object.assign(new Error('Command failed: docker'), { stderr: `Error response from daemon: ${why}\n` });
  };

  it('gets Quietus\'s own image by its digest, makes the new container, starts the swap container, and only then gives the go', async (t) => {
    const at: Array<string | undefined> = [];
    const h = helper(t, { run: (a) => (a[0] === 'run' && at.push(h.files.state()?.step), undefined as never) });
    assert.deepEqual(await h.u.start(to), { started: true });
    assert.deepEqual(h.cli[0], ['pull', '-q', IMAGE]);
    assert.deepEqual(h.made.map((m) => m.state), ['making'], 'on disk before it is made');
    assert.match(h.made[0]!.name, /^quietus-next-[0-9a-f]{8}$/);
    assert.deepEqual(at, ['ready']);
    const s = h.files.state()!;
    assert.deepEqual([s.step, s.oldId, s.oldStarted, s.newId, s.name, s.policy, s.from, s.version, s.digest], ['go', OLD, 'then', NEW, 'quietus', 'unless-stopped', '0.4.0', '0.4.1', DIGEST]);
    assert.equal(h.locks.paused(), 'updated');
    await assert.rejects(h.locks.withStackLock('app', 'update', async () => undefined), (e: Error) => e instanceof OperationConflictError && /is being updated/.test(e.message));
  });
  it('the swap container: the old image, no pull, no network, the socket and the data folder, and not --rm', async (t) => {
    const h = helper(t, { old: old({ Config: { User: '1000' }, HostConfig: { GroupAdd: ['999'], SecurityOpt: ['label=disable', 'seccomp=unconfined'] } }) });
    await h.u.start(to);
    const args = h.cli.find((c) => c[0] === 'run')!;
    assert.deepEqual(args.slice(-4), ['--entrypoint', 'node', 'sha256:old', 'dist/server/link/swap.js']);
    assert.deepEqual(args.filter((a) => a.includes('src=')), ['type=bind,src=/run/docker.sock,dst=/var/run/docker.sock', 'type=bind,src=/srv/quietus/data,dst=/data']);
    for (const [flag, value] of [['--pull', 'never'], ['--network', 'none'], ['--restart', 'unless-stopped'], ['--cap-drop', 'ALL'], ['--cap-add', 'DAC_OVERRIDE'], ['--user', '1000'], ['--group-add', '999']] as const) assert.equal(args[args.indexOf(flag) + 1], value, flag);
    assert.deepEqual(args.flatMap((a, i) => (a === '--security-opt' ? [args[i + 1]] : [])), ['no-new-privileges', 'label=disable']);
    assert.deepEqual(args.flatMap((a, i) => (a === '--label' ? [args[i + 1]] : [])), ['quietus.helper=swap', 'quietus-helper=1', `quietus.helper.owner=${instanceId(h.dir)}`]);
    for (const no of ['--rm', '-v', '--volumes-from', '--privileged', '--pid']) assert.ok(!args.includes(no), no);
    assert.ok(args.includes('--read-only') && !args.join(' ').includes(KEY));
  });

  const refused: Array<[string, Parameters<typeof helper>[1], RegExp, { bad?: true; pulled?: true }?]> = [
    ['its data is in the container', { me: { outside: false } }, /inside its container/],
    ['its data folder cannot be mounted alone', { me: { data: undefined } }, /inside its container/],
    ['it reaches Docker another way', { me: { socket: null } }, /another way than a mounted socket/],
    ['its data folder has a comma', { me: { data: { type: 'bind', source: '/srv/a,ro' } } }, /cannot mount a path with a comma.*\/srv\/a,ro/],
    ['its data folder has a quote', { me: { data: { type: 'bind', source: '/srv/a"b' } } }, /cannot mount a path/],
    ['its socket has a comma', { me: { socket: '/run/a,b.sock' } }, /cannot mount a path/],
    ['it runs another image', { old: old({ Config: { Image: 'quietus:mine' } }) }, /an image of its own \(quietus:mine\)/],
    ['an image whose name only begins the same', { old: old({ Config: { Image: 'ghcr.io/judgebreddd/quietus-agent:1' } }) }, /an image of its own/],
    ['a setting is unknown', { old: old({ HostConfig: { Glitter: 3 } }) }, /Glitter/],
    ['the disk of the images is too full', { free: (d) => (d === '/' ? 1.2 * GB : 100 * GB) }, /not enough room for the new version: 1\.4[0-9]? GB is needed|not enough room for the new version: 1\.5 GB is needed/],
    ['the disk of the data is too full', { free: (d) => (d === '/' ? 100 * GB : 0.1 * GB) }, /not enough room/],
    ['the download is refused', { run: (a) => (a[0] === 'pull' ? fail('manifest unknown') : '') }, /manifest unknown/],
    ['the image says another version', { image: { Config: { Labels: { 'org.opencontainers.image.version': '0.4.2' } } } }, /says it is 0\.4\.2, not 0\.4\.1/, { bad: true, pulled: true }],
    ['the image says no version', { image: { Config: {} } }, /no version at all/, { bad: true, pulled: true }],
    ['the image is for another kind of machine', { image: { Architecture: 'arm64' } }, /linux\/arm64/, { bad: true, pulled: true }],
  ];
  for (const [when, o, why, x] of refused)
    it(`stays as it is when ${when}`, async (t) => {
      const h = helper(t, o);
      const a = await h.u.start(to);
      assert.ok(!a.started && a.error === 'cannot-update' && why.test(a.message), JSON.stringify(a));
      assert.deepEqual(h.made, []);
      assert.ok(!h.verbs().includes('run'));
      assert.deepEqual([h.files.state(), h.locks.paused()], [null, false]);
      assert.equal(h.files.failed().length, x?.bad ? 1 : 0, 'only the fault of this very image is remembered');
      if (!x?.pulled && !/manifest/.test(why.source)) assert.deepEqual(h.cli, [], 'nothing was downloaded');
    });
  it('the disk filled up by the download: nothing is made', async (t) => {
    let free = 100 * GB;
    const h = helper(t, { free: () => free, run: (a) => ((free = a[0] === 'pull' ? 0 : free), '') });
    const a = await h.u.start(to);
    assert.ok(!a.started && /not enough room after the download/.test(a.message));
    assert.deepEqual(h.made, []);
  });
  it('an image that is there already needs no room of its own and no download', async (t) => {
    const h = helper(t, { here: true, free: () => 1 * GB });
    assert.deepEqual(await h.u.start(to), { started: true });
    assert.ok(!h.verbs().includes('pull'));
  });
  it('refuses an older or the same version, a digest that is none, "Watch only", and a version that failed here before', async (t) => {
    const h = helper(t);
    const error = async (x: Parameters<OwnUpdate['start']>[0]) => {
      const a = await h.u.start(x);
      return a.started ? 'started' : a.error;
    };
    for (const version of ['0.4.0', '0.3.9', 'latest']) assert.equal(await error({ ...to, version }), 'not-newer');
    for (const digest of ['', 'latest', 'sha256:12', `${DIGEST} --privileged`]) assert.equal(await error({ ...to, digest }), 'not-newer');
    h.db.updateSettings({ watchOnly: true });
    assert.equal(await error(to), 'watch-only');
    h.db.updateSettings({ watchOnly: false });
    h.files.addFailed({ version: '0.4.1', digest: DIGEST, why: 'it stopped', at: '' });
    assert.equal(await error(to), 'failed-before');
    assert.deepEqual(h.cli, []);
    assert.equal(await error({ ...to, digest: `sha256:${'2'.repeat(64)}` }), 'started', 'a repaired image has another digest');
  });
  it('a digest asked for under a wrong version does not stand in the way of the right one', async (t) => {
    const h = helper(t);
    assert.equal((await h.u.start({ ...to, version: '0.4.2' })).started, false);
    assert.deepEqual(h.files.failed().map((f) => f.version), ['0.4.2']);
    assert.deepEqual(await h.u.start(to), { started: true });
    h.files.addFailed({ version: '0.4.1', digest: DIGEST, why: 'it stopped', at: '' });
    assert.deepEqual(h.files.failed().map((f) => f.version), ['0.4.2', '0.4.1'], 'each is remembered by itself');
  });
  it('a version that failed before is tried again when the owner asks', async (t) => {
    const h = helper(t);
    h.files.addFailed({ version: '0.4.1', digest: DIGEST, why: 'it stopped', at: '' });
    assert.equal((await h.u.start({ ...to, again: true })).started, true);
  });
  it('waits while the helper works, asked after the download', async (t) => {
    let done = (): void => undefined;
    const h = helper(t, { run: (a) => (a[0] === 'pull' && void (work = h.locks.withStackLock('app', 'update', () => new Promise<void>((r) => (done = r)))), '') });
    let work: Promise<void> = Promise.resolve();
    const a = await h.u.start(to);
    assert.ok(!a.started && a.error === 'helper-busy' && /\(app\)/.test(a.message));
    assert.deepEqual([h.made, h.locks.paused(), h.files.state()], [[], false, null]);
    done();
    await work;
    t.mock.getter(h.backups, 'working', () => true);
    const b = await h.u.start(to);
    assert.ok(!b.started && b.error === 'helper-busy');
  });
  it('is started once: not a second time, and not during a removal', async (t) => {
    const h = helper(t);
    const [a, b] = await Promise.all([h.u.start(to), h.u.start(to)]);
    assert.deepEqual([a.started, b.started], [true, false]);
    h.locks.pause(0);
    const c = await h.u.start(to);
    assert.ok(!c.started && c.error === 'helper-updating');
    const other = helper(t);
    other.locks.pause(60_000);
    assert.equal((await other.u.start(to)).started, false);
  });
  for (const [what, args] of [['answers too late', { killed: true, stderr: '' }], ['refuses', { stderr: 'Error response from daemon: x' }]] as const)
    it(`when Docker ${what} to the swap container: that one goes first, then the new one, and the helper works on`, async (t) => {
      const h = helper(t, {
        run: (a) => {
          if (a[0] === 'run') throw Object.assign(new Error('Command failed'), args);
          return a[0] === 'ps' ? `${SWAPPER}\n` : '';
        },
      });
      const a = await h.u.start(to);
      assert.ok(!a.started && a.error === 'cannot-update');
      assert.deepEqual(h.cli.slice(-3), [
        ['ps', '-aq', '--no-trunc', '--filter', 'label=quietus.helper=swap', '--filter', `label=quietus.helper.owner=${instanceId(h.dir)}`],
        ['rm', '-f', SWAPPER],
        ['rm', NEW],
      ]);
      assert.deepEqual([h.files.state(), h.locks.paused(), h.files.failed()], [null, false, []]);
    });

  it('cleaning up removes the new container only when it never ran and holds this helper\'s own key', async (t) => {
    for (const next of [{ status: 'running' }, { status: 'exited' }, { key: 'another' }]) {
      const h = helper(t, { next, run: (a) => (a[0] === 'run' ? fail('x') : '') });
      assert.equal((await h.u.start(to)).started, false);
      assert.ok(!h.verbs().includes('rm'), JSON.stringify(next));
    }
  });

  it('stays quiet until the swap is over, and then says once how it went', async (t) => {
    const h = helper(t);
    let n = 0;
    let over: () => void = () => undefined;
    const ended = new Promise<void>((r) => (over = r));
    h.during(async () => {
      if (++n === 1) return h.files.save({ ...h.files.state()!, step: 'started' });
      assert.equal(h.locks.paused(), n <= 3 ? 'updated' : false);
      if (n === 3) return h.files.end({ ...h.files.state()!, fault: true }, { ok: false, why: 'it stopped' });
      if (n > 3) {
        over();
        throw new Error('the test is over');
      }
    });
    await h.u.start(to);
    await ended;
    const line = ['rolled-back', 'The update of Quietus from 0.4.0 to 0.4.1 did not work, so 0.4.0 runs on', 'it stopped'];
    assert.deepEqual(h.log(), [line]);
    h.make().atBoot();
    assert.deepEqual(h.log(), [line]);
  });
  it('a go nobody took is taken back', async (t) => {
    const late: boolean[] = [];
    const h = helper(t, { run: (a) => (a[0] === 'rm' && a[2] === SWAPPER && h.files.state() && late.push(h.files.take('swap')), a[0] === 'ps' ? SWAPPER : '') });
    // Left over from an update before this one.
    h.files.give();
    h.files.take('swap');
    let over: () => void = () => undefined;
    const ended = new Promise<void>((r) => (over = r));
    let n = 0;
    h.during(async () => {
      if (++n === 1) return h.files.save({ ...h.files.state()!, goUntil: Date.now() - 16_000 });
      over();
      throw new Error('the test is over');
    });
    await h.u.start(to);
    await ended;
    assert.deepEqual(h.cli.filter((c) => c[0] === 'rm').slice(0, 1), [['rm', '-f', SWAPPER]]);
    assert.deepEqual(late, [false], 'the go is taken back before its container is removed');
    assert.ok(h.cli.some((c) => c.join(' ') === `rm ${NEW}`));
    assert.deepEqual([h.files.state(), h.locks.paused(), h.files.failed()], [null, false, []]);
    assert.match(String(h.log()[0]?.[2]), /did not begin/);
  });
  it('a start after a restart: before the swap began it cleans up; in the middle of one it stays quiet; a broken state is not guessed', async (t) => {
    for (const step of ['making', 'ready', 'go'] as const) {
      const h = helper(t);
      await h.u.start(to);
      h.files.save({ ...h.files.state()!, step, ...(step === 'making' ? { newId: '' } : {}) });
      h.cli.length = 0;
      h.make().atBoot();
      assert.equal(h.locks.paused(), 'updated');
      for (let i = 0; h.files.state() && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(h.cli.at(-1), ['rm', NEW], step);
      assert.equal(h.locks.paused(), false);
      assert.match(String(h.log()[0]?.[2]), /started again before it began/);
    }
    const h = helper(t, { run: (a) => (a[0] === 'ps' ? SWAPPER : '') });
    await h.u.start(to);
    h.files.save({ ...h.files.state()!, step: 'started' });
    h.locks.pause(0);
    h.cli.length = 0;
    h.during(() => new Promise(() => undefined));
    h.make().atBoot();
    await nap();
    assert.deepEqual([h.locks.paused(), h.verbs()], ['updated', ['ps', 'ps']], 'it only looks that the swap container is there');
    h.cli.length = 0;
    fs.writeFileSync(h.files.file('state.json'), '{');
    h.locks.pause(0);
    const a = await h.make().start(to);
    assert.ok(!a.started && /cannot be read/.test(a.message));
    assert.deepEqual(h.cli, []);
  });

  const nap = () => new Promise((r) => setTimeout(r, 20));
  for (const from of ['follow', 'atBoot'] as const)
    it(`a swap that has begun is never cut off by the helper (${from})`, async (t) => {
      const h = helper(t, { run: (a) => (a[0] === 'ps' ? SWAPPER : '') });
      let n = 0;
      h.during(async () => {
        // The swap container takes the go in the last moment, and is slow to note its first step.
        if (++n === 1 && from === 'follow') {
          h.files.save({ ...h.files.state()!, goUntil: Date.now() - 16_000 });
          assert.equal(h.files.take('swap'), true);
        }
        if (n === 5) h.files.save({ ...h.files.state()!, step: 'stopping' });
        if (n > 25) await new Promise(() => undefined);
      });
      if (from === 'atBoot') {
        h.during(() => new Promise(() => undefined));
        await h.u.start(to);
        h.files.take('swap');
        h.during(async () => {
          if (++n === 5) h.files.save({ ...h.files.state()!, step: 'stopping' });
          if (n > 25) await new Promise(() => undefined);
        });
        h.make().atBoot();
      } else await h.u.start(to);
      for (let i = 0; n <= 25 && i < 100; i++) await nap();
      assert.ok(n > 25);
      const verbs = h.verbs();
      assert.ok(!verbs.slice(verbs.indexOf('run')).includes('rm'), h.cli.join(' | '));
      assert.deepEqual([h.files.state()?.step, h.locks.paused()], ['stopping', 'updated']);
    });
  for (const step of ['go', 'stopping', 'started', 'joined', 'back'] as const)
    it(`a swap at "${step}" whose container is gone: the helper starts another one, which ends it, and the next update is taken`, async (t) => {
      let runs = 0;
      const h = helper(t, { run: (a) => (a[0] === 'run' && runs++, '') });
      await h.u.start(to);
      h.files.take('swap');
      h.files.save({ ...h.files.state()!, step });
      const name = (c: string[] | undefined) => c?.[c.indexOf('--name') + 1];
      const first = h.cli.find((c) => c[0] === 'run');
      h.cli.length = 0;
      let n = 0;
      h.during(async () => {
        if (++n === 1) h.files.end(h.files.state()!, { ok: false, why: 'x' });
        if (n > 1) await new Promise(() => undefined);
      });
      h.make().atBoot();
      for (let i = 0; h.files.state() && i < 50; i++) await nap();
      assert.equal(runs, 2);
      assert.deepEqual(h.cli.find((c) => c[0] === 'run'), first, 'the same container, by the same name, so there are never two');
      assert.match(String(name(first)), /^quietus-swap-[0-9a-f]{8}$/);
      for (let i = 0; h.locks.paused() && i < 50; i++) await nap();
      assert.deepEqual(await h.make().start(to), { started: true });
    });
  it('only a clear answer of Docker counts as "its container is gone"; one that was stopped is started', async (t) => {
    for (const [ps, verbs] of [
      [() => fail('Cannot connect'), ['ps']],
      [() => 'Warning: something', ['ps']],
      [(a: string[]) => (a[1] === '-aq' ? SWAPPER : ''), ['ps', 'ps', 'start']],
    ] as const) {
      const h = helper(t);
      await h.u.start(to);
      h.files.save({ ...h.files.state()!, step: 'started' });
      const again = helper(t, { dir: h.dir, run: (a) => (a[0] === 'ps' ? ps(a) : '') });
      again.make().atBoot();
      await nap();
      assert.deepEqual(again.verbs(), verbs);
      assert.equal(again.locks.paused(), 'updated');
    }
  });
  it('an old version started by hand after a swap that got stuck: a swap container puts the rest back', async (t) => {
    const h = helper(t);
    await h.u.start(to);
    h.files.end({ ...h.files.state()!, backs: 10 }, { ok: false, stuck: true, why: 'x' });
    h.cli.length = 0;
    h.make().atBoot();
    await nap();
    assert.deepEqual([h.files.state()?.step, h.files.state()?.backs, h.verbs()], ['back', 0, ['ps', 'run']]);
    assert.equal(h.log()[0]?.[0], 'rollback-failed');
  });
  it('a state that cannot be read: after some minutes its swap container goes, and the helper works', async (t) => {
    const h = helper(t, { run: (a) => (a[0] === 'ps' ? SWAPPER : '') });
    await h.u.start(to);
    fs.writeFileSync(h.files.file('state.json'), '{');
    h.cli.length = 0;
    h.during(async () => undefined);
    h.make().atBoot();
    assert.equal(h.locks.paused(), false);
    await nap();
    assert.deepEqual(h.cli.at(-1), ['rm', '-f', SWAPPER]);
  });
  it('a removal that begins during the download wins: nothing is made', async (t) => {
    const h = helper(t, { run: (a) => (a[0] === 'pull' && h.locks.pause(60_000, 'removed'), '') });
    const a = await h.u.start(to);
    assert.ok(!a.started && a.error === 'helper-updating');
    assert.deepEqual([h.made, h.verbs(), h.locks.paused(), h.files.state()], [[], ['pull', 'ps'], 'removed', null]);
  });
  it('a Docker that took too long gets no go', async (t) => {
    const now = Date.now;
    let later = 0;
    const h = helper(t, { run: (a) => (a[0] === 'run' && (later = 100_000), '') });
    t.mock.method(Date, 'now', () => now() + later);
    const a = await h.u.start(to);
    assert.ok(!a.started && /did not answer in time/.test(a.message));
    assert.deepEqual([h.files.state(), h.files.begun()], [null, false]);
  });
  it('a version that did not connect once is tried again', async (t) => {
    const h = helper(t);
    h.files.addFailed({ version: '0.4.1', digest: DIGEST, why: 'did not connect', at: '', sure: false });
    assert.deepEqual(await h.u.start(to), { started: true });
  });
  it('an update that begins while the last one is tidied up keeps its swap container', async (t) => {
    const h = helper(t, { run: (a) => (a[0] === 'ps' ? SWAPPER : '') });
    let n = 0;
    let tidied = (): void => undefined;
    let state: ReturnType<typeof h.files.state> = null;
    h.during(async () => {
      if (++n === 1) {
        state = h.files.state();
        return h.files.end(state!, { ok: false, why: 'x' });
      }
      // The 15 seconds: a second update is under way when they are over.
      if (n === 2) {
        h.files.save({ ...state!, step: 'stopping' });
        h.cli.length = 0;
        setTimeout(() => tidied(), 50);
        return;
      }
      await new Promise(() => undefined);
    });
    const done = new Promise<void>((r) => (tidied = r));
    await h.u.start(to);
    await done;
    assert.deepEqual(h.verbs(), ['ps']);
  });
  it('one failed look at the state ends no pause', async (t) => {
    const h = helper(t, { run: (a) => (a[0] === 'ps' ? SWAPPER : '') });
    await h.u.start(to);
    h.files.save({ ...h.files.state()!, step: 'started' });
    const read = fs.readFileSync;
    let bad = false;
    t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof fs.readFileSync>) => {
      if (bad && String(a[0]).endsWith('state.json')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return read(...a);
    });
    let n = 0;
    h.during(async () => {
      n++;
      bad = n === 1;
      if (n < 4) assert.equal(h.locks.paused(), 'updated');
      if (n === 4) h.files.end(h.files.state()!, { ok: true });
      if (n > 4) await new Promise(() => undefined);
    });
    h.make().atBoot();
    for (let i = 0; n <= 4 && i < 50; i++) await nap();
    assert.deepEqual([n, h.locks.paused(), h.log()[0]?.[0]], [5, false, 'updated']);
  });
  it('another swap container is made of the old container\'s image, and of its own only when that one is gone', async (t) => {
    for (const gone of [false, true]) {
      const h = helper(t);
      await h.u.start(to);
      h.files.save({ ...h.files.state()!, step: 'started' });
      const inspect = h.docker.inspectWhole;
      h.docker.ownHelper = async () => ({ container: 'quietus', dataFolder: '/d', id: NEW, image: 'sha256:new', socket: '/run/docker.sock', outside: true, volumesGo: false, data: { type: 'bind', source: '/srv/quietus/data' } });
      h.docker.inspectWhole = async (id) => {
        if (id === NEW) return { ...old(), Id: NEW, Image: 'sha256:new' };
        if (gone) throw new Error('Docker API GET failed (404): {"message":"No such container: x"}');
        return inspect(id);
      };
      h.cli.length = 0;
      h.make(NEW).atBoot();
      for (let i = 0; !h.verbs().includes('run') && i < 50; i++) await nap();
      assert.equal(h.cli.find((c) => c[0] === 'run')?.at(-2), gone ? 'sha256:new' : 'sha256:old');
    }
  });
  it('after a stuck update: the new version clears it and goes on, the old one says what to do', async (t) => {
    const h = helper(t);
    await h.u.start(to);
    h.files.end(h.files.state()!, { ok: false, stuck: true, why: 'x' });
    h.locks.pause(0);
    const a = await h.make().start({ version: '0.4.2', digest: DIGEST });
    assert.ok(!a.started && /docker restart quietus/.test(a.message));
    assert.equal(h.files.state()?.step, 'stuck');
    const b = await h.make(NEW).start({ version: '0.4.2', digest: DIGEST });
    assert.ok(!b.started && /says it is 0\.4\.1, not 0\.4\.2/.test(b.message), 'it went on to the image');
    assert.equal(h.files.state(), null);
  });
  it('when it gives up waiting, what is written from then on is never replaced', async (t) => {
    for (const [self, step, ran] of [[NEW, 'joined', true], [OLD, 'started', false]] as const) {
      const h = helper(t);
      await h.u.start(to);
      h.files.save({ ...h.files.state()!, step: 'started', ran: true });
      let now = 0;
      t.mock.method(performance, 'now', () => now);
      h.during(async () => void (now += 60_000));
      h.make(self).atBoot();
      for (let i = 0; h.locks.paused() && i < 100; i++) await nap();
      assert.deepEqual([h.files.state()?.step, h.files.state()?.ran, h.locks.paused()], [step, ran, false]);
      t.mock.restoreAll();
    }
  });
  it('a link that stands is noted for a swap that is under way, and only then', async (t) => {
    const h = helper(t);
    h.u.linked(true);
    assert.equal(h.files.joined(), null);
    await h.u.start(to);
    h.u.linked(true);
    assert.equal(h.files.joined(), OLD);
    h.u.linked(false);
    assert.equal(h.files.joined(), null);
  });
});

describe('what else meets a swap', () => {
  it('its containers are no apps', () => {
    for (const n of ['quietus-next-0a1b2c3d', 'quietus-before-0a1b2c3d']) assert.ok(isHiddenContainer(n, {}));
    assert.ok(isHiddenContainer('x', { 'quietus.helper': 'swap' }) && !isHiddenContainer('quietus', {}));
  });
  it('the clean-up at a start leaves the swap container alone: the new version starts while it runs', async () => {
    const gone: string[][] = [];
    class Listed extends DockerClient {
      protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
        if (args[0] === 'ps') return { stdout: 'aaa me swap\nbbb me restore\nccc other swap\n', stderr: '' };
        gone.push(args);
        return { stdout: '', stderr: '' };
      }
    }
    assert.equal(await new Listed('/x.sock', () => []).removeRestoreHelpers('me'), 1);
    assert.deepEqual(gone, [['rm', '-f', 'bbb']]);
  });
});
