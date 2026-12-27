import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { type ComposeTarget, resolveHostPath, stackComposeTarget } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { type ComposeConfigResult, DockerClient, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/**
 * C05 round 5 (review of 2dbe0a7). P1-1: no stacks-root exception. P2-1: volumes made outside Compose with a device
 * are judged as binds of it. P2-2: a path Quietus cannot see is resolved on the host by one read-only helper run.
 * P3: the protected tag re-checks running containers (note only); error notes dedupe on the summary.
 * Written to load on 2dbe0a7: no new imports or fields in object literals, so that code fails by assertion.
 */
type Note = { stackName: string; outcome: string; summary: string; details: string | null };
type Self = Awaited<ReturnType<DockerClient['selfView']>>;
type Host = {
  config: object;
  declared: (stack: string) => ComposeConfigResult;
  volumes?: DockerResourceOwner[];
  self?: Self;
  /** The host helper's answer for these paths (its stdout), or an Error it fails with. */
  onHost?: (paths: string[]) => string | Error;
};

/** The host as the helper sees it: the test's own filesystem, every path visible. */
const realHost = (paths: string[]) => JSON.stringify(Object.fromEntries(paths.map((p) => [p, resolveHostPath(p, null)])));

class World extends DockerClient {
  /** compose subcommands run, e.g. ['config', 'up']. */
  verbs: string[] = [];
  /** `docker run` argument lists (the host helper). */
  runs: string[][] = [];
  constructor(
    stacks: () => readonly StackRecord[],
    private readonly h: Host,
    note?: (n: Note) => void,
  ) {
    super('/nonexistent.sock', stacks, note ? { note } : {});
    this.setStackLocks(UNLOCKED_FOR_TESTS);
    // The bind sources here are made up. As in a container, a missing one is not judged (R03b: redeploy-guard.test.ts).
    Reflect.set(this, 'inContainer', true);
  }
  override async selfView(): Promise<Self> {
    return this.h.self ?? null;
  }
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    if (args[0] === 'run') {
      this.runs.push(args);
      const out = (this.h.onHost ?? realHost)(args.slice(args.lastIndexOf('--') + 1));
      if (out instanceof Error) throw out;
      return { stdout: out, stderr: '' };
    }
    if (args[0] !== 'compose') return { stdout: '', stderr: '' };
    this.verbs.push(args[args.indexOf('-f') + 2] ?? '');
    return { stdout: args.includes('config') ? JSON.stringify(this.h.config) : '', stderr: '' };
  }
  protected override async projectContainers() {
    return [];
  }
  override async listVolumes(): Promise<DockerResourceOwner[]> {
    return this.h.volumes ?? [];
  }
  override async listContainers(): Promise<ContainerRecord[]> {
    return [];
  }
  override async listNetworks(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async inspectContainer(name: string): Promise<never> {
    throw new Error(`No such container: ${name}`);
  }
  override async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    return this.h.declared(target.stackName);
  }
}

const bindAt = (name: string, binds: Array<[string, boolean]>) => ({
  name,
  services: { s: { image: 'busybox', volumes: binds.map(([source, ro], i) => ({ type: 'bind', source, target: `/in${i}`, ...(ro ? { read_only: true } : {}) })) } },
});

/** <tmp>/stacks (Quietus's one same-path mount when `inContainer`) and a protected `vault` whose data is `data`. */
function lab(t: TestContext) {
  // Not under /tmp: the guard treats /tmp as a shared host path, never a stack's data. The checkout is writable.
  const raid = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.quietus-c05r5-')));
  t.after(() => fs.rmSync(raid, { recursive: true, force: true }));
  const stacksDir = path.join(raid, 'stacks');
  fs.mkdirSync(path.join(stacksDir, 'vault', 'data'), { recursive: true });
  const vault = (data: string) =>
    makeStack({ name: 'vault', tags: ['protected'], containers: [makeContainer({ name: 'vault-web', stackName: 'vault', mounts: [{ type: 'bind', source: data, destination: '/data' }] })] });
  const declared =
    (data: string) =>
    (s: string): ComposeConfigResult => ({ ok: true, name: s, volumes: [], networks: [], binds: s === 'vault' ? [data] : [] });
  const stack = (name: string) => {
    fs.mkdirSync(path.join(stacksDir, name), { recursive: true });
    const file = path.join(stacksDir, name, 'compose.yaml');
    fs.writeFileSync(file, 'services:\n  s:\n    image: busybox\n');
    return stackComposeTarget(stacksDir, { name, containers: [] }, file);
  };
  // Built apart from the call, so `image` is not checked against the SelfView of the code before the fix.
  const inContainer = { id: 'self-id', image: 'sha256:5e1f', mounts: [{ source: stacksDir, destination: stacksDir }] };
  return { raid, stacksDir, vault, declared, stack, inContainer };
}

const refusedFor = (owner: string) => new RegExp(`holds data of ${owner}, and ${owner} is protected`);

describe('C05 round 5 P1-1: a writable bind of the stacks root follows the parent rule (no exception)', () => {
  /** The whole app (UI, operator, agent) over protected `vault` (data in its folder) and a plain `mgr` that binds the stacks root. */
  async function routeRig(t: TestContext, readOnly: boolean) {
    const holder: { world: World | null } = { world: null };
    const w = (): World => {
      if (!holder.world) throw new Error('world not built');
      return holder.world;
    };
    const r = await protectedRig(t, {
      composeConfigValidate: (...a) => w().composeConfigValidate(...a),
      composeUp: (...a) => w().composeUp(...a),
    });
    const data = path.join(r.stacksDir, 'vault', 'data');
    fs.mkdirSync(data, { recursive: true });
    const mgrFile = createStackOnDisk(r.stacksDir, 'mgr', 'services:\n  s:\n    image: busybox\n    volumes:\n      - ..:/stacks\n');
    r.db.upsertDiscoveredContainers([
      ...r.db.listStacks().flatMap((s) => s.containers),
      makeContainer({ name: 'mgr-s', stackName: 'mgr', serviceName: 's', composeFile: mgrFile }),
    ]);
    r.db.updateStack('mgr', { apiTier: 'L3' });
    Reflect.set(r.worker, 'activeToken', { token: 'agent-tok', stackName: 'mgr', queueId: 'q1' });
    const notes: Note[] = [];
    holder.world = new World(
      () => r.db.listStacks(),
      {
        config: bindAt('mgr', [[r.stacksDir, readOnly]]),
        declared: (s) => ({ ok: true, name: s, volumes: [], networks: [], binds: s === 'vault' ? [data] : [r.stacksDir], readOnly: readOnly && s !== 'vault' ? [r.stacksDir] : [] }),
      },
      (n) => notes.push(n),
    );
    const ops = r.db.createOperatorApiKey({ name: 'ops', scope: 'lifecycle-ops', allowEnvAccess: false }).rawKey;
    const opsSend = (method: string, url: string, body?: unknown) =>
      r.built.app.request(url, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ops}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { ...r, world: w(), notes, opsSend };
  }

  const create = { name: 'mgr2', composeYaml: 'services:\n  s:\n    image: busybox\n    volumes:\n      - ..:/stacks\n', deploy: true };

  it('an unprotected manager is refused through the UI (lifecycle up, create and deploy); nothing starts', async (t) => {
    const r = await routeRig(t, false);
    const up = await r.ui('POST', '/api/stacks/mgr/lifecycle/up');
    assert.equal(up.status, 409);
    assert.match(await up.text(), refusedFor('vault'));
    const made = await r.ui('POST', '/api/stacks', create);
    assert.ok(made.status >= 400, `create answered ${made.status}`);
    assert.match(await made.text(), refusedFor('vault'));
    assert.equal(fs.existsSync(path.join(r.stacksDir, 'mgr2')), false, 'the refused stack left a folder');
    assert.ok(!r.world.verbs.includes('up'), JSON.stringify(r.world.verbs));
  });

  it('an unprotected manager is refused through the operator API (lifecycle-ops key: up, create with deploy)', async (t) => {
    const r = await routeRig(t, false);
    const up = await r.opsSend('POST', '/api/v1/stacks/mgr/up');
    assert.equal(up.status, 409);
    assert.match(await up.text(), refusedFor('vault'));
    const made = await r.opsSend('POST', '/api/v1/stacks', create);
    assert.ok(made.status >= 400, `create answered ${made.status}`);
    assert.match(await made.text(), refusedFor('vault'));
    assert.equal(fs.existsSync(path.join(r.stacksDir, 'mgr2')), false, 'the refused stack left a folder');
    assert.ok(!r.world.verbs.includes('up'), JSON.stringify(r.world.verbs));
  });

  it('an unprotected manager is refused through the agent (compose.up)', async (t) => {
    const r = await routeRig(t, false);
    const res = await r.agent({ stack: 'mgr', action: 'compose.up', params: {} });
    assert.equal(res.status, 409);
    assert.match(await res.text(), refusedFor('vault'));
    assert.ok(!r.world.verbs.includes('up'), JSON.stringify(r.world.verbs));
  });

  it('the same manager tagged protected starts', async (t) => {
    const r = await routeRig(t, false);
    r.db.updateStack('mgr', { tags: ['protected'] });
    const up = await r.ui('POST', '/api/stacks/mgr/lifecycle/up', undefined, { 'X-Confirm-Name': 'mgr' });
    assert.equal(up.status, 200, await up.text());
    assert.deepEqual(r.world.verbs, ['config', 'up']);
  });

  it('the same bind read-only starts, with the note', async (t) => {
    const r = await routeRig(t, true);
    const up = await r.ui('POST', '/api/stacks/mgr/lifecycle/up');
    assert.equal(up.status, 200, await up.text());
    assert.deepEqual(r.world.verbs, ['config', 'up']);
    assert.ok(r.notes.some((n) => n.stackName === 'mgr' && /read-only; it holds data of vault, which is protected/.test(n.summary)), JSON.stringify(r.notes));
  });
});

describe('C05 round 5 P2-1: a volume made outside Compose with a device is judged as a bind of it', () => {
  /** A stack that mounts the existing volume `ext` (external), read-only when `ro`. */
  const mounting = (ro: boolean) => ({
    name: 'disk',
    services: { s: { image: 'busybox', volumes: [{ type: 'volume', source: 'ext', target: '/ext', ...(ro ? { read_only: true } : {}) }] } },
    volumes: { ext: { name: 'ext', external: true } },
  });
  /** `ext` as the Engine lists it: no compose project, these driver options. Built apart from the list (new field). */
  const ext = (options: Record<string, string>): DockerResourceOwner => {
    const v = { name: 'ext', project: '', options };
    return v;
  };

  it('device = protected data with o=bind: writable is refused, read-only starts with the note', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const volumes = [ext({ type: 'none', o: 'bind', device: data })];
    const rw = new World(() => [l.vault(data)], { config: mounting(false), declared: l.declared(data), volumes });
    await assert.rejects(rw.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(rw.verbs, ['config']);
    const notes: Note[] = [];
    const ro = new World(() => [l.vault(data)], { config: mounting(true), declared: l.declared(data), volumes }, (n) => notes.push(n));
    await ro.composeUp(l.stack('disk'));
    assert.deepEqual(ro.verbs, ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'disk' && /read-only; it holds data of vault/.test(n.summary)), JSON.stringify(notes));
  });

  it('a block device (ext4 on /dev/...) counts as a writable bind of /: refused', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const docker = new World(() => [l.vault(data)], { config: mounting(true), declared: l.declared(data), volumes: [ext({ type: 'ext4', device: '/dev/quietus-c05r5' })] });
    await assert.rejects(docker.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
  });

  it('overlay: a lowerdir in protected data is read-only (starts, noted); an upperdir or workdir in it is refused', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const mine = path.join(l.raid, 'mine');
    const overlay = (o: string) => [ext({ type: 'overlay', device: 'overlay', o })];
    const notes: Note[] = [];
    const lower = new World(
      () => [l.vault(data)],
      { config: mounting(false), declared: l.declared(data), volumes: overlay(`lowerdir=${path.join(data, 'lib')}:${mine}/l2,upperdir=${mine}/up,workdir=${mine}/work`) },
      (n) => notes.push(n),
    );
    await lower.composeUp(l.stack('disk'));
    assert.deepEqual(lower.verbs, ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'disk' && /read-only; it holds data of vault/.test(n.summary)), JSON.stringify(notes));
    for (const o of [`lowerdir=${mine}/l,upperdir=${data}/up,workdir=${mine}/work`, `lowerdir=${mine}/l,upperdir=${mine}/up,workdir=${data}/work`]) {
      const docker = new World(() => [l.vault(data)], { config: mounting(false), declared: l.declared(data), volumes: overlay(o) });
      await assert.rejects(docker.composeUp(l.stack('disk')), refusedFor('vault'), o);
      assert.deepEqual(docker.verbs, ['config']);
    }
  });
});

describe('C05 round 5 P2-2: a path Quietus cannot see is resolved on the host by one read-only helper', () => {
  it('a host symlink outside every mount that points at protected data: writable refused, read-only noted', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    fs.mkdirSync(path.join(data, 'books'), { recursive: true });
    fs.symlinkSync(data, path.join(l.raid, 'link'));
    const via = path.join(l.raid, 'link', 'books');
    const rw = new World(() => [l.vault(data)], { config: bindAt('thief', [[via, false]]), declared: l.declared(data), self: l.inContainer });
    await assert.rejects(rw.composeUp(l.stack('thief')), refusedFor('vault'));
    assert.deepEqual(rw.verbs, ['config']);
    assert.equal(rw.runs.length, 1);
    const notes: Note[] = [];
    const ro = new World(() => [l.vault(data)], { config: bindAt('reader', [[via, true]]), declared: l.declared(data), self: l.inContainer }, (n) => notes.push(n));
    await ro.composeUp(l.stack('reader'));
    assert.deepEqual(ro.verbs, ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'reader' && /read-only; it holds data of vault/.test(n.summary)), JSON.stringify(notes));
  });

  it('the /opt -> /data/opt form: protected data named through a host link matches a bind of the real folder', async (t) => {
    const l = lab(t);
    fs.mkdirSync(path.join(l.raid, 'data', 'opt', 'app'), { recursive: true });
    fs.symlinkSync(path.join(l.raid, 'data', 'opt'), path.join(l.raid, 'opt'));
    const named = path.join(l.raid, 'opt', 'app');
    const docker = new World(() => [l.vault(named)], { config: bindAt('thief', [[path.join(l.raid, 'data', 'opt', 'app'), false]]), declared: l.declared(named), self: l.inContainer });
    await assert.rejects(docker.composeUp(l.stack('thief')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
    assert.equal(docker.runs.length, 1, 'both sides in one helper run');
  });

  it('the helper fails: a writable bind it was asked about is refused, naming the path; read-only starts with a note', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const plain = path.join(l.raid, 'docker_volumes', 'app');
    const fail = () => new Error('docker: Error response from daemon: timeout');
    const rw = new World(() => [l.vault(data)], { config: bindAt('app', [[plain, false]]), declared: l.declared(data), self: l.inContainer, onHost: fail });
    await assert.rejects(rw.composeUp(l.stack('app')), (err: Error) => err.message.includes(plain) && /vault/.test(err.message) && /Nothing was started/.test(err.message));
    assert.deepEqual(rw.verbs, ['config']);
    const notes: Note[] = [];
    const ro = new World(() => [l.vault(data)], { config: bindAt('app', [[plain, true]]), declared: l.declared(data), self: l.inContainer, onHost: fail }, (n) => notes.push(n));
    await ro.composeUp(l.stack('app'));
    assert.deepEqual(ro.verbs, ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'app' && n.summary.includes(plain) && /read-only/.test(n.summary)), JSON.stringify(notes));
  });

  it('C03: the helper is retried once: one failure still starts the stack, two refuse it', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const plain = path.join(l.raid, 'docker_volumes', 'app');
    let n = 0;
    const flaky = (paths: string[]) => (++n === 1 ? new Error('docker: Error response from daemon: timeout') : realHost(paths));
    const once = new World(() => [l.vault(data)], { config: bindAt('app', [[plain, false]]), declared: l.declared(data), self: l.inContainer, onHost: flaky });
    await once.composeUp(l.stack('app'));
    assert.deepEqual(once.verbs, ['config', 'up']);
    assert.equal(once.runs.length, 2);
    assert.notEqual(once.runs[0]![once.runs[0]!.indexOf('--name') + 1], once.runs[1]![once.runs[1]!.indexOf('--name') + 1], 'the retry has its own name');
    const fail = () => new Error('docker: Error response from daemon: timeout');
    const twice = new World(() => [l.vault(data)], { config: bindAt('app', [[plain, false]]), declared: l.declared(data), self: l.inContainer, onHost: fail });
    await assert.rejects(twice.composeUp(l.stack('app')), (err: Error) => err.message.includes(plain) && /Nothing was started/.test(err.message));
    assert.equal(twice.runs.length, 2, 'retried once, not more');
  });

  it('the shape of the real apps (plain writable binds under a disk folder) starts with exactly one helper run', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const vols = path.join(l.raid, 'docker_volumes');
    const binds: Array<[string, boolean]> = [[path.join(vols, 'app', 'config'), false], [path.join(vols, 'app', 'media'), false], [path.join(vols, 'app', 'cache'), true]];
    const docker = new World(() => [l.vault(data)], { config: bindAt('app', binds), declared: l.declared(data), self: l.inContainer });
    await docker.composeUp(l.stack('app'));
    assert.deepEqual(docker.verbs, ['config', 'up']);
    assert.equal(docker.runs.length, 1, JSON.stringify(docker.runs));
    const run = docker.runs[0]!.join(' ');
    for (const flag of ['--rm', '--network none', '--read-only', '--cap-drop ALL --cap-add DAC_READ_SEARCH', '--security-opt no-new-privileges', '-v /:/h:ro', 'sha256:5e1f', '--root /h']) assert.ok(run.includes(flag), `${flag} missing: ${run}`);
  });

  it('no protected stack: no helper run', async (t) => {
    const l = lab(t);
    const docker = new World(() => [], { config: bindAt('app', [[path.join(l.raid, 'x'), false]]), declared: l.declared('/nowhere'), self: l.inContainer });
    await docker.composeUp(l.stack('app'));
    assert.deepEqual(docker.verbs, ['config', 'up']);
    assert.equal(docker.runs.length, 0);
  });

  it('Quietus on the host (no container): no helper run, the link resolves directly', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    fs.mkdirSync(data);
    fs.symlinkSync(data, path.join(l.raid, 'link'));
    const docker = new World(() => [l.vault(data)], { config: bindAt('thief', [[path.join(l.raid, 'link'), false]]), declared: l.declared(data) });
    await assert.rejects(docker.composeUp(l.stack('thief')), refusedFor('vault'));
    assert.equal(docker.runs.length, 0);
  });

  it('resolveHostPath under a root prefix: absolute links stay under it, `..` never leaves it', (t) => {
    const l = lab(t);
    const h = path.join(l.raid, 'h');
    fs.mkdirSync(path.join(h, 'data', 'opt'), { recursive: true });
    fs.symlinkSync('/data/opt', path.join(h, 'opt'));
    fs.symlinkSync('../../../../..', path.join(h, 'up'));
    const under = (p: string) => Reflect.apply(resolveHostPath, undefined, [p, null, h]) as unknown;
    assert.deepEqual(under('/opt/app'), { path: '/data/opt/app', exact: true });
    assert.deepEqual(under('/up/data'), { path: '/data', exact: true });
  });
});

describe('C05 round 5 P3', () => {
  it('(3) tagging a stack protected notes a running container of another stack that would now be refused; nothing is stopped', async (t) => {
    const r = await protectedRig(t);
    const cloudData = '/srv/quietus-c05r5-cloud';
    r.db.upsertDiscoveredContainers([
      ...r.db.listStacks().flatMap((s) => s.containers),
      makeContainer({ name: 'cloud-app', stackName: 'cloud', mounts: [{ type: 'bind', source: cloudData, destination: '/data' }] }),
      makeContainer({ name: 'shelf-app', stackName: 'shelf', mounts: [{ type: 'bind', source: path.join(cloudData, 'books'), destination: '/books' }] }),
    ]);
    r.resetCalls();
    const res = await r.ui('PATCH', '/api/stacks/cloud', { tags: ['protected'] });
    assert.equal(res.status, 200, await res.text());
    const logs = r.db.listWorkLogs(50).filter((w) => w.stackName === 'shelf');
    assert.ok(logs.some((w) => /cloud/.test(w.summary) && /protected/.test(w.summary) && /left running/.test(w.summary)), JSON.stringify(logs));
    assert.deepEqual(r.sideEffects(), []);
  });

  it('(5) a broken protected config whose error text changes each read is noted once', async (t) => {
    const l = lab(t);
    let n = 0;
    const notes: Note[] = [];
    const declared = (s: string): ComposeConfigResult => (s === 'vault' ? { ok: false, error: `yaml: line 2 (read ${++n})` } : { ok: true, name: s, volumes: [], networks: [] });
    const docker = new World(() => [l.vault('/srv/quietus-c05r5-v')], { config: bindAt('plain', [['/srv/quietus-c05r5-other', false]]), declared }, (x) => notes.push(x));
    await assert.rejects(docker.composeUp(l.stack('plain')), /never read vault's compose config/);
    await assert.rejects(docker.composeUp(l.stack('plain')), /never read vault's compose config/);
    assert.equal(notes.filter((x) => x.stackName === 'vault' && x.outcome === 'error').length, 1, JSON.stringify(notes));
  });
});

/**
 * C05 round 6 (review of e589942). P2: a folder above Quietus's same-path mount that it walked as text may be a host
 * link; every such path now goes to the one host check, the protected folder and stacks root included. P3: the
 * image-less refusal says why; existing volumes of the stack's own project are judged by their options; escaped
 * commas in options and non-local drivers fail closed. Loads on e589942: no new imports, no new literal fields.
 */
describe('C05 round 6 P2: a host link above the same-path stacks mount', () => {
  /** <raid>/opt -> <raid>/srv/opt on the host; Quietus mounts <raid>/opt/stacks at the same path (the /opt -> /srv/opt form). */
  function linked(t: TestContext) {
    const l = lab(t);
    const realOpt = path.join(l.raid, 'srv', 'opt');
    fs.mkdirSync(path.join(realOpt, 'stacks', 'common', 'books'), { recursive: true });
    fs.symlinkSync(realOpt, path.join(l.raid, 'opt'));
    const stacksDir = path.join(l.raid, 'opt', 'stacks');
    const stack = (name: string) => {
      fs.mkdirSync(path.join(stacksDir, name), { recursive: true });
      const file = path.join(stacksDir, name, 'compose.yaml');
      fs.writeFileSync(file, 'services:\n  s:\n    image: busybox\n');
      return stackComposeTarget(stacksDir, { name, containers: [] }, file);
    };
    const self = { id: 'self-id', image: 'sha256:5e1f', mounts: [{ source: stacksDir, destination: stacksDir }] };
    return { l, realOpt, stacksDir, stack, self };
  }

  it('protected data named through the link, a thief binds the real host path writable: refused, one helper run', async (t) => {
    const k = linked(t);
    const named = path.join(k.stacksDir, 'common', 'books');
    const real = path.join(k.realOpt, 'stacks', 'common', 'books');
    const docker = new World(() => [k.l.vault(named)], { config: bindAt('thief', [[real, false]]), declared: k.l.declared(named), self: k.self });
    await assert.rejects(docker.composeUp(k.stack('thief')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
    assert.equal(docker.runs.length, 1, 'both sides in one helper run');
  });

  it('the reverse: protected data given by its real path, the thief binds it through the link: refused, one helper run', async (t) => {
    const k = linked(t);
    const real = path.join(k.realOpt, 'stacks', 'common', 'books');
    const via = path.join(k.stacksDir, 'common', 'books');
    const docker = new World(() => [k.l.vault(real)], { config: bindAt('thief', [[via, false]]), declared: k.l.declared(real), self: k.self });
    await assert.rejects(docker.composeUp(k.stack('thief')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
    assert.equal(docker.runs.length, 1, 'both sides in one helper run');
  });

  it('cost: a start binding only its own folder runs the helper once (was 0); a start with no bind runs none', async (t) => {
    const l = lab(t);
    const data = path.join(l.stacksDir, 'vault', 'data');
    const own = path.join(l.stacksDir, 'app', 'data');
    fs.mkdirSync(own, { recursive: true });
    const bound = new World(() => [l.vault(data)], { config: bindAt('app', [[own, false]]), declared: l.declared(data), self: l.inContainer });
    await bound.composeUp(l.stack('app'));
    assert.deepEqual(bound.verbs, ['config', 'up']);
    assert.equal(bound.runs.length, 1, JSON.stringify(bound.runs));
    const outside = path.join(l.raid, 'vault-data');
    const none = new World(() => [l.vault(outside)], { config: bindAt('app', []), declared: l.declared(outside), self: l.inContainer });
    await none.composeUp(l.stack('app'));
    assert.deepEqual(none.verbs, ['config', 'up']);
    assert.equal(none.runs.length, 0, 'nothing to compare: no helper');
  });
});

describe('C05 round 6 P3', () => {
  const mounting = (ro: boolean) => ({
    name: 'disk',
    services: { s: { image: 'busybox', volumes: [{ type: 'volume', source: 'ext', target: '/ext', ...(ro ? { read_only: true } : {}) }] } },
    volumes: { ext: { name: 'ext', external: true } },
  });
  /** `ext` as the Engine lists it. Built apart from the list (fields the old type lacks). */
  const ext = (project: string, options: Record<string, string>, driver = 'local'): DockerResourceOwner => {
    const v = { name: 'ext', project, options, driver };
    return v;
  };

  it('(2) Quietus cannot read its own container: the refusal says so', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const blind = { id: null, mounts: [] };
    const docker = new World(() => [l.vault(data)], { config: bindAt('app', [[path.join(l.raid, 'x'), false]]), declared: l.declared(data), self: blind });
    await assert.rejects(docker.composeUp(l.stack('app')), /could not read its own container, so it cannot check this path/);
    assert.deepEqual(docker.verbs, ['config']);
    assert.equal(docker.runs.length, 0);
  });

  it("(3) an existing volume of the stack's own project is judged by its options: a bind of protected data is refused", async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const docker = new World(() => [l.vault(data)], { config: mounting(false), declared: l.declared(data), volumes: [ext('disk', { type: 'none', o: 'bind', device: data })] });
    await assert.rejects(docker.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
  });

  it('(3) overlay options with an escaped comma cannot be parsed: refused', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'v,d');
    const mine = path.join(l.raid, 'mine');
    const o = `lowerdir=${mine}/l,upperdir=${l.raid}/v\\,d/up,workdir=${mine}/w`;
    const docker = new World(() => [l.vault(data)], { config: mounting(false), declared: l.declared(data), volumes: [ext('', { type: 'overlay', device: 'overlay', o })] });
    await assert.rejects(docker.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(docker.verbs, ['config']);
  });

  it('(3) a non-local driver with a path option (mountpoint) is a writable bind of that path: refused', async (t) => {
    const l = lab(t);
    const data = path.join(l.raid, 'vault-data');
    const listed = new World(() => [l.vault(data)], { config: mounting(false), declared: l.declared(data), volumes: [ext('', { mountpoint: data }, 'local-persist')] });
    await assert.rejects(listed.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(listed.verbs, ['config']);
    const declaredHere = { name: 'disk', services: mounting(false).services, volumes: { ext: { name: 'ext', driver: 'local-persist', driver_opts: { mountpoint: data } } } };
    const composed = new World(() => [l.vault(data)], { config: declaredHere, declared: l.declared(data) });
    await assert.rejects(composed.composeUp(l.stack('disk')), refusedFor('vault'));
    assert.deepEqual(composed.verbs, ['config']);
  });
});
