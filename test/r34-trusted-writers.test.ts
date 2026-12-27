import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { parseSettingsPatch } from '../src/server/body-schemas.js';
import { QuietusDB } from '../src/server/db.js';
import { type GuardNote, protectedResourceRefusal, protectedTagRecheck } from '../src/server/guard.js';
import { DockerClient, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { stackComposeTarget } from '../src/server/compose-args.js';
import type { StackRecord, TrustedWriter } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** The real DockerClient; only the Engine and the compose CLI are answered here. */
class World extends DockerClient {
  ran: string[] = [];
  constructor(
    stacks: StackRecord[],
    private readonly config: object,
    notes: GuardNote[],
    trusted: () => readonly TrustedWriter[],
  ) {
    super('/nonexistent.sock', () => stacks, { note: (n) => notes.push(n), trustedWriters: trusted });
    this.setStackLocks(UNLOCKED_FOR_TESTS);
  }
  override async selfView() {
    return null;
  }
  protected override async runDocker(args: string[]) {
    this.ran.push(args[args.indexOf('-f') + 2] ?? '');
    return { stdout: args.includes('config') ? JSON.stringify(this.config) : '', stderr: '' };
  }
  protected override async projectContainers() {
    return [];
  }
  override async listVolumes(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async listContainers() {
    return [];
  }
  override async composeConfigValidate(target: { stackName: string }) {
    return { ok: true as const, name: target.stackName, volumes: [], networks: [] };
  }
}

/** Two protected stacks, `vault` and `photos`, under one stacks folder; `mgr` is the stack being started. */
function lab(t: TestContext) {
  const stacksDir = path.join(tmpDir(t, 'quietus-r34-'), 'stacks');
  const prot = (name: string) => {
    const dir = path.join(stacksDir, name);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    return makeStack({
      name,
      tags: ['protected'],
      containers: [
        makeContainer({
          name: `${name}-web`,
          stackName: name,
          mounts: [
            { type: 'bind', source: path.join(dir, 'data'), destination: '/data' },
            { type: 'volume', source: `/var/lib/docker/volumes/${name}db/_data`, destination: '/db' },
          ],
        }),
      ],
    });
  };
  const stacks = [prot('vault'), prot('photos')];
  fs.mkdirSync(path.join(stacksDir, 'mgr'), { recursive: true });
  const file = path.join(stacksDir, 'mgr', 'compose.yaml');
  fs.writeFileSync(file, 'services:\n  s:\n    image: busybox\n');
  const target = stackComposeTarget(stacksDir, { name: 'mgr', containers: [] }, file);
  const up = async (source: string, trusted: TrustedWriter[]) => {
    const notes: GuardNote[] = [];
    const docker = new World(stacks, { name: 'mgr', services: { s: { image: 'busybox', volumes: [{ type: 'bind', source, target: '/host' }] } } }, notes, () => trusted);
    const error = await docker.composeUp(target).then(
      () => null,
      (e: Error) => e.message,
    );
    return { error, started: docker.ran.includes('up'), notes: notes.map((n) => n.summary) };
  };
  return { stacksDir, stacks, up };
}

describe('R34: trusted writers', () => {
  it('a listed writer starts and the work log names both; the same start unlisted is refused', async (t) => {
    const l = lab(t);
    const data = path.join(l.stacksDir, 'vault', 'data');
    const no = await l.up(data, []);
    assert.match(no.error ?? '', /holds data of vault, and vault is protected/);
    assert.equal(no.started, false);
    const yes = await l.up(data, [{ writer: 'mgr', target: 'vault' }]);
    assert.equal(yes.error, null);
    assert.equal(yes.started, true);
    assert.ok(yes.notes.some((n) => n.includes('mgr as a trusted writer of vault')), yes.notes.join('\n'));
  });

  it('a pair for one protected stack does not open another, and another stack listed does not open it for this one', async (t) => {
    const l = lab(t);
    const photos = path.join(l.stacksDir, 'photos', 'data');
    assert.match((await l.up(photos, [{ writer: 'mgr', target: 'vault' }])).error ?? '', /photos is protected/);
    assert.match((await l.up(photos, [{ writer: 'other', target: 'photos' }])).error ?? '', /photos is protected/);
    // The stacks folder holds both: one pair is not enough.
    assert.match((await l.up(l.stacksDir, [{ writer: 'mgr', target: 'vault' }])).error ?? '', /photos is protected/);
  });

  it('a folder pair covers that folder and below, never above it or a sibling with the same prefix', async (t) => {
    const l = lab(t);
    const pair = [{ writer: 'mgr', target: l.stacksDir }];
    assert.equal((await l.up(l.stacksDir, pair)).error, null);
    assert.equal((await l.up(path.join(l.stacksDir, 'vault'), pair)).error, null);
    assert.match((await l.up(path.dirname(l.stacksDir), pair)).error ?? '', /is protected/);
    assert.match((await l.up(path.join(l.stacksDir, 'vault', 'data'), [{ writer: 'mgr', target: path.join(l.stacksDir, 'vau') }])).error ?? '', /vault is protected/);
  });

  it('a link inside a listed folder that leads to protected data is judged by where it leads', async (t) => {
    const l = lab(t);
    const mine = path.join(path.dirname(l.stacksDir), 'mine');
    fs.mkdirSync(mine);
    fs.symlinkSync(path.join(l.stacksDir, 'vault', 'data'), path.join(mine, 'link'));
    assert.match((await l.up(path.join(mine, 'link'), [{ writer: 'mgr', target: mine }])).error ?? '', /vault is protected/);
  });

  it('volumes and volumes_from need the stack name; an unresolvable path or an unread config stays refused', (t) => {
    const l = lab(t);
    const vault = [l.stacks[0]!];
    const vol = [{ name: 'vaultdb', project: '' }];
    const from = [{ container: 'vault-web', owner: 'vault', readOnly: false }];
    const byName = { trustedWriters: [{ writer: 'mgr', target: 'vault' }] };
    const byPath = { trustedWriters: [{ writer: 'mgr', target: '/' }] };
    const none = new Map();
    const refusal = (...a: Parameters<typeof protectedResourceRefusal>) => protectedResourceRefusal(...a).refusal;
    assert.equal(refusal('mgr', l.stacksDir, vault, vol, [], none, new Set(), byName), null);
    assert.match(refusal('mgr', l.stacksDir, vault, vol, [], none, new Set(), byPath) ?? '', /volume vaultdb/);
    assert.equal(refusal('mgr', l.stacksDir, vault, [], [], none, new Set(), { ...byName, volumesFrom: from }), null);
    assert.match(refusal('mgr', l.stacksDir, vault, [], [], none, new Set(), { ...byPath, volumesFrom: from }) ?? '', /volumes_from/);
    const lost = (p: string) => ({ path: p, unresolvable: 'a loop' });
    assert.match(refusal('mgr', l.stacksDir, vault, [], ['/x'], none, new Set(), { ...byName, resolve: lost }) ?? '', /cannot resolve/);
    assert.match(refusal('mgr', l.stacksDir, vault, [], ['/x'], new Map([['vault', { error: 'broken' }]]), new Set(), byName) ?? '', /cannot be checked/);
  });

  it('tagging a stack protected gives no "would be refused" note about a stack already listed for it', (t) => {
    const l = lab(t);
    const vault = l.stacks[0]!;
    const mgr = makeStack({
      name: 'mgr',
      containers: [makeContainer({ name: 'mgr-s', stackName: 'mgr', mounts: [{ type: 'bind', source: path.join(l.stacksDir, 'vault', 'data'), destination: '/d' }] })],
    });
    const db = Object.assign(new QuietusDB(path.join(l.stacksDir, 'quietus.db')), { listStacks: () => [vault, mgr] });
    const recheck = (trustedWriters: TrustedWriter[]) => {
      db.updateSettings({ trustedWriters });
      return protectedTagRecheck(db, l.stacksDir, vault);
    };
    assert.deepEqual(recheck([]), ['mgr-s']);
    assert.deepEqual(recheck([{ writer: 'mgr', target: 'vault' }]), []);
  });

  it('the setting takes only plain pairs', () => {
    const ok = (trustedWriters: unknown) => parseSettingsPatch({ trustedWriters }, {}).ok;
    assert.equal(ok([{ writer: 'arcane', target: '/opt/stacks' }, { writer: 'arcane', target: 'vault' }]), true);
    assert.equal(ok([]), true);
    for (const bad of ['arcane', [{ writer: 'arcane' }], [{ writer: '', target: 'vault' }], [{ writer: 'a', target: 'a' }], [{ writer: 'a', target: 'x/y' }], [{ writer: 'a', target: '/opt/../etc' }], [{ writer: 'a', target: '/opt/' }], [{ writer: 'a', target: 'v', extra: 1 }]]) {
      assert.equal(ok(bad), false, JSON.stringify(bad));
    }
  });
});
