import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { type ComposeTarget, stackComposeTarget } from '../src/server/compose-args.js';
import { QuietusDB } from '../src/server/db.js';
import { type ComposeConfigResult, DockerClient, type DockerApi, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * C05 round 2 (review of 8dbef20): P1-1 read-only mounts of protected data, P2-1 dangling symlinks, P2-2 driver_opts
 * bind volumes, P2-4 the alert masks a DSN the stack prints, P2-5 the last good protected set survives a restart.
 * The real DockerClient's start check runs; only the Engine and the compose CLI are answered.
 */
type Note = { stackName: string; outcome: string; summary: string; details: string | null };
type Hooks = { declared?: QuietusDB; note?: (n: Note) => void };

class World extends DockerClient {
  calls: string[][] = [];
  constructor(
    stacks: StackRecord[],
    private readonly w: { config: object; declared: (stack: string) => ComposeConfigResult; volumes?: DockerResourceOwner[] },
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
    return this.w.volumes ?? [];
  }
  override async listContainers(): Promise<ContainerRecord[]> {
    return [];
  }
  override async listNetworks(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    return this.w.declared(target.stackName);
  }
  /** The compose subcommands run, e.g. ['config', 'up']. */
  commands(): string[] {
    return this.calls.map((c) => c[c.indexOf('-f') + 2] ?? '');
  }
}

/** <tmp>/stacks with a protected `vault` whose data is an outside folder (/srv/..., need not exist) and a volume. */
function lab(t: TestContext) {
  const raid = tmpDir(t, 'quietus-c05r2-');
  const stacksDir = path.join(raid, 'stacks');
  const vaultDir = path.join(stacksDir, 'vault');
  const outside = '/srv/quietus-c05r2-vault-data';
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'compose.yaml'), `services:\n  web:\n    image: busybox\n    volumes:\n      - ${outside}:/data\n      - files:/files\nvolumes:\n  files: {}\n`);
  const down = makeStack({ name: 'vault', tags: ['protected'], containers: [] });
  const up = makeStack({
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
  const ok = (): ComposeConfigResult => ({ ok: true, name: 'vault', volumes: ['vault_files'], networks: [], binds: [outside] });
  return { raid, stacksDir, vaultDir, outside, down, up, stack, ok };
}

const reader = (name: string, source: string, readOnly: boolean) => ({
  name,
  services: { s: { image: 'busybox', volumes: [{ type: 'bind', source, target: '/in', ...(readOnly ? { read_only: true } : {}) }] } },
});

describe('C05 round 2 P1-1: a read-only mount of protected data is allowed, with a note', () => {
  for (const state of ['down', 'up'] as const) {
    it(`a read-only bind inside the data of a ${state} protected stack starts and files a note naming the reader`, async (t) => {
      const l = lab(t);
      const notes: Note[] = [];
      const docker = new World([l[state]], { config: reader('abs', path.join(l.outside, 'books'), true), declared: () => l.ok() }, { note: (n) => notes.push(n) });
      await docker.composeUp(l.stack('abs'));
      assert.deepEqual(docker.commands(), ['config', 'up']);
      assert.ok(notes.some((n) => n.stackName === 'abs' && n.outcome === 'info' && /read-only.*vault, which is protected/.test(n.summary)), JSON.stringify(notes));
    });
  }

  it('the same bind writable is refused', async (t) => {
    const l = lab(t);
    const docker = new World([l.up], { config: reader('abs', path.join(l.outside, 'books'), false), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('abs')), /holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('the protected stack\'s compose folder stays refused even read-only (it holds its .env)', async (t) => {
    const l = lab(t);
    const docker = new World([l.down], { config: reader('abs', l.vaultDir, true), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('abs')), /holds data of vault/);
  });

  it('a protected stack\'s volume mounted read-only by another stack starts; writable it is refused', async (t) => {
    const l = lab(t);
    const config = (ro: boolean) => ({
      name: 'abs',
      services: { s: { image: 'busybox', volumes: [{ type: 'volume', source: 'files', target: '/f', ...(ro ? { read_only: true } : {}) }] } },
      volumes: { files: { name: 'vault_files', external: true } },
    });
    const volumes = [{ name: 'vault_files', project: 'vault' }];
    // The protected guard lets it through; the general foreign-volume confirm (any other project's volume) still applies.
    const ro = new World([l.down], { config: config(true), declared: () => l.ok(), volumes });
    await ro.composeUp({ ...l.stack('abs'), confirmVolumes: ['vault_files'] });
    assert.deepEqual(ro.commands(), ['config', 'up']);
    const rw = new World([l.down], { config: config(false), declared: () => l.ok(), volumes });
    await assert.rejects(rw.composeUp({ ...l.stack('abs'), confirmVolumes: ['vault_files'] }), /volume vault_files, which belongs to vault/);
  });
});

describe('C05 round 2 P2-1: a symlink whose target Quietus cannot see is still followed', () => {
  it('a link to a missing path inside protected data is refused', async (t) => {
    const l = lab(t);
    const link = path.join(l.raid, 'innocent');
    fs.symlinkSync(path.join(l.outside, 'photos'), link);
    const docker = new World([l.down], { config: reader('thief', link, false), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /would mount \/srv\/quietus-c05r2-vault-data\/photos, which holds data of vault/);
  });

  it('a linked parent folder is resolved too, not just the leaf', async (t) => {
    const l = lab(t);
    const link = path.join(l.raid, 'mnt');
    fs.symlinkSync(l.outside, link);
    const docker = new World([l.down], { config: reader('thief', path.join(link, 'photos', '2024'), false), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /would mount \/srv\/quietus-c05r2-vault-data\/photos\/2024, which holds data of vault/);
  });
});

describe('C05 round 2 P2-2: a driver_opts bind volume is a bind', () => {
  it('a local volume with type none, o bind and a device inside protected data is refused', async (t) => {
    const l = lab(t);
    const config = {
      name: 'thief',
      services: { s: { image: 'busybox', volumes: [{ type: 'volume', source: 'dev', target: '/d' }] } },
      volumes: { dev: { name: 'thief_dev', driver: 'local', driver_opts: { type: 'none', o: 'bind', device: path.join(l.outside, 'photos') } } },
    };
    const docker = new World([l.down], { config, declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /would mount \/srv\/quietus-c05r2-vault-data\/photos, which holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });
});

describe('C05 round 2 P2-5: the last good protected set survives a restart', () => {
  it('a new process on the same database still starts an unrelated stack and still refuses a bind into the last known data', async (t) => {
    const l = lab(t);
    const dbFile = path.join(l.raid, 'quietus.db');
    const first = new World([l.down], { config: reader('plain', '/srv/unrelated', false), declared: () => l.ok() }, { declared: new QuietusDB(dbFile) });
    await first.composeUp(l.stack('plain'));
    // Restart: a new database handle and a new client; vault's compose file was edited and is broken from now on.
    fs.utimesSync(path.join(l.vaultDir, 'compose.yaml'), new Date(), new Date(Date.now() + 60_000));
    const db = new QuietusDB(dbFile);
    const broken = () => ({ ok: false as const, error: 'yaml: line 2: did not find expected key' });
    const notes: Note[] = [];
    const plain = new World([l.down], { config: reader('plain', '/srv/unrelated', false), declared: broken }, { declared: db, note: (n) => notes.push(n) });
    await plain.composeUp(l.stack('plain'));
    assert.deepEqual(plain.commands(), ['config', 'up'], 'an unrelated stack starts on the persisted set');
    assert.ok(notes.some((n) => n.stackName === 'vault' && n.outcome === 'error'), 'a warning names the unreadable protected stack');
    const thief = new World([l.down], { config: reader('thief', path.join(l.outside, 'x'), false), declared: broken }, { declared: db });
    await assert.rejects(thief.composeUp(l.stack('thief')), /holds data of vault/);
  });
});

describe('C05 round 2 P2-4: the escalation alert masks what the stack prints', () => {
  it('a DSN in the stack\'s recent logs reaches neither the alert nor the work log', async (t) => {
    const dir = tmpDir(t, 'quietus-c05r2-alert-');
    const secret = 'Hunter2-db-pass-9c1e';
    const dsn = `postgres://app:${secret}@db:5432/app`;
    const db = new QuietusDB(path.join(dir, 'q.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'blog-web', stackName: 'blog', serviceName: 'web' })]);
    db.updateSettings({ providerChain: [], genericWebhookUrl: 'https://hook.invalid/x' });
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response(null, { status: 204 });
    });
    type Inspected = Awaited<ReturnType<DockerApi['inspectContainer']>>;
    const docker = new FakeDocker({
      inspectContainer: async (): Promise<Inspected> => ({ Id: 'id-blog-web', Name: '/blog-web', Config: { Labels: {}, Env: [`DB_PASSWORD=${secret}`] } }),
      getContainerLogs: async () => `connecting to ${dsn}\nFATAL: password authentication failed`,
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
    const worker = new WorkQueueWorker(db, docker, updater, new EventHub(), 'http://x', 'http://x');
    db.enqueue({ stackName: 'blog', kind: 'manual-task', summary: 'fix blog', payload: {} });
    await worker.tick();
    assert.ok(sent.length > 0, 'the alert was sent');
    assert.ok(sent.join('\n').includes('password authentication failed'), 'the logs did reach the alert');
    for (const [where, text] of [['alert', sent.join('\n')], ['work log', JSON.stringify(db.listWorkLogs(50))]] as const) {
      assert.ok(!text.includes(secret), `the stack's password reached the ${where}`);
    }
  });
});
