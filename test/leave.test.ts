import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DockerClient, RemovalUnsureError, type SelfProbe } from '../src/server/docker.js';
import { markFromLink } from '../src/server/levels.js';
import { LEAVE_END_MS, LEAVE_PAUSE_MS } from '../src/server/link/own.js';
import { OperationConflictError, StoppingError } from '../src/server/locks.js';
import type { BackupRecord } from '../src/shared/types.js';
import { guessAddress, joinCommand, plainFolder, removeCommand } from '../src/shared/add-machine.js';
import { tmpDir } from './helpers/tmp.js';
import { wholeApp } from './helpers/whole-app.js';

const ID = 'ab12'.repeat(16);
const KEY = 'made-up-key';
/** The container that takes the helper away. */
const TAKER = 'ef56'.repeat(16);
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
  /** What the CLI does, by its first word; it throws to fail. */
  on: Record<string, () => string> = {};
  constructor(private readonly me: Inspect, socket = '/var/run/docker.sock') {
    super(socket, () => []);
  }
  override inspectContainer = async (id: string): Promise<Inspect> => (this.asked.push(id), this.me);
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.cli.push(args);
    return { stdout: this.on[args[0]!]?.() ?? (args[0] === 'run' ? `${TAKER}\n` : ''), stderr: '' };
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

/** What the docker CLI writes when Docker refuses, by its version. */
const CONFLICT = `Error response from daemon: Error when allocating new name: Conflict. The container name "/quietus-leave-1-go" is already in use by container "${'cd34'.repeat(16)}". You have to remove (or rename) that container to be able to reuse that name.`;
const RENAME_28 = `${CONFLICT}\nError: failed to rename container named ${TAKER}\n`;
const RENAME_29 = `failed to rename container: ${CONFLICT}\n`;
const RUN_28 = "docker: Error response from daemon: No such image: x\n\nRun 'docker run --help' for more information\n";

describe('a helper removes its own container', () => {
  it('starts one container: its own image, no pull, no network, only the Docker socket, and its own full id', async (t) => {
    folders(t);
    const d = new Recorded(withData(own()));
    assert.deepEqual(await d.startOwnRemoval(UNTIL, KEY, PROBE), { container: 'quietus', dataFolder: '/srv/quietus/data' });
    assert.deepEqual(d.asked, [ID]);
    const args = d.cli[0]!;
    const name = args[args.indexOf('--name') + 1]!;
    assert.match(name, /^quietus-leave-[0-9a-f]{8}$/);
    assert.deepEqual(d.cli.slice(1), [['rename', TAKER, `${name}-go`]], 'it may begin only once Docker said that it runs');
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
    ['its data is in memory', () => withData(own({ Mounts: own().Mounts!.map((m) => (m.Destination === '/data' ? { Type: 'tmpfs', Source: '', Destination: '/data' } : m)) })), PROBE, /would go with it/],
    ['Docker deletes it when it stops, and its volumes too', () => withData(own({ HostConfig: { AutoRemove: true }, Mounts: own().Mounts!.map((m) => (m.Destination === '/backups' ? { Type: 'volume', Name: 'x', Source: '/v/x', Destination: '/backups' } : m)) })), PROBE, /--rm/],
    ['its socket has a comma in its path', () => withData(own({ Mounts: own().Mounts!.map((m) => (m.Destination === '/var/run/docker.sock' ? { ...m, Source: '/run/a,b.sock' } : m)) })), PROBE, /cannot mount a path with a comma/],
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

  const fails = (why: string) => (): never => {
    throw new Error(why);
  };
  const broken = (t: TestContext, on: Recorded['on']) => {
    folders(t);
    const d = new Recorded(withData(own()));
    d.on = on;
    return { d, gone: d.startOwnRemoval(UNTIL, KEY, PROBE).then(() => assert.fail('it said yes'), (e: unknown) => e as Error) };
  };
  for (const [what, rm] of [['goes', () => ''], ['was never there', fails('Error response from daemon: No such container: x')]] as const)
    it(`a start that failed or timed out: its container is removed by its own name, and when that one ${what}, nothing will happen`, async (t) => {
      const { d, gone } = broken(t, { run: fails('timed out'), rm });
      const e = await gone;
      assert.ok(!(e instanceof RemovalUnsureError) && /timed out/.test(e.message));
      const run = d.cli[0]!;
      assert.deepEqual(d.cli.slice(1), [['rm', '-f', run[run.indexOf('--name') + 1]!]]);
    });
  it('says in few words why it did not start, never with the command', async (t) => {
    for (const [e, said] of [[{ killed: true, stderr: '' }, 'Docker did not answer in time'], [{ stderr: 'WARNING: x\nError: y\n' }, 'Error: y'], [{ stderr: '' }, 'Docker did not say why'], [{ stderr: RUN_28 }, 'No such image: x'], [{ stderr: "docker: invalid reference format\n\nRun 'docker run --help' for more information\n" }, 'docker: invalid reference format']] as const) {
      const { gone } = broken(t, {
        run: () => {
          throw Object.assign(new Error('Command failed: docker run -d --rm'), e);
        },
      });
      assert.equal((await gone).message, said);
    }
  });
  for (const [cli, stderr] of [['28', RENAME_28], ['29', RENAME_29]] as const)
    it(`a go that Docker refused, in the words of CLI ${cli}: its container is removed by its id, and the reason is Docker's own`, async (t) => {
      const { d, gone } = broken(t, {
        rename: () => {
          throw Object.assign(new Error('Command failed'), { stderr });
        },
      });
      const e = await gone;
      assert.ok(!(e instanceof RemovalUnsureError));
      assert.equal(e.message, 'Error when allocating new name: Conflict. The container name "/quietus-leave-1-go" is already in use by container "cd34cd34cd34". You have to remove (or rename) that container to be able to reuse that name.');
      assert.deepEqual(d.cli.at(-1), ['rm', '-f', TAKER]);
    });
  it('a go without a clear answer may have been given: nothing is taken back, and it says so', async (t) => {
    for (const e of [{ killed: true, stderr: '' }, { killed: true, stderr: RENAME_28 }, { stderr: 'error during connect: EOF\n' }]) {
      const { d, gone } = broken(t, {
        rename: () => {
          throw Object.assign(new Error('Command failed'), e);
        },
      });
      assert.ok((await gone) instanceof RemovalUnsureError);
      assert.deepEqual(d.cli.map((c) => c[0]), ['run', 'rename']);
    }
  });
  it('says so when its container could not be removed either', async (t) => {
    const both: Array<Recorded['on']> = [{ run: fails('timed out'), rm: fails('timed out') }, { rename: fails('Error response from daemon: x'), rm: fails('removal is already in progress') }];
    for (const on of both) assert.ok((await broken(t, on).gone) instanceof RemovalUnsureError);
  });
});

describe('the container that takes it away', () => {
  const run = (t: TestContext, args: string[], docker: string, go = true) => {
    const dir = tmpDir(t, 'q-take-');
    const named = `case "$1" in container) echo "/quietus-leave-0a1b2c3d${go ? '-go' : ''}"; exit 0;; esac`;
    fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n${named}\n${docker}\n`, { mode: 0o755 });
    const began = Date.now();
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/link/take-away.ts', ...args], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const calls = fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf8').trim().split('\n') : [];
    return { status: res.status, ended: Date.now(), ms: Date.now() - began, calls, did: calls.filter((c) => !c.startsWith('container ')) };
  };
  const pick = ({ status, did }: ReturnType<typeof run>) => ({ status, did });
  const soon = (ms: number) => String(Date.now() + ms);

  it('stops and removes that one id, without force and without its volumes', (t) => {
    assert.deepEqual(pick(run(t, [ID, soon(60_000)], 'exit 0')), { status: 0, did: [`stop -t 15 ${ID}`, `rm ${ID}`] });
  });
  it('tries three times; a container that still runs is never forced, and it says that it failed', (t) => {
    // Docker refuses a plain rm of a container that runs.
    const r = run(t, [ID, soon(60_000)], 'exit 1');
    assert.equal(r.status, 1);
    assert.deepEqual(r.did.slice(0, 3), Array.from({ length: 3 }, () => `stop -t 15 ${ID}`));
    assert.ok(r.did.length > 4 && r.did.slice(3).every((c) => c === `rm ${ID}`), r.did.join());
  });
  it('does nothing without the go of the helper, and ends', (t) => {
    const r = run(t, [ID, soon(6_000)], 'exit 0', false);
    assert.deepEqual(pick(r), { status: 1, did: [] });
    assert.ok(r.calls.length > 0);
  });
  it('sends no stop when the rm after it may not fit any more', (t) => {
    assert.deepEqual(pick(run(t, [ID, soon(12_000)], 'exit 0')), { status: 1, did: [] });
  });
  it('asks Docker nothing once its time is over, also when it was started late', (t) => {
    assert.deepEqual(run(t, [ID, soon(-1)], 'exit 0').calls, []);
  });
  it('a stop that hangs past the end: no second one, and the container is still removed, without force', (t) => {
    const end = Date.now() + 26_000;
    const r = run(t, [ID, String(end)], '[ "$1" = stop ] && exec sleep 90; exit 0');
    assert.deepEqual(pick(r), { status: 0, did: [`stop -t 15 ${ID}`, `rm ${ID}`] });
    assert.ok(r.ended < end + 6_000, `${r.ended - end} ms past its end`);
  });
  it('takes nothing but one full id and a time', (t) => {
    const u = String(UNTIL);
    for (const bad of [[], [ID], ['quietus', u], [ID.slice(0, 12), u], [`${ID}0`, u], [ID, ID], [ID, u, ID], ['-f', u], [ID.toUpperCase(), u], [ID, ''], [ID, 'never']]) {
      const { status, calls } = run(t, bad, 'exit 0');
      assert.deepEqual({ status, calls }, { status: 2, calls: [] }, bad.join(' '));
    }
  });
});

/** A backup that is due for a trial, and whose files are gone. */
const stored = (dir: string): BackupRecord => ({ id: 'b1', stackName: 'app', driver: 'volume-tar', backend: 'zstd', fromTag: '1', location: path.join(dir, 'gone', 'manifest.json'), sizeBytes: 1, createdAt: '2026-01-01T00:00:00.000Z', verified: true });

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

  it('refuses while this helper is replaced by a newer version, and says so', async (t) => {
    const h = helper(t);
    h.locks.pause(60_000, 'updated');
    const res = await h.leave();
    assert.deepEqual([res.status, res.body.error], [409, 'helper-busy']);
    assert.match(res.body.message ?? '', /being updated now.*Nothing was removed/);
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

  it('the last stop has its 15 seconds within the pause', () => {
    assert.ok(LEAVE_END_MS + 15_000 <= LEAVE_PAUSE_MS);
  });

  it('starts no scheduled backup and tries out no stored one in the pause, and both after it', async (t) => {
    const h = helper(t);
    h.db.updateStack('app', { backupSchedule: 'every-12h' });
    const backup = t.mock.method(h.backups, 'createBackup', async () => null);
    h.db.addBackup(stored(h.dir));
    await h.leave();
    await h.backups.runDueScheduledBackups();
    assert.equal(backup.mock.callCount(), 0);
    assert.equal(await h.backups.proveOneDue(), null);
    assert.equal(h.db.listBackups('app')[0]?.proof, undefined);
    t.mock.method(Date, 'now', () => new Date().getTime() + 91_000);
    await h.backups.runDueScheduledBackups();
    assert.equal(backup.mock.callCount(), 1);
    assert.equal((await h.backups.proveOneDue())?.state, 'failed');
  });

  it('refuses while a stored backup is being tried out', async (t) => {
    const h = helper(t);
    h.db.addBackup(stored(h.dir));
    let done = (): void => undefined;
    const held = new Promise<void>((r) => (done = r));
    let reached = (): void => undefined;
    const under = new Promise<void>((r) => (reached = r));
    // Its files are gone, so the trial fails; its alert holds it open.
    h.backups.alert = async () => (reached(), held);
    const trial = h.backups.proveOneDue();
    await under;
    assert.equal((await h.leave()).body.error, 'helper-busy');
    assert.equal(h.started(), 0);
    done();
    await trial;
    assert.equal((await h.leave()).status, 200);
  });

  it('a step left over from ended work starts nothing in the pause; work that runs may still take a second lock', async (t) => {
    const h = helper(t);
    let go = (): void => undefined;
    const later = new Promise<void>((r) => (go = r));
    let left: Promise<unknown> = Promise.resolve();
    await h.locks.withStackLock('app', 'update', async () => {
      left = later.then(() => h.locks.withStackLock('other', 'update', async () => 'started'));
      left.catch(() => undefined);
    });
    await h.locks.withStackLock('app', 'update', async () => {
      h.locks.pause(60_000);
      assert.equal(await h.locks.withStackLock('second', 'backup', async () => 'ran'), 'ran');
      assert.equal(await h.locks.withGlobalLock('x', 'x', async () => 'ran'), 'ran');
    });
    go();
    await assert.rejects(left, (e) => e instanceof StoppingError && /may be about to be removed/.test(e.message));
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
