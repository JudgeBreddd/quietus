import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { type ComposeTarget, stackComposeTarget } from '../src/server/compose-args.js';
import { type ComposeConfigResult, DockerClient, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { protectedRig, VAULT_IMAGE_ID } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * C02 round 3. The real DockerClient (refuseForeignVolumes runs inside composeUp and composeCleanOrphans); only the
 * Engine and the compose CLI are answered here. `config` is what `docker compose config --format json` prints for
 * the stack being started; `declared` is each other stack's resolved config (composeConfigValidate).
 */
class World extends DockerClient {
  calls: string[][] = [];
  constructor(
    stacks: StackRecord[],
    private readonly w: { config: object; volumes?: DockerResourceOwner[]; declared?: Record<string, string[]> },
  ) {
    super('/nonexistent.sock', () => stacks);
    this.setStackLocks(UNLOCKED_FOR_TESTS);
    // The bind sources here are made up. As in a container, a missing one is not judged (R03b: redeploy-guard.test.ts).
    Reflect.set(this, 'inContainer', true);
  }
  /** Quietus on the host: the test's temp paths are the host's (C05 round 5: in the test sandbox, a container, the real probe would ask the host check). */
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
    return { ok: true, name: target.stackName, volumes: this.w.declared?.[target.stackName] ?? [], networks: [] };
  }
  /** The compose subcommands run, e.g. ['config', 'up']. */
  commands(): string[] {
    return this.calls.map((c) => c[c.indexOf('-f') + 2] ?? '');
  }
}

/** <raid>/stacks with a protected `vault` (data folder, a bind outside the stacks root, a hand-made volume). */
function lab(t: TestContext) {
  const raid = tmpDir(t, 'quietus-r3-');
  const stacksDir = path.join(raid, 'stacks');
  const vaultDir = path.join(stacksDir, 'vault');
  // Not under /tmp (a shared host path the guard skips); outside the stacks root, so it need not exist.
  const outside = '/srv/quietus-r3-vault-media';
  fs.mkdirSync(path.join(vaultDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'compose.yaml'), 'services:\n  web:\n    image: busybox\n    volumes:\n      - ./data:/data\n');
  const vault = makeStack({
    name: 'vault',
    tags: ['protected'],
    containers: [
      makeContainer({
        name: 'vault-web',
        stackName: 'vault',
        labels: { 'com.docker.compose.project': 'vault', 'com.docker.compose.project.config_files': path.join(vaultDir, 'compose.yaml') },
        mounts: [
          { type: 'bind', source: path.join(vaultDir, 'data'), destination: '/data' },
          { type: 'bind', source: outside, destination: '/media' },
          { type: 'volume', source: '/var/lib/docker/volumes/vaultdb/_data', destination: '/db' },
        ],
      }),
    ],
  });
  /** A plain stack `name` on disk, and its compose target. */
  const stack = (name: string, yaml = 'services:\n  s:\n    image: busybox\n') => {
    fs.mkdirSync(path.join(stacksDir, name), { recursive: true });
    const file = path.join(stacksDir, name, 'compose.yaml');
    fs.writeFileSync(file, yaml);
    return stackComposeTarget(stacksDir, { name, containers: [] }, file);
  };
  return { raid, stacksDir, vaultDir, outside, vault, stack };
}

/** A resolved config whose one service binds `source` (read-only when `ro`). */
const binding = (name: string, source: string, ro = false) => ({
  name,
  services: { s: { image: 'busybox', volumes: [{ type: 'bind', source, target: '/host', ...(ro ? { read_only: true } : {}) }] } },
});

describe('C02 round 3 P1: a bind of a PARENT of protected data is allowed; the data itself is refused (real DockerClient)', () => {
  it('the stacks root bound writable by an unprotected manager is refused (C05 round 5 P1-1); read-only comes up', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('mgr', l.stacksDir) });
    await assert.rejects(docker.composeUp(l.stack('mgr')), /holds data of vault, and vault is protected/);
    const ro = new World([l.vault], { config: binding('mgr', l.stacksDir, true) });
    await ro.composeUp(l.stack('mgr'));
    assert.deepEqual(docker.commands(), ['config']);
    assert.deepEqual(ro.commands(), ['config', 'up']);
  });

  it('/:/rootfs:ro (cadvisor, node-exporter) comes up, and clean orphans runs', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('cadvisor', '/', true) });
    const target = l.stack('cadvisor');
    await docker.composeUp(target);
    await docker.composeCleanOrphans(target);
    assert.deepEqual(docker.commands(), ['config', 'up', 'config', 'up']);
  });

  it('a backup stack binding the RAID root (the parent of the stacks root) comes up', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('backup', l.raid, true) });
    await docker.composeUp(l.stack('backup'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
  });

  it('a plain stack binding vault/data is refused on Up and on clean orphans; nothing but config ran', async (t) => {
    const l = lab(t);
    const docker = new World([l.vault], { config: binding('thief', path.join(l.vaultDir, 'data')) });
    const target = l.stack('thief');
    const refused = (err: Error) => /holds data of vault, and vault is protected/.test(err.message);
    await assert.rejects(docker.composeUp(target), refused);
    await assert.rejects(docker.composeCleanOrphans(target), refused);
    assert.deepEqual(docker.commands(), ['config', 'config']);
  });

  it('a bind equal to the protected folder, or inside a protected container bind outside the stacks root, is refused', async (t) => {
    const l = lab(t);
    // C05 round 2 (P1-1 ruling): a read-only bind of the data is allowed; the protected folder (its .env) never is.
    for (const [source, ro] of [[l.vaultDir, true], [l.vaultDir, false], [l.outside, false], [path.join(l.outside, 'photos'), false]] as const) {
      const docker = new World([l.vault], { config: binding('thief', source, ro) });
      await assert.rejects(docker.composeUp(l.stack('thief')), /holds data of vault/, source);
      assert.deepEqual(docker.commands(), ['config'], source);
    }
    for (const source of [l.outside, path.join(l.outside, 'photos')]) {
      const docker = new World([l.vault], { config: binding('reader', source, true) });
      await docker.composeUp(l.stack('reader'));
      assert.deepEqual(docker.commands(), ['config', 'up'], source);
    }
  });

  it('include: or extends: of the protected stack file resolves to its data folder and is refused', async (t) => {
    const l = lab(t);
    // What compose 2.40.3 prints for both (checked by hand on the host): the included or extended service's
    // ./data bind resolved against vault's folder.
    const resolved = { name: 'inc', services: { web: { image: 'busybox', volumes: [{ type: 'bind', source: path.join(l.vaultDir, 'data'), target: '/data' }] } } };
    for (const yaml of ['include:\n  - ../vault/compose.yaml\n', 'services:\n  x:\n    extends:\n      file: ../vault/compose.yaml\n      service: web\n']) {
      const docker = new World([l.vault], { config: resolved });
      await assert.rejects(docker.composeUp(l.stack('inc', yaml)), /vault/, yaml);
      assert.ok(!docker.commands().includes('up'), yaml);
    }
  });
});

describe('C02 round 3 P3: a protected stack volume is one its project, containers or resolved config own, never a name prefix', () => {
  it('an unrelated stack named vault_tools with its own volume vault_tools_data comes up', async (t) => {
    const l = lab(t);
    const config = { name: 'vault_tools', services: {}, volumes: { data: {} } };
    const docker = new World([l.vault], { config, volumes: [{ name: 'vault_tools_data', project: 'vault_tools' }] });
    await docker.composeUp(l.stack('vault_tools'));
    assert.deepEqual(docker.commands(), ['config', 'up']);
  });

  it('a hand-made volume vault mounts (no project label) and an external one only its config declares are refused', async (t) => {
    const l = lab(t);
    for (const [vol, declared] of [['vaultdb', []], ['media-ext', ['media-ext']]] as const) {
      const config = { name: 'thief', services: {}, volumes: { x: { name: vol, external: true } } };
      const docker = new World([l.vault], { config, volumes: [{ name: vol, project: '' }], declared: { vault: [...declared] } });
      await assert.rejects(docker.composeUp(l.stack('thief')), (err: Error) => err.message.includes(`the volume ${vol}, which belongs to vault`), vol);
      assert.deepEqual(docker.commands(), ['config'], vol);
    }
  });
});

describe('C02 round 3 P2: retention and backup schedule of a protected stack', () => {
  it('an operator key cannot lower retentionCount or change backupSchedule (403); raising retention is fine', async (t) => {
    const r = await protectedRig(t);
    for (const body of [{ retentionCount: 1 }, { retentionCount: '1' }, { backupSchedule: 'weekly-sun-03' }]) {
      const res = await r.operator('PATCH', '/api/v1/stacks/vault', body);
      assert.equal(res.status, 403, JSON.stringify(body));
      assert.equal(((await res.json()) as { code?: string }).code, 'protected');
    }
    const vault = r.db.getStack('vault');
    assert.equal(vault?.retentionCount, 3);
    assert.equal(vault?.backupSchedule, 'off');
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/vault', { retentionCount: 5 })).status, 200);
    assert.equal(r.db.getStack('vault')?.retentionCount, 5);
  });

  it('the admin types the name to lower retentionCount; the database refuses it without the guard; import keeps it', async (t) => {
    const r = await protectedRig(t);
    const bare = await r.ui('PATCH', '/api/stacks/vault', { retentionCount: 1 });
    assert.equal(bare.status, 409);
    assert.equal(((await bare.json()) as { code?: string }).code, 'confirm-name');
    assert.throws(() => r.db.updateStack('vault', { retentionCount: 1 }), /protected/);
    assert.throws(() => r.db.updateStack('vault', { backupSchedule: 'daily-03' }), /protected/);
    assert.equal((await r.ui('POST', '/api/config/import', { stacks: [{ name: 'vault', retentionCount: 1, backupSchedule: 'daily-03', tags: ['protected'] }] })).status, 200);
    assert.equal(r.db.getStack('vault')?.retentionCount, 3);
    assert.equal(r.db.getStack('vault')?.backupSchedule, 'off');
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { retentionCount: 1 }, { 'X-Confirm-Name': 'vault' })).status, 200);
    assert.equal(r.db.getStack('vault')?.retentionCount, 1);
  });
});

describe('C02 round 3 P3s', () => {
  it('a job refused on a protected stack logs the real caller (admin), not scheduler', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('POST', '/api/queue', { stackName: 'vault', summary: 'look at it' })).status, 403);
    const lines = r.refusals().map((l) => l.summary);
    assert.ok(lines.some((s) => /agent-job on protected stack vault \(admin\)/.test(s)), lines.join('\n'));
    assert.ok(!lines.some((s) => /\(scheduler\)/.test(s)), lines.join('\n'));
  });

  it('?confirmName= in the URL is 400 with a plain reason, and nothing runs', async (t) => {
    const r = await protectedRig(t);
    r.resetCalls();
    for (const url of ['/api/stacks/vault/lifecycle/up?confirmName=vault', '/api/stacks/vault/lifecycle/up?confirmname=vault']) {
      const res = await r.ui('POST', url);
      assert.equal(res.status, 400, url);
      assert.match(((await res.json()) as { error: string }).error, /X-Confirm-Name header/);
    }
    assert.deepEqual(r.sideEffects(), []);
  });

  // R22 round 1: an image is owned only by stacks that use it, and a used image is kept before any name is asked, so
  // the several-names steps ("1 of 2") are reached through the other several-owner guard: lowering the default count.
  it('a change two protected stacks must name asks for each in turn (one per owner, comma-separated in X-Confirm-Name)', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { retentionCount: 0 }, { 'X-Confirm-Name': 'vault' })).status, 200);
    r.db.updateStack('plain', { retentionCount: 0 });
    r.db.updateStack('plain', { tags: ['protected'] });
    r.db.updateSettings({ defaultRetentionCount: 5 });
    r.resetCalls();
    const lower = (names?: string) => r.ui('PATCH', '/api/settings', { defaultRetentionCount: 2 }, names ? { 'X-Confirm-Name': names } : {});
    const steps = new Map<string, number>();
    for (const names of [undefined, 'vault', 'plain']) {
      const res = await lower(names);
      assert.equal(res.status, 409, String(names));
      // C05 round 2 P3-4: the refusal says which of the two names this is, for the dialog's "1 of 2".
      const body = (await res.json()) as { code?: string; stack?: string; step?: number; of?: number };
      assert.equal(body.code, 'confirm-name');
      assert.equal(body.of, 2, String(names));
      if (names) assert.equal(body.stack, names === 'vault' ? 'plain' : 'vault');
      if (body.stack && body.step) steps.set(body.stack, body.step);
    }
    assert.deepEqual([...steps.values()].sort(), [1, 2], 'each owner has its own step');
    assert.equal((await lower('vault,plain')).status, 200);
  });

  it('an image two protected stacks use is kept whatever names are typed (in use, before any name is asked)', async (t) => {
    const r = await protectedRig(t, {
      listImageUsage: async () => new Map([[VAULT_IMAGE_ID, ['vault-web', 'plain-app']]]),
      removeImage: async () => 'Deleted',
    });
    r.db.updateStack('plain', { tags: ['protected'] });
    r.resetCalls();
    for (const names of [undefined, 'vault', 'plain', 'vault,plain']) {
      const res = await r.ui('DELETE', '/api/images/nginx%3A1.25.0', undefined, names ? { 'X-Confirm-Name': names } : {});
      assert.equal(res.status, 409, String(names));
      assert.equal(((await res.json()) as { code?: string }).code, 'image-in-use', String(names));
    }
    assert.deepEqual(r.sideEffects(), []);
  });

  it('a repo@sha256: ref resolves to the image id, so the protected owner\'s image is still kept', async (t) => {
    const digest = `sha256:${'d'.repeat(64)}`;
    const images = [{ id: VAULT_IMAGE_ID, repoTags: ['nginx:1.25.0'], repoDigests: [`nginx@${digest}`], sizeBytes: 1, createdAt: new Date(0).toISOString() }];
    const r = await protectedRig(t, { listImages: async () => images, removeImage: async () => 'Deleted' });
    r.resetCalls();
    for (const ref of [`nginx@${digest}`, `nginx:1.25.0@${digest}`]) {
      const res = await r.ui('DELETE', `/api/images/${encodeURIComponent(ref)}`);
      assert.equal(res.status, 409, ref);
      const body = (await res.json()) as { code?: string; error?: string };
      assert.equal(body.code, 'image-in-use', ref);
      assert.match(String(body.error), /vault/, ref);
    }
    assert.deepEqual(r.sideEffects(), []);
  });
});
