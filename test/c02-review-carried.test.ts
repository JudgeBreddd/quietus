import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { api, setConfirmNameAsker } from '../src/client/lib/api.js';
import { BackupManager, retentionKeep } from '../src/server/backups.js';
import { type ComposeTarget, stackComposeTarget } from '../src/server/compose-args.js';
import { memoryDeclaredStore } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { type ComposeConfigResult, DockerClient, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import type { GuardNote } from '../src/server/guard.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * C05: the findings carried from the c02 review (P2-1, P2-2, P2-3, P3-1, P3-4, and the multi-name confirm in apiFetch).
 * The real DockerClient's start check runs; only the Engine and the compose CLI are answered. `declared` answers
 * composeConfigValidate for the protected stacks: a config, or a failure.
 */
class World extends DockerClient {
  calls: string[][] = [];
  inFlight = 0;
  maxInFlight = 0;
  constructor(
    stacks: StackRecord[],
    private readonly w: { config: object; declared: (stack: string) => ComposeConfigResult },
    guard: ConstructorParameters<typeof DockerClient>[2] = {},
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
  override async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 5));
    this.inFlight--;
    return this.w.declared(target.stackName);
  }
  /** The compose subcommands run, e.g. ['config', 'up']. */
  commands(): string[] {
    return this.calls.map((c) => c[c.indexOf('-f') + 2] ?? '');
  }
}

/** <tmp>/stacks with a protected `vault` that is DOWN (no containers): only its config says what it binds. */
function lab(t: TestContext) {
  const raid = tmpDir(t, 'quietus-c05c-');
  const stacksDir = path.join(raid, 'stacks');
  const vaultDir = path.join(stacksDir, 'vault');
  // Outside the stacks root and not under /tmp (a shared host path); it need not exist.
  const outside = '/srv/quietus-c05-vault-media';
  fs.mkdirSync(path.join(vaultDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'compose.yaml'), `services:\n  web:\n    image: busybox\n    volumes:\n      - ./data:/data\n      - ${outside}:/media\n`);
  const vault = makeStack({ name: 'vault', tags: ['protected'], containers: [] });
  const stack = (name: string) => {
    fs.mkdirSync(path.join(stacksDir, name), { recursive: true });
    const file = path.join(stacksDir, name, 'compose.yaml');
    fs.writeFileSync(file, 'services:\n  s:\n    image: busybox\n');
    return stackComposeTarget(stacksDir, { name, containers: [] }, file);
  };
  const ok = (binds: string[] = [path.join(vaultDir, 'data'), outside]): ComposeConfigResult => ({ ok: true, name: 'vault', volumes: [], networks: [], binds });
  return { raid, stacksDir, vaultDir, outside, vault, stack, ok };
}

const binding = (name: string, source: string) => ({ name, services: { s: { image: 'busybox', volumes: [{ type: 'bind', source, target: '/host' }] } } });

describe('c02 review P2-1, P2-2: protected bind sources', () => {
  it('P2-1: a down protected stack\'s bind outside its folder (from its config) is still its data', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('thief', path.join(l.outside, 'photos')), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /would mount \/srv\/quietus-c05-vault-media\/photos, which holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('P2-2: a symlink to protected data is refused; the path is compared after the link resolves', async (t) => {
    const l = lab(t);
    const link = path.join(l.raid, 'innocent');
    fs.symlinkSync(path.join(l.vaultDir, 'data'), link);
    const docker = new World([l.vault], { config: binding('thief', link), declared: () => l.ok() });
    await assert.rejects(docker.composeUp(l.stack('thief')), /holds data of vault/);
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('a protected stack that binds the stacks root does not make every stack its data', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('plain', path.join(l.stacksDir, 'plain', 'data')), declared: () => l.ok([l.stacksDir, '/']) });
    await docker.composeUp(l.stack('plain'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
  });
});

describe('c02 review P3-1: the protected config check fails closed and reads in parallel', () => {
  it('a protected config that was never read refuses, names only the protected stack, and logs the reason for the admin', async (t) => {
    const l = lab(t);
    const notes: GuardNote[] = [];
    const docker = new World([l.vault], { config: binding('plain', '/srv/unrelated'), declared: () => ({ ok: false, error: 'yaml: line 3: bad indent\nmore' }) }, { note: (n) => notes.push(n) });
    const err = await docker.composeUp(l.stack('plain')).then(() => null, (e: Error) => e);
    assert.match(String(err?.message), /plain cannot be checked against vault: Quietus has never read vault's compose config.*All other starts with a bind or volume are blocked until/);
    assert.ok(!String(err?.message).includes('bad indent'), 'the compose error is not in the refusal');
    assert.ok(notes.some((n) => n.stackName === 'vault' && n.outcome === 'error' && String(n.details).includes('bad indent')), JSON.stringify(notes));
    assert.deepEqual(docker.commands(), ['config']);
  });

  it('a failed read uses the last good set with a warning, whatever the file\'s mtime', async (t) => {
    const l = lab(t);
    let fail = false;
    const declared = () => (fail ? { ok: false, error: 'compose config timed out' } : l.ok());
    const store = memoryDeclaredStore();
    const notes: GuardNote[] = [];
    const thief = new World([l.vault], { config: binding('thief', l.outside), declared }, { declared: store });
    await assert.rejects(thief.composeUp(l.stack('thief')), /holds data of vault/);
    fail = true;
    fs.utimesSync(path.join(l.vaultDir, 'compose.yaml'), new Date(), new Date(Date.now() + 60_000));
    await assert.rejects(thief.composeUp(l.stack('thief')), /holds data of vault/, 'the last good set still names the outside bind');
    const plain = new World([l.vault], { config: binding('plain', '/srv/unrelated'), declared }, { declared: store, note: (n) => notes.push(n) });
    await plain.composeUp(l.stack('plain'));
    assert.deepEqual(plain.commands(), ['config', 'up'], 'the last good set lets an unrelated stack start');
    assert.ok(notes.some((n) => n.stackName === 'vault' && /cannot be read; other stacks are checked against the last good one/.test(n.summary)), JSON.stringify(notes));
  });

  it('every protected stack\'s config is read at once, not one after another', async (t) => {
    const l = lab(t);
    const others = ['a', 'b', 'c'].map((n) => makeStack({ name: n, tags: ['protected'], containers: [] }));
    // A volume of its own too, so the check reads the protected configs on any version (it once read them only then).
    const config = { ...binding('plain', '/srv/unrelated'), volumes: { data: {} } };
    const docker = new World([l.vault, ...others], { config, declared: (s) => ({ ok: true, name: s, volumes: [], networks: [], binds: [] }) });
    await docker.composeUp(l.stack('plain'));
    assert.equal(docker.maxInFlight, 4);
  });
});

describe('c02 review P2-3: restore points kept', () => {
  it('the prune (plain files and, since R05, Restic snapshots by ID) keeps the stack\'s own count, not the default', async (t) => {
    // R05 moved Restic's forget into pruneRetention behind its hold check, so one count, retentionKeep, rules both.
    assert.equal(retentionKeep({ retentionCount: 2 }, { defaultRetentionCount: 7 }), 2);
    assert.equal(retentionKeep({ retentionCount: 0 }, { defaultRetentionCount: 7 }), 7);
    const dir = tmpDir(t, 'quietus-c05r-');
    const data = path.join(dir, 'vol');
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ some: 'state', more: 'bytes so the archive is not empty' }));
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 'myvol', image: 'alpine:3.20', currentTag: '3.20', mounts: [{ type: 'bind', source: data, destination: '/data' }] })]);
    db.updateStack('myvol', { retentionCount: 2 });
    db.updateSettings({ defaultRetentionCount: 7 });
    const mgr = new BackupManager(db, new FakeDocker(), path.join(dir, 'backups'));
    const stack = () => {
      const s = db.getStack('myvol');
      assert.ok(s);
      return s;
    };
    for (const n of [1, 2, 3, 4]) assert.ok(await mgr.createBackup(stack(), `3.2${n}`));
    await mgr.pruneRetention(stack());
    assert.equal(db.listBackups('myvol').length, 2);
  });

  it('lowering the default count needs the name of every protected stack that uses it (backup-policy); raising does not', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { retentionCount: 0 }, { 'X-Confirm-Name': 'vault' })).status, 200);
    r.db.updateStack('plain', { retentionCount: 0 });
    r.db.updateStack('plain', { tags: ['protected'] });
    r.db.updateSettings({ defaultRetentionCount: 5 });
    const lower = (names?: string) => r.ui('PATCH', '/api/settings', { defaultRetentionCount: 2 }, names ? { 'X-Confirm-Name': names } : {});
    for (const names of [undefined, 'vault', 'plain']) {
      const res = await lower(names);
      assert.equal(res.status, 409, String(names));
      const body = (await res.json()) as { code?: string; action?: string };
      assert.deepEqual([body.code, body.action], ['confirm-name', 'backup-policy'], String(names));
    }
    const imported = await r.ui('POST', '/api/config/import', { settings: { defaultRetentionCount: 1 } });
    assert.equal(imported.status, 409, 'an imported config is the same change');
    assert.equal(r.db.getSettings().defaultRetentionCount, 5);
    assert.equal((await lower('vault,plain')).status, 200);
    assert.equal(r.db.getSettings().defaultRetentionCount, 2);
    assert.equal((await r.ui('PATCH', '/api/settings', { defaultRetentionCount: 9 })).status, 200, 'raising keeps more');
  });
});

describe('c02 review P3-4: the queue item keeps who asked', () => {
  it('a job queued by the admin, refused by the worker once the stack is protected, logs (admin)', async (t) => {
    const r = await protectedRig(t);
    const item = r.db.enqueue({ stackName: 'plain', kind: 'manual-task', summary: 'look at it', actor: 'admin' });
    assert.ok(item, 'plain is not held, so the item is queued');
    r.db.updateStack('plain', { tags: ['protected'] });
    await r.worker.tick();
    assert.equal(r.db.listQueue().find((q) => q.id === item.id)?.status, 'cancelled');
    const lines = r.db.listWorkLogs(50).filter((l) => l.stackName === 'plain' && /^Refused /.test(l.summary)).map((l) => l.summary);
    assert.ok(lines.some((s) => /agent-job on protected stack plain \(admin\)/.test(s)), lines.join('\n'));
  });
});

describe('apiFetch: an image several protected stacks use', () => {
  it('asks once per stack and sends every typed name, comma-separated', async (t) => {
    const sent: (string | null)[] = [];
    const answers = [
      { status: 409, body: { code: 'confirm-name', stack: 'a', action: 'image-remove' } },
      { status: 409, body: { code: 'confirm-name', stack: 'b', action: 'image-remove' } },
      { status: 200, body: { ok: true, output: 'Deleted' } },
    ];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('X-Confirm-Name'));
      const a = answers.shift();
      assert.ok(a, 'no more than three requests');
      return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } });
    };
    const asked: string[] = [];
    const off = setConfirmNameAsker(async (req) => {
      asked.push(`${req.stack}:${req.action}`);
      return req.stack;
    });
    t.after(() => {
      globalThis.fetch = realFetch;
      off();
    });
    assert.deepEqual(await api.removeHostImage('busybox:1.36'), { ok: true, output: 'Deleted' });
    assert.deepEqual(asked, ['a:image-remove', 'b:image-remove']);
    assert.deepEqual(sent, [null, 'a', 'a,b']);
  });
});
