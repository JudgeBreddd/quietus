import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DockerClient, RemovalUnsureError, type SelfProbe } from '../src/server/docker.js';
import { markFromLink } from '../src/server/levels.js';
import { LEAVE_PAUSE_MS, LEAVE_TRY_MS } from '../src/server/link/own.js';
import { OperationConflictError } from '../src/server/locks.js';
import { guessAddress, joinCommand, plainFolder, removeCommand } from '../src/shared/add-machine.js';
import { tmpDir } from './helpers/tmp.js';
import { wholeApp } from './helpers/whole-app.js';

const ID = 'ab12'.repeat(16);
const KEY = 'made-up-key';
const UNTIL = Date.now() + 60_000;
const PROBE: SelfProbe = { inContainer: true, selfId: ID, hostname: 'x' };

type Inspect = Awaited<ReturnType<DockerClient['inspectContainer']>>;
const own = (over: Partial<Inspect> = {}): Inspect => ({
  Id: ID,
  Name: '/quietus',
  Image: 'sha256:own',
  Config: { Env: ['A=b', `QUIETUS_JOIN=${KEY}`] },
  Mounts: [
    { Type: 'bind', Source: '/run/user/1000/docker.sock', Destination: '/var/run/docker.sock' },
    { Type: 'bind', Source: '/srv/quietus/data', Destination: '/data' },
    { Type: 'bind', Source: '/srv/quietus/backups', Destination: '/backups' },
    { Type: 'bind', Source: '/opt/stacks', Destination: '/opt/stacks' },
  ],
  ...over,
} as Inspect);

/** A real client whose inspect and CLI are recorded. */
class Recorded extends DockerClient {
  readonly cli: string[][] = [];
  readonly asked: string[] = [];
  constructor(private readonly me: Inspect, socket = '/var/run/docker.sock') {
    super(socket, () => []);
  }
  override inspectContainer = async (id: string): Promise<Inspect> => (this.asked.push(id), this.me);
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.cli.push(args);
    return { stdout: '', stderr: '' };
  }
}

function folders(t: TestContext): void {
  const before = { data: process.env.QUIETUS_DATA_DIR, backups: process.env.QUIETUS_BACKUPS_DIR };
  // The owner label reads an id from the data folder; the container's paths are only compared.
  Object.assign(process.env, { QUIETUS_DATA_DIR: tmpDir(t, 'q-leave-'), QUIETUS_BACKUPS_DIR: '/backups' });
  t.after(() => {
    for (const [k, v] of [['QUIETUS_DATA_DIR', before.data], ['QUIETUS_BACKUPS_DIR', before.backups]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
}
const withData = (i: Inspect): Inspect => ({ ...i, Mounts: (i.Mounts ?? []).map((m) => (m.Destination === '/data' ? { ...m, Destination: process.env.QUIETUS_DATA_DIR } : m)) });

describe('a helper removes its own container', () => {
  it('starts one container: its own image, no pull, no network, only the Docker socket, and its own full id', async (t) => {
    folders(t);
    const d = new Recorded(withData(own()));
    assert.deepEqual(await d.startOwnRemoval(UNTIL, KEY, PROBE), { container: 'quietus', dataFolder: '/srv/quietus/data' });
    assert.deepEqual(d.asked, [ID]);
    assert.equal(d.cli.length, 1);
    const args = d.cli[0]!;
    assert.deepEqual(args.slice(-6), ['--entrypoint', 'node', 'sha256:own', 'dist/server/link/take-away.js', ID, String(UNTIL)]);
    assert.deepEqual(args.filter((a) => a.includes('src=')), ['type=bind,src=/run/user/1000/docker.sock,dst=/var/run/docker.sock']);
    for (const no of ['-v', '--volume', '--volumes-from', '--privileged', '--cap-add', '--pid']) assert.ok(!args.includes(no), no);
    for (const [flag, value] of [['--pull', 'never'], ['--network', 'none'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges']] as const) assert.equal(args[args.indexOf(flag) + 1], value);
    assert.ok(args.includes('--read-only') && args.includes('--rm'));
    assert.ok(!args.join(' ').includes(KEY));
  });

  const refused: Array<[string, () => Inspect, SelfProbe, RegExp, string?]> = [
    ['it does not know its id', () => withData(own()), { ...PROBE, selfId: null }, /cannot tell which container/],
    ['it runs in no container', () => withData(own()), { ...PROBE, inContainer: false }, /cannot tell which container/],
    ['the id leads to a container without its key', () => withData(own({ Config: { Env: ['QUIETUS_JOIN=another'] } })), PROBE, /may be another one/],
    ['Docker answers with another id', () => withData(own({ Id: 'cd34'.repeat(16) })), PROBE, /may be another one/],
    ['its data is in the container', () => own(), PROBE, /would go with it/],
    ['its backups are in the container', () => withData(own({ Mounts: own().Mounts!.filter((m) => m.Destination !== '/backups') })), PROBE, /would go with it/],
    ['the socket is not mounted', () => withData(own({ Mounts: own().Mounts!.slice(1) })), PROBE, /another way than a mounted socket/],
    ['it reaches Docker over the network', () => withData(own()), PROBE, /another way than a mounted socket/, 'tcp://proxy:2375'],
  ];
  for (const [when, me, probe, why, socket] of refused)
    it(`refuses, and starts nothing, when ${when}`, async (t) => {
      folders(t);
      const d = new Recorded(me(), socket);
      await assert.rejects(d.startOwnRemoval(UNTIL, KEY, probe), why);
      assert.deepEqual(d.cli, []);
    });

  it('says when Docker did not tell whether it started', async (t) => {
    folders(t);
    class Silent extends Recorded {
      protected override runDocker = async (): Promise<never> => {
        throw new Error('timed out');
      };
    }
    await assert.rejects(new Silent(withData(own())).startOwnRemoval(UNTIL, KEY, PROBE), (e) => e instanceof RemovalUnsureError && /timed out/.test(e.message));
  });
});

describe('the container that takes it away', () => {
  const run = (t: TestContext, args: string[], docker: string) => {
    const dir = tmpDir(t, 'q-take-');
    fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n${docker}\n`, { mode: 0o755 });
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/link/take-away.ts', ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { status: res.status, calls: fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf8').trim().split('\n') : [] };
  };
  it('stops and removes that one id, without force and without its volumes', (t) => {
    assert.deepEqual(run(t, [ID, String(UNTIL)], 'exit 0'), { status: 0, calls: [`stop -t 15 ${ID}`, `rm ${ID}`] });
  });
  it('tries three times, never removes one that did not stop, and says it failed', (t) => {
    const r = run(t, [ID, String(UNTIL)], '[ "$1" = stop ] && exit 1; exit 0');
    assert.deepEqual(r, { status: 1, calls: Array.from({ length: 3 }, () => `stop -t 15 ${ID}`) });
  });
  it('does nothing once its time is over, also when Docker started it late', (t) => {
    assert.deepEqual(run(t, [ID, String(Date.now() - 1)], 'exit 0'), { status: 1, calls: [] });
  });
  it('takes nothing but one full id and a time', (t) => {
    const u = String(UNTIL);
    for (const bad of [[], [ID], ['quietus', u], [ID.slice(0, 12), u], [`${ID}0`, u], [ID, ID], [ID, u, ID], ['-f', u], [ID.toUpperCase(), u], [ID, ''], [ID, 'never']]) assert.deepEqual(run(t, bad, 'exit 0'), { status: 2, calls: [] }, bad.join(' '));
  });
});

describe('what a helper does when it is asked to go', () => {
  const helper = (t: TestContext, start: () => Promise<{ container: string; dataFolder: string }> = async () => ({ container: 'quietus', dataFolder: '/d' })) => {
    const h = wholeApp(t, { helper: true }, '', 'app', undefined, { startOwnRemoval: start });
    const leave = async () => {
      const res = await h.built.app.fetch(markFromLink(new Request('http://helper/api/helper/leave', { method: 'POST' }), 'everything'));
      return { status: res.status, body: (await res.json()) as { error?: string; message?: string } };
    };
    return { ...h, leave, started: () => h.docker.called().filter((m) => m === 'startOwnRemoval').length };
  };

  it('refuses while an update, a backup or a restore runs, and names the app', async (t) => {
    const h = helper(t);
    for (const op of ['update', 'backup', 'restore']) {
      let done = (): void => undefined;
      const work = h.locks.withStackLock('app', op, () => new Promise<void>((r) => (done = r)));
      const res = await h.leave();
      assert.equal(res.status, 409, op);
      assert.match(res.body.message ?? '', /working there now \(app\).*Nothing was removed/);
      done();
      await work;
    }
    t.mock.getter(h.backups, 'working', () => true);
    assert.equal((await h.leave()).body.error, 'helper-busy', 'a scheduled backup takes no lock');
    assert.equal(h.started(), 0);
  });

  it('starts nothing new once it said yes, and asks Docker only once', async (t) => {
    const h = helper(t);
    assert.equal((await h.leave()).status, 200);
    await assert.rejects(h.locks.withStackLock('app', 'update', async () => undefined), OperationConflictError);
    await assert.rejects(h.locks.withGlobalLock('x', 'x', async () => undefined), OperationConflictError);
    h.db.updateStack('app', { backupSchedule: 'every-12h' });
    assert.equal(await h.backups.runDueScheduledBackups(), 0);
    assert.equal((await h.leave()).body.error, 'helper-leaving');
    assert.equal(h.started(), 1);
  });

  it('goes on by itself when it is still there later, and at once when nothing started', async (t) => {
    const h = helper(t);
    await h.leave();
    t.mock.method(Date, 'now', () => new Date().getTime() + 91_000);
    assert.equal(h.locks.paused(), false);
    t.mock.restoreAll();
    const broken = helper(t, async () => {
      throw new Error('no such image');
    });
    assert.match((await broken.leave()).body.message ?? '', /no such image/);
    await broken.locks.withStackLock('app', 'update', async () => undefined);
  });

  it('starts nothing new while it is not known whether the removal started, and then goes on', async (t) => {
    const h = helper(t, async () => {
      throw new RemovalUnsureError('timed out');
    });
    const res = await h.leave();
    assert.deepEqual([res.status, res.body.error], [409, 'helper-unsure']);
    await assert.rejects(h.locks.withStackLock('app', 'update', async () => undefined), OperationConflictError);
    h.db.updateStack('app', { backupSchedule: 'every-12h' });
    assert.equal(await h.backups.runDueScheduledBackups(), 0);
    t.mock.method(Date, 'now', () => new Date().getTime() + 91_000);
    await h.locks.withStackLock('app', 'update', async () => undefined);
  });

  it('the last try begins early enough to end within the pause', () => {
    assert.ok(LEAVE_TRY_MS + 15_000 + 5_000 < LEAVE_PAUSE_MS);
  });

  it('a main Quietus has no such address', async (t) => {
    const m = wholeApp(t, {});
    assert.ok(!m.built.routes().some((r) => r.path.startsWith('/api/helper')));
  });
});

describe('the command of Add machine', () => {
  const o = { key: KEY, version: '0.4.0', stacks: '/opt/stacks' };
  it('is one command with this version, the folders and the key', () => {
    const c = joinCommand(o);
    assert.match(c, /^docker run -d --name quietus --restart unless-stopped \\\n/);
    assert.match(c, /-v \/opt\/stacks:\/opt\/stacks \\\n/);
    assert.match(c, /-e QUIETUS_STACKS_DIR=\/opt\/stacks \\\n {2}-e QUIETUS_JOIN=made-up-key \\\n {2}ghcr\.io\/judgebreddd\/quietus:0\.4\.0$/);
    assert.doesNotMatch(c, / -p |--publish|--network/);
    assert.equal(removeCommand(), 'docker stop quietus && docker rm quietus');
  });
  it('takes no folder, version or key that a shell or Docker would read otherwise', () => {
    for (const bad of ['', '/', 'opt/stacks', '/opt/../etc', '/opt/my stacks', '/a:/b', '/a;reboot', '/a$(id)', '/a\n/b', '/a/', "/a'b"]) {
      assert.equal(plainFolder(bad), false, bad);
      assert.throws(() => joinCommand({ ...o, stacks: bad }));
    }
    assert.throws(() => joinCommand({ ...o, key: 'a b' }));
    assert.throws(() => joinCommand({ ...o, version: '1;id' }));
  });
  it('guesses the address of this Quietus only when the page was opened by it', () => {
    assert.equal(guessAddress({ protocol: 'http:', hostname: '192.168.1.10', port: '8088' }), '192.168.1.10:8088');
    assert.equal(guessAddress({ protocol: 'http:', hostname: 'server', port: '' }), 'server:80');
    for (const at of [{ protocol: 'https:', hostname: 'quietus.example.com', port: '' }, { protocol: 'http:', hostname: 'localhost', port: '8088' }, { protocol: 'http:', hostname: '127.0.0.1', port: '8088' }]) assert.equal(guessAddress(at), '');
  });
});
