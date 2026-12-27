import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { type ComposeTarget, resolveHostPath, stackComposeTarget } from '../src/server/compose-args.js';
import { QuietusDB } from '../src/server/db.js';
import { type ComposeConfigResult, DockerClient, type DockerApi, type DockerResourceOwner, type SelfView, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * C05 round 3 (review of 4333183b, rebased on 8468a78): P1-1 volumes_from, P2-1 writable parents of protected data,
 * P2-2 one host path resolver, P2-3 device volumes and privileged/devices, P2-5 protected config notes. The real
 * DockerClient's start check runs; only the Engine and the compose CLI are answered.
 */
type Note = { stackName: string; outcome: string; summary: string; details: string | null };
type Hooks = { declared?: QuietusDB; note?: (n: Note) => void };
type Inspected = Awaited<ReturnType<DockerApi['inspectContainer']>>;

class World extends DockerClient {
  calls: string[][] = [];
  constructor(
    stacks: StackRecord[],
    private readonly w: { config: object; declared: (stack: string) => ComposeConfigResult; containers?: Record<string, Inspected> },
    guard: Hooks = {},
  ) {
    super('/nonexistent.sock', () => stacks, guard);
    this.setStackLocks(UNLOCKED_FOR_TESTS);
    // The bind sources here are made up. As in a container, a missing one is not judged (R03b: redeploy-guard.test.ts).
    Reflect.set(this, 'inContainer', true);
  }
  /** Quietus on the host: every path is the host's (a test run inside a container would see none of them). */
  override async selfView() {
    return null;
  }
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push(args);
    return { stdout: args.includes('config') ? JSON.stringify(this.w.config) : '', stderr: '' };
  }
  protected override async projectContainers() {
    return [];
  }
  override async listVolumes(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async listContainers(): Promise<ContainerRecord[]> {
    return [];
  }
  override async listNetworks(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async inspectContainer(name: string): Promise<Inspected> {
    const c = this.w.containers?.[name];
    if (!c) throw new Error(`No such container: ${name}`);
    return c;
  }
  override async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    return this.w.declared(target.stackName);
  }
  /** The compose subcommands run, e.g. ['config', 'up']. */
  commands(): string[] {
    return this.calls.map((c) => c[c.indexOf('-f') + 2] ?? '');
  }
}

/** <tmp>/stacks with a protected `vault` whose data is /srv/quietus-c05r3-vault-data (need not exist). */
function lab(t: TestContext) {
  const raid = fs.realpathSync(tmpDir(t, 'quietus-c05r3-'));
  const stacksDir = path.join(raid, 'stacks');
  const outside = '/srv/quietus-c05r3-vault-data';
  fs.mkdirSync(path.join(stacksDir, 'vault'), { recursive: true });
  fs.writeFileSync(path.join(stacksDir, 'vault', 'compose.yaml'), `services:\n  web:\n    image: busybox\n    volumes:\n      - ${outside}:/data\n`);
  const vault = makeStack({
    name: 'vault',
    tags: ['protected'],
    containers: [makeContainer({ name: 'vault-web', stackName: 'vault', mounts: [{ type: 'bind', source: outside, destination: '/data' }] })],
  });
  const stack = (name: string) => {
    fs.mkdirSync(path.join(stacksDir, name), { recursive: true });
    const file = path.join(stacksDir, name, 'compose.yaml');
    fs.writeFileSync(file, 'services:\n  s:\n    image: busybox\n');
    return stackComposeTarget(stacksDir, { name, containers: [] }, file);
  };
  const ok = (): ComposeConfigResult => ({ ok: true, name: 'vault', volumes: [], networks: [], binds: [outside] });
  // vault-web as the Engine reports it: its compose project and a writable bind of its data. Built apart from the
  // return so the RW field is not checked against the declared inspect type.
  const mounts = [{ Type: 'bind', Source: outside, Destination: '/data', RW: true }];
  const vaultWeb: Inspected = { Id: 'id-vault-web', Name: '/vault-web', Config: { Labels: { 'com.docker.compose.project': 'vault' } }, Mounts: mounts };
  return { raid, stacksDir, outside, vault, stack, ok, containers: { 'vault-web': vaultWeb } };
}

const bindAt = (name: string, source: string, readOnly: boolean, extra: object = {}) => ({
  name,
  services: { s: { image: 'busybox', volumes: [{ type: 'bind', source, target: '/in', ...(readOnly ? { read_only: true } : {}) }], ...extra } },
});

describe('C05 round 3 P1-1: volumes_from is checked', () => {
  it('volumes_from a protected stack\'s container (rw by default) is refused; nothing starts', async (t) => {
    const l = lab(t);
    const config = { name: 'thief', services: { s: { image: 'busybox', volumes_from: ['container:vault-web'] } } };
    const docker = new World([l.vault], { config, declared: () => l.ok(), containers: l.containers });
    await assert.rejects(docker.composeUp(l.stack('thief')), /vault-web.*vault, which is protected|holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('volumes_from the same container with :ro starts, with the read-only note', async (t) => {
    const l = lab(t);
    const notes: Note[] = [];
    const config = { name: 'reader', services: { s: { image: 'busybox', volumes_from: ['container:vault-web:ro'] } } };
    const docker = new World([l.vault], { config, declared: () => l.ok(), containers: l.containers }, { note: (n) => notes.push(n) });
    await docker.composeUp(l.stack('reader'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'reader' && n.outcome === 'info' && /read-only.*vault, which is protected/.test(n.summary)), JSON.stringify(notes));
  });

  it('volumes_from a service of the same stack with :rw makes its read-only mount of protected data writable: refused', async (t) => {
    const l = lab(t);
    const config = {
      name: 'thief',
      services: {
        b: { image: 'busybox', volumes: [{ type: 'bind', source: path.join(l.outside, 'books'), target: '/b', read_only: true }] },
        a: { image: 'busybox', volumes_from: ['b:rw'] },
      },
    };
    const docker = new World([l.vault], { config, declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });
});

describe('C05 round 3 P2-1: a non-protected stack binds a parent of protected data only read-only', () => {
  it('(b) a writable bind of /srv, above vault\'s data, is refused naming vault', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: bindAt('plain', '/srv', false), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('plain')), /\/srv.*vault, which is protected|holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('(c) the same bind read-only starts, with the note', async (t) => {
    const l = lab(t);
    const notes: Note[] = [];
    const docker = new World([l.vault], { config: bindAt('plain', '/srv', true), declared: () => l.ok() }, { note: (n) => notes.push(n) });
    await docker.composeUp(l.stack('plain'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'plain' && n.outcome === 'info' && /\/srv read-only.*vault, which is protected/.test(n.summary)), JSON.stringify(notes));
  });

  it('(a) a protected stack with a writable bind above another protected stack\'s read-only source still starts (the cloud/shelf shape)', async (t) => {
    const l = lab(t);
    const cloudData = '/srv/quietus-c05r3-cloud';
    const books = path.join(cloudData, 'files', 'Books');
    const cloud = makeStack({ name: 'cloud', tags: ['protected'], containers: [makeContainer({ name: 'cloud-app', stackName: 'cloud', mounts: [{ type: 'bind', source: cloudData, destination: '/data' }] })] });
    const shelf = makeStack({
      name: 'shelf',
      tags: ['protected'],
      containers: [
        makeContainer({
          name: 'shelf-app',
          stackName: 'shelf',
          mounts: [
            { type: 'bind', source: books, destination: '/books', readOnly: true },
            { type: 'bind', source: '/srv/quietus-c05r3-shelf-config', destination: '/config' },
          ],
        }),
      ],
    });
    const declared = (s: string): ComposeConfigResult =>
      s === 'shelf'
        ? { ok: true, name: 'shelf', volumes: [], networks: [], binds: [books, '/srv/quietus-c05r3-shelf-config'], readOnly: [books] }
        : { ok: true, name: s, volumes: [], networks: [], binds: [cloudData] };
    const up = new World([cloud, shelf], { config: bindAt('cloud', cloudData, false), declared });
    await up.composeUp(l.stack('cloud'));
    assert.deepEqual(up.commands(), ['config', 'up']);
    const reader = new World([cloud, shelf], { config: bindAt('shelf', books, true), declared });
    await reader.composeUp(l.stack('shelf'));
    assert.deepEqual(reader.commands(), ['config', 'up']);
  });
});

describe('C05 round 4: a writable parent of protected data is refused even when the data sits in the stacks root', () => {
  /** vault's only data is <stacks>/vault/data, inside its own folder under the stacks root. */
  const inner = (t: TestContext) => {
    const l = lab(t);
    const data = path.join(l.stacksDir, 'vault', 'data');
    const vault = makeStack({
      name: 'vault',
      tags: ['protected'],
      containers: [makeContainer({ name: 'vault-web', stackName: 'vault', mounts: [{ type: 'bind', source: data, destination: '/data' }] })],
    });
    const declared = (s: string): ComposeConfigResult => ({ ok: true, name: s, volumes: [], networks: [], binds: s === 'vault' ? [data] : [] });
    return { ...l, vault, declared };
  };

  for (const [what, source] of [
    ['/', () => '/'],
    ['the stacks root\'s parent', (l: ReturnType<typeof inner>) => l.raid],
  ] as const) {
    it(`a writable bind of ${what} is refused naming vault; nothing starts`, async (t) => {
      const l = inner(t);
      const docker = new World([l.vault], { config: bindAt('plain', source(l), false), declared: l.declared });
      await assert.rejects(docker.composeUp(l.stack('plain')), /holds data of vault, and vault is protected/);
      assert.deepEqual(docker.commands(), ['config']);
    });

    it(`the same bind of ${what} read-only starts, with the note`, async (t) => {
      const l = inner(t);
      const notes: Note[] = [];
      const docker = new World([l.vault], { config: bindAt('plain', source(l), true), declared: l.declared }, { note: (n) => notes.push(n) });
      await docker.composeUp(l.stack('plain'));
      assert.deepEqual(docker.commands(), ['config', 'up']);
      assert.ok(notes.some((n) => n.stackName === 'plain' && n.outcome === 'info' && /read-only; it holds data of vault, which is protected/.test(n.summary)), JSON.stringify(notes));
    });
  }

  it('a writable bind of exactly the stacks root is refused unless the manager is protected (C05 round 5 P1-1: no exception)', async (t) => {
    const l = inner(t);
    const docker = new World([l.vault], { config: bindAt('manager', l.stacksDir, false), declared: l.declared });
    await assert.rejects(docker.composeUp(l.stack('manager')), /holds data of vault, and vault is protected/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('a sibling stack\'s writable bind of its own folder starts', async (t) => {
    const l = inner(t);
    const docker = new World([l.vault], { config: bindAt('plain', path.join(l.stacksDir, 'plain'), false), declared: l.declared });
    await docker.composeUp(l.stack('plain'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
  });

  it('a protected stack with a writable bind of / still starts (its own start keeps its normal confirm)', async (t) => {
    const l = inner(t);
    const cloud = makeStack({ name: 'cloud', tags: ['protected'] });
    const docker = new World([l.vault, cloud], { config: bindAt('cloud', '/', false), declared: l.declared });
    await docker.composeUp(l.stack('cloud'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
  });

  it('volumes_from a container in no compose project: its writable mount of the stacks root\'s parent is refused, read-only notes', async (t) => {
    const l = inner(t);
    const loose: Inspected = { Id: 'id-loose', Name: '/loose', Config: { Labels: {} }, Mounts: [{ Type: 'bind', Source: l.raid, Destination: '/disk', RW: true }] };
    const thief = new World([l.vault], { config: { name: 'thief', services: { s: { image: 'busybox', volumes_from: ['container:loose'] } } }, declared: l.declared, containers: { loose } });
    await assert.rejects(thief.composeUp(l.stack('thief')), /holds data of vault, and vault is protected/);
    assert.deepEqual(thief.commands(), ['config']);
    const notes: Note[] = [];
    const reader = new World(
      [l.vault],
      { config: { name: 'reader', services: { s: { image: 'busybox', volumes_from: ['container:loose:ro'] } } }, declared: l.declared, containers: { loose } },
      { note: (n) => notes.push(n) },
    );
    await reader.composeUp(l.stack('reader'));
    assert.deepEqual(reader.commands(), ['config', 'up']);
    assert.ok(notes.some((n) => n.stackName === 'reader' && n.outcome === 'info' && /read-only; it holds data of vault/.test(n.summary)), JSON.stringify(notes));
  });
});

describe('C05 round 3 P2-3: device volumes, privileged and devices', () => {
  it('a local volume on a block device (type ext4) counts as a writable bind of /: refused while vault has data', async (t) => {
    const l = lab(t);
    const config = {
      name: 'disk',
      services: { s: { image: 'busybox', volumes: [{ type: 'volume', source: 'raw', target: '/raw' }] } },
      volumes: { raw: { name: 'disk_raw', driver: 'local', driver_opts: { type: 'ext4', device: '/dev/md0' } } },
    };
    const docker = new World([l.vault], { config, declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('disk')), /vault, which is protected|holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  for (const [what, extra] of [
    ['privileged: true', { privileged: true }],
    ['devices:', { devices: [{ source: '/dev/fuse', target: '/dev/fuse', permissions: 'rwm' }] }],
  ] as const) {
    it(`${what} on a non-protected stack starts, with a work-log note, while a protected stack exists`, async (t) => {
      const l = lab(t);
      const notes: Note[] = [];
      const config = { name: 'tool', services: { s: { image: 'busybox', ...extra } } };
      const docker = new World([l.vault], { config, declared: () => l.ok() }, { note: (n) => notes.push(n) });
      await docker.composeUp(l.stack('tool'));
      assert.deepEqual(docker.commands(), ['config', 'up']);
      assert.ok(notes.some((n) => n.stackName === 'tool' && /privileged|devices/.test(n.summary) && /protected/.test(n.summary)), JSON.stringify(notes));
    });
  }
});

describe('C05 round 3 P2-5: protected config errors are noted once, and read at boot', () => {
  const broken = (): ComposeConfigResult => ({ ok: false, error: 'yaml: line 2: did not find expected key' });

  it('two refused starts file the never-read error for vault once', async (t) => {
    const l = lab(t);
    const notes: Note[] = [];
    const docker = new World([l.vault], { config: bindAt('plain', '/srv/unrelated', false), declared: broken }, { note: (n) => notes.push(n) });
    await assert.rejects(docker.composeUp(l.stack('plain')), /never read vault's compose config/);
    await assert.rejects(docker.composeUp(l.stack('plain')), /never read vault's compose config/);
    assert.equal(notes.filter((n) => n.stackName === 'vault' && n.outcome === 'error').length, 1, JSON.stringify(notes));
  });

  it('the boot check reads every protected stack once: a broken file shows at startup, a good one is stored', async (t) => {
    const l = lab(t);
    const db = new QuietusDB(path.join(l.raid, 'q.db'));
    const notes: Note[] = [];
    const bad = new World([l.vault], { config: {}, declared: broken }, { declared: db, note: (n) => notes.push(n) });
    await bad.checkProtectedConfigs(l.stacksDir);
    await bad.checkProtectedConfigs(l.stacksDir);
    assert.equal(notes.filter((n) => n.stackName === 'vault' && n.outcome === 'error').length, 1, JSON.stringify(notes));
    assert.deepEqual(bad.commands(), [], 'nothing was started');
    const good = new World([l.vault], { config: {}, declared: () => l.ok() }, { declared: db });
    await good.checkProtectedConfigs(l.stacksDir);
    assert.deepEqual(db.getLastGoodDeclared('vault')?.binds, [l.outside]);
  });
});

describe('C05 round 3 P2-2: one host path resolver (resolveHostPath)', () => {
  const resolver = () => resolveHostPath;
  const root = (t: TestContext) => fs.realpathSync(tmpDir(t, 'quietus-c05r3-resolve-'));

  it('a link whose target does not exist: the rest is appended, exact', (t) => {
    const r = root(t);
    fs.symlinkSync(path.join(r, 'nothere'), path.join(r, 'link'));
    assert.deepEqual(resolver()(path.join(r, 'link', 'sub'), null), { path: path.join(r, 'nothere', 'sub'), exact: true });
  });

  it('a link in a parent folder, relative, is resolved against its own folder', (t) => {
    const r = root(t);
    fs.mkdirSync(path.join(r, 'real', 'a'), { recursive: true });
    fs.mkdirSync(path.join(r, 'links'));
    fs.symlinkSync('../real', path.join(r, 'links', 'l'));
    assert.deepEqual(resolver()(path.join(r, 'links', 'l', 'a', 'b'), null), { path: path.join(r, 'real', 'a', 'b'), exact: true });
  });

  it('a loop is unresolvable', (t) => {
    const r = root(t);
    fs.symlinkSync(path.join(r, 'b'), path.join(r, 'a'));
    fs.symlinkSync(path.join(r, 'a'), path.join(r, 'b'));
    const out = resolver()(path.join(r, 'a', 'x'), null);
    assert.ok('unresolvable' in out, JSON.stringify(out));
  });

  it('a path Quietus does not see at the same host path is never resolved against its own image', (t) => {
    const r = root(t);
    const seen = path.join(r, 'stacks');
    fs.mkdirSync(seen);
    // A link at the same path inside the container, outside Quietus's same-path mount: its target is the image's, not the host's.
    fs.symlinkSync(path.join(r, 'image-only'), path.join(r, 'data'));
    const self: SelfView = { id: 'self', mounts: [{ source: seen, destination: seen }] };
    assert.deepEqual(resolver()(path.join(r, 'data', 'x'), self), { path: path.join(r, 'data', 'x'), exact: false });
    assert.deepEqual(resolver()('/srv/quietus-c05r3/x', self), { path: '/srv/quietus-c05r3/x', exact: false });
    fs.symlinkSync(path.join(seen, 'target'), path.join(seen, 'l'));
    // Round 6 P2: the link inside the mount is followed, but the folders above the mount were walked as text (one may
    // be a host link Quietus cannot see), so the answer is inexact and goes to the host check.
    assert.deepEqual(resolver()(path.join(seen, 'l', 'y'), self), { path: path.join(seen, 'target', 'y'), exact: false });
  });
});
