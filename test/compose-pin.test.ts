import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk, updateServiceImageTag } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * C03: an update that carries a digest pins the service (`repo:tag@sha256:...`, or `tag@sha256:...` in the .env
 * variable) and pulls `repo@sha256:...`, never the floating tag (a tag pull moves the local tag).
 * The option is passed with Reflect.apply so this file also compiles on a tree without it (the red run).
 */
const NEW = `sha256:${'a'.repeat(64)}`;
const OLD = `sha256:${'b'.repeat(64)}`;

function stack(t: TestContext, image: string, env?: string) {
  const dir = tmpDir(t, 'quietus-c03-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', ['services:', '  app:', `    image: ${image}`, ''].join('\n'), env);
  const envPath = path.join(path.dirname(composePath), '.env');
  const bytes = () => ({ compose: fs.readFileSync(composePath, 'utf8'), env: fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null });
  const baks = () => fs.readdirSync(path.dirname(composePath)).filter((f) => f.endsWith('.bak'));
  return { dir, stacksDir, composePath, bytes, baks };
}

/** updateServiceImageTag(composePath, 'app', tag, false, { digest }). */
function pin(s: ReturnType<typeof stack>, tag: string, digest: string): Promise<unknown> {
  return Promise.resolve().then(() => Reflect.apply(updateServiceImageTag, undefined, [s.composePath, 'app', tag, false, { digest }]));
}

const imageLine = (s: ReturnType<typeof stack>) => /image: (.*)/.exec(s.bytes().compose)?.[1];

describe('C03: updateServiceImageTag with a digest', () => {
  it('updateServiceImageTag with digest writes repo:tag@sha256', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:latest');
    await pin(s, 'latest', NEW);
    assert.equal(imageLine(s), `ghcr.io/x/app:latest@${NEW}`);
  });

  it('.env variable form gets tag@digest; the compose file is untouched', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=latest # floating\n');
    const compose = s.bytes().compose;
    await pin(s, 'latest', NEW);
    assert.equal(s.bytes().env, `TAG=latest@${NEW} # floating\n`);
    assert.equal(s.bytes().compose, compose);
  });

  it('a digest that is not sha256: and 64 lowercase hex is refused and nothing is written', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:latest');
    const before = s.bytes();
    for (const bad of ['sha256:abc', `sha256:${'A'.repeat(64)}`, `sha512:${'a'.repeat(64)}`, `${NEW}\n    privileged: true`, `${NEW} `, `sha256:${'a'.repeat(63)}g`]) {
      await assert.rejects(pin(s, 'latest', bad), (e: Error) => e.name === 'ImageTagNotEditableError', JSON.stringify(bad));
    }
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), []);
  });

  it('a service already pinned gets the new digest, not a second one', async (t) => {
    const s = stack(t, `ghcr.io/x/app:latest@${OLD}`);
    await pin(s, 'latest', NEW);
    assert.equal(imageLine(s), `ghcr.io/x/app:latest@${NEW}`);
    const e = stack(t, 'ghcr.io/x/app:${TAG}', `TAG=latest@${OLD}\n`);
    await pin(e, 'latest', NEW);
    assert.equal(e.bytes().env, `TAG=latest@${NEW}\n`);
  });

  it('an image with a registry port keeps host:port and pins the tag', async (t) => {
    const s = stack(t, 'registry.local:5000/team/app:stable');
    await pin(s, 'stable', NEW);
    assert.equal(imageLine(s), `registry.local:5000/team/app:stable@${NEW}`);
  });

  it('the variable missing from .env: a ${TAG:-default} is pinned in the compose file; with no default it is refused', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG:-latest}', 'OTHER=1\n');
    await pin(s, 'latest', NEW);
    assert.equal(imageLine(s), `ghcr.io/x/app:\${TAG:-latest@${NEW}}`);
    assert.equal(s.bytes().env, 'OTHER=1\n');
    const r = stack(t, 'ghcr.io/x/app:${TAG}', 'OTHER=1\n');
    const before = r.bytes();
    await assert.rejects(pin(r, 'latest', NEW), (e: Error) => e.name === 'ImageTagNotEditableError');
    assert.deepEqual(r.bytes(), before);
  });
});

describe('C03: the updater pulls by digest', () => {
  function run(t: TestContext, image: string, digest: string | undefined, opts: { pullFails?: boolean; currentTag?: string; newTag?: string; env?: string } = {}) {
    const s = stack(t, image, opts.env);
    const newTag = opts.newTag ?? 'latest';
    const db = new QuietusDB(path.join(s.dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c-c03', name: 'app', serviceName: 'app', image, currentTag: opts.currentTag ?? 'latest', composeFile: s.composePath })]);
    const record = db.updateStack('app', { tier: 'auto-all', tags: ['blue-green'], startupGraceSec: 1 })!;
    const pulled: string[] = [];
    // A plain object (not a literal at the call) so this compiles where FakeDocker has no imageRepoDigests.
    const overrides = {
      composeConfigValidate: async () => ({ ok: true as const }),
      pullImage: async (ref: string) => {
        pulled.push(ref);
        if (opts.pullFails) throw new Error('manifest unknown');
        return 'pulled';
      },
      composeUp: async () => 'up',
      serviceShape: async () => new Map(),
      listContainers: async () => [makeContainer({ id: 'c-c03', name: 'app', serviceName: 'app' })],
      imageRepoDigests: async () => ['other/thing@sha256:' + 'c'.repeat(64), `ghcr.io/x/app@${OLD}`],
    };
    const docker = new UnlockedFakeDocker(overrides);
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(s.dir, 'backups')), s.stacksDir);
    return { s, db, pulled, go: () => updater.executeUpdate(record, 'app', newTag, digest) };
  }

  it('a version bump with a watcher digest writes and pulls the plain tag (only a same-tag update pins)', async (t) => {
    const r = run(t, 'ghcr.io/x/app:3.6.0', NEW, { currentTag: '3.6.0', newTag: '3.6.1' });
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.equal(imageLine(r.s), 'ghcr.io/x/app:3.6.1');
    assert.deepEqual(r.pulled, ['ghcr.io/x/app:3.6.1']);
    assert.doesNotMatch(r.db.listWorkLogs().find((w) => w.outcome === 'updated')?.details ?? '', /Pinned/);
  });

  it('a same-tag update with a digest pins it, in the .env form too', async (t) => {
    const r = run(t, 'ghcr.io/x/app:${TAG}', NEW, { currentTag: 'stable', newTag: 'stable', env: 'TAG=stable\n' });
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.equal(r.s.bytes().env, `TAG=stable@${NEW}\n`);
    assert.deepEqual(r.pulled, [`ghcr.io/x/app@${NEW}`]);
  });

  it('an already pinned service updated to a new version drops the old digest, never newtag@olddigest', async (t) => {
    for (const digest of [NEW, undefined]) {
      const r = run(t, `ghcr.io/x/app:3.6.0@${OLD}`, digest, { currentTag: '3.6.0', newTag: '3.6.1' });
      const res = await r.go();
      assert.equal(res.ok, true, res.message);
      assert.equal(imageLine(r.s), 'ghcr.io/x/app:3.6.1', `watcher digest ${digest ?? 'none'}`);
      const e = run(t, 'ghcr.io/x/app:${TAG}', digest, { currentTag: '3.6.0', newTag: '3.6.1', env: `TAG=3.6.0@${OLD}\n` });
      assert.equal((await e.go()).ok, true);
      assert.equal(e.s.bytes().env, 'TAG=3.6.1\n', `.env, watcher digest ${digest ?? 'none'}`);
    }
  });

  it('a digest-carrying update pins the compose file, pulls repo@digest only, and logs the previous digest', async (t) => {
    const r = run(t, 'ghcr.io/x/app:latest', NEW);
    const res = await r.go();
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`ghcr.io/x/app@${NEW}`]);
    assert.equal(imageLine(r.s), `ghcr.io/x/app:latest@${NEW}`);
    const log = r.db.listWorkLogs().find((w) => w.outcome === 'updated');
    assert.match(log?.details ?? '', new RegExp(`Previous image: ghcr\\.io/x/app@${OLD}`));
  });

  it('an update without a digest is unchanged: pulls repo:tag', async (t) => {
    const r = run(t, 'ghcr.io/x/app:1.0', undefined);
    await r.go();
    assert.deepEqual(r.pulled, ['ghcr.io/x/app:latest']);
  });

  it('a failed digest pull restores the compose file from its .bak and leaves no .bak', async (t) => {
    const r = run(t, 'ghcr.io/x/app:latest', NEW, { pullFails: true });
    const before = r.s.bytes();
    const res = await r.go();
    assert.equal(res.ok, false);
    assert.deepEqual(r.pulled, [`ghcr.io/x/app@${NEW}`]);
    assert.deepEqual(r.s.bytes(), before);
    assert.deepEqual(r.s.baks(), []);
  });
});
