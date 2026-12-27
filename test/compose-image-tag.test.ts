import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { ComposeNotStartedError } from '../src/server/compose-args.js';
import { createStackOnDisk, updateServiceImageTag } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * A stack `app` from compose text (a single `app` service with `image` when a string without `services:` is given),
 * with `.env` text when given. Returns paths, a byte reader and the .bak files in the stack folder.
 */
function stack(t: TestContext, image: string, env?: string) {
  const dir = tmpDir(t, 'quietus-r04-');
  const stacksDir = path.join(dir, 'stacks');
  const yaml = image.startsWith('services:') ? image : ['services:', '  app:', `    image: ${image}`, '    restart: unless-stopped', ''].join('\n');
  const composePath = createStackOnDisk(stacksDir, 'app', yaml, env);
  const envPath = path.join(path.dirname(composePath), '.env');
  const bytes = () => ({ compose: fs.readFileSync(composePath, 'utf8'), env: fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null });
  const baks = () => fs.readdirSync(path.dirname(composePath)).filter((f) => f.endsWith('.bak'));
  return { dir, stacksDir, composePath, envPath, bytes, baks };
}

/** The DB, the stack record (running 1.0, a pending 2.0 in window 02-05) and an updater over `docker`. */
function updaterFor(s: ReturnType<typeof stack>, docker: UnlockedFakeDocker) {
  const db = new QuietusDB(path.join(s.dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ id: 'c-r04', name: 'app', serviceName: 'app', image: 'app:1.0', currentTag: '1.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: s.composePath }),
  ]);
  const record = db.updateStack('app', {
    tier: 'auto-minor',
    tags: ['blue-green', 'window:02-05'],
    startupGraceSec: 1,
    pendingUpdate: { serviceName: 'app', containerName: 'app', currentTag: '1.0', newTag: '2.0', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
  })!;
  return { db, record, updater: new StackUpdater(db, docker, new BackupManager(db, docker, path.join(s.dir, 'backups')), s.stacksDir) };
}

/** Updates `app` to 2.0 on Docker where everything works; `pulled` is every reference handed to `docker pull`. */
async function updateTo2(s: ReturnType<typeof stack>) {
  const pulled: string[] = [];
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async (ref) => {
      pulled.push(ref);
      return 'pulled';
    },
    composeUp: async () => 'up',
    serviceShape: async () => new Map(),
    listContainers: async () => [makeContainer({ id: 'c-r04', name: 'app', serviceName: 'app' })],
  });
  const { record, updater } = updaterFor(s, docker);
  const res = await updater.executeUpdate(record, 'app', '2.0');
  return { res, pulled, docker };
}

describe('R04: an image tag kept in .env is edited, and rolled back, where it lives', () => {
  it('a .env tag whose pull fails leaves .env and the compose file byte-identical, and no .bak behind', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${APP_TAG}', 'APP_TAG=1.0\nOTHER=keep\n');
    const before = s.bytes();
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => {
        throw new Error('manifest unknown');
      },
    });
    const { record, updater } = updaterFor(s, docker);
    const res = await updater.executeUpdate(record, 'app', '2.0');
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), [], 'a .env backup (secrets) was left behind');
  });

  it('a .env tag that fails its health check is started again with the old .env, not the new tag', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${APP_TAG}', 'APP_TAG=1.0\n');
    const before = s.bytes();
    const envAtUp: Array<string | null> = [];
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      pullImage: async () => 'pulled',
      composeUp: async () => {
        envAtUp.push(s.bytes().env);
        return 'up';
      },
      listContainers: async () => [{ ...makeContainer({ id: 'c-r04', name: 'app', serviceName: 'app' }), state: 'exited', health: 'unhealthy', exitCode: 1 }],
    });
    const { record, updater } = updaterFor(s, docker);
    const res = await updater.executeUpdate(record, 'app', '2.0');
    assert.equal(res.ok, false);
    assert.equal(envAtUp[0], 'APP_TAG=2.0\n', 'the update ran with the new tag');
    assert.equal(envAtUp.at(-1), 'APP_TAG=1.0\n', 'the rollback compose up ran with the old .env');
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), [], 'a backup was left behind after a completed rollback');
  });

  // Review P1: each form pulls Compose's resolved reference, never a string with a variable in it.
  const forms: Array<[string, string | undefined, string, { compose?: RegExp; env?: string | null }]> = [
    ['ghcr.io/x/app:${TAG:-1.0}', 'TAG=1.0\n', 'ghcr.io/x/app:2.0', { env: 'TAG=2.0\n' }],
    ['ghcr.io/x/app:${TAG:-1.0}', undefined, 'ghcr.io/x/app:2.0', { compose: /image: ghcr\.io\/x\/app:\$\{TAG:-2\.0\}/, env: null }],
    ['ghcr.io/x/app:${TAG-1.0}', undefined, 'ghcr.io/x/app:2.0', { compose: /image: ghcr\.io\/x\/app:\$\{TAG-2\.0\}/ }],
    ['ghcr.io/x/app:$TAG', 'TAG=1.0\n', 'ghcr.io/x/app:2.0', { env: 'TAG=2.0\n' }],
    ['${REGISTRY}/app:${TAG}', 'REGISTRY=ghcr.io/x\nTAG=1.0\n', 'ghcr.io/x/app:2.0', { env: 'REGISTRY=ghcr.io/x\nTAG=2.0\n' }],
    ['${REGISTRY}/app:1.0', 'REGISTRY=registry.local:5000/x\n', 'registry.local:5000/x/app:2.0', { compose: /image: \$\{REGISTRY\}\/app:2\.0/, env: 'REGISTRY=registry.local:5000/x\n' }],
    ['ghcr.io/x/app:1.0', undefined, 'ghcr.io/x/app:2.0', { compose: /image: ghcr\.io\/x\/app:2\.0/ }],
  ];
  for (const [image, env, want, files] of forms) {
    it(`${image}${env ? ` with .env ${JSON.stringify(env)}` : ''} pulls ${want}`, async (t) => {
      const s = stack(t, image, env);
      const { res, pulled } = await updateTo2(s);
      assert.equal(res.ok, true, res.message);
      assert.deepEqual(pulled, [want]);
      if (files.compose) assert.match(s.bytes().compose, files.compose);
      if (files.env !== undefined) assert.equal(s.bytes().env, files.env);
      assert.deepEqual(s.baks(), [], 'a backup was left behind after a successful update');
    });
  }

  it('two services on one variable: refused, both files byte-identical, no pull, no .bak', async (t) => {
    const s = stack(t, 'services:\n  app:\n    image: ghcr.io/x/app:${APP_VERSION}\n  worker:\n    image: ghcr.io/x/worker:${APP_VERSION}\n', 'APP_VERSION=1.0\n');
    const before = s.bytes();
    const { res, pulled } = await updateTo2(s);
    assert.equal(res.ok, false);
    assert.match(res.message, /would also change worker \(ghcr\.io\/x\/worker:1\.0 -> ghcr\.io\/x\/worker:2\.0\)/);
    assert.deepEqual(pulled, []);
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), []);
  });

  it('an override file that sets the image: refused (the resolved image did not move)', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=1.0\n');
    fs.writeFileSync(path.join(path.dirname(s.composePath), 'docker-compose.override.yml'), 'services:\n  app:\n    image: ghcr.io/x/app:1.0\n');
    const before = s.bytes();
    const { res, pulled } = await updateTo2(s);
    assert.equal(res.ok, false);
    assert.match(res.message, /still resolves it to ghcr\.io\/x\/app:1\.0, not ghcr\.io\/x\/app:2\.0; suspected: an override file/);
    assert.deepEqual(pulled, []);
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), []);
  });

  it('Quietus\'s own environment sets the variable: refused, naming it', async (t) => {
    process.env.QTEST_R04_TAG = '1.0';
    t.after(() => delete process.env.QTEST_R04_TAG);
    const s = stack(t, 'ghcr.io/x/app:${QTEST_R04_TAG}', 'QTEST_R04_TAG=1.0\n');
    const before = s.bytes();
    const { res, pulled } = await updateTo2(s);
    assert.equal(res.ok, false);
    assert.match(res.message, /Quietus's own environment sets QTEST_R04_TAG/);
    assert.deepEqual(pulled, []);
    assert.deepEqual(s.bytes(), before);
  });

  it('two TAG lines in .env: the later one (the one Compose uses) is edited, so the resolved image moves', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=0.9\nOTHER=x\nTAG=1.0\n');
    const { res, pulled } = await updateTo2(s);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(pulled, ['ghcr.io/x/app:2.0']);
    assert.equal(s.bytes().env, 'TAG=0.9\nOTHER=x\nTAG=2.0\n');
  });

  it('a .env edit keeps a trailing comment and the original quoting', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=1.0 # pinned\n');
    await updateServiceImageTag(s.composePath, 'app', '2.0', false);
    assert.equal(s.bytes().env, 'TAG=2.0 # pinned\n');
    const q = stack(t, 'ghcr.io/x/app:${TAG}', 'export TAG="1.0"\nB=\'1.0\'\n');
    await updateServiceImageTag(q.composePath, 'app', '2.0', false);
    assert.equal(q.bytes().env, 'export TAG="2.0"\nB=\'1.0\'\n');
  });

  it('the .env temp file is created with the .env\'s own mode (0600), never world-readable', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=1.0\n');
    fs.chmodSync(s.envPath, 0o600);
    const modes: Array<number | undefined> = [];
    const write = fs.writeFileSync.bind(fs);
    t.mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(file).startsWith(`${s.envPath}.quietus.tmp`) && typeof opts === 'object' && opts !== null) modes.push(opts.mode === undefined ? undefined : Number(opts.mode));
      else if (String(file).startsWith(`${s.envPath}.quietus.tmp`)) modes.push(undefined);
      write(file, data, opts);
    });
    await updateServiceImageTag(s.composePath, 'app', '2.0', false);
    assert.deepEqual(modes, [0o600]);
    assert.equal(fs.statSync(s.envPath).mode & 0o777, 0o600);
  });

  it('compose config failing after the edit: refused as not started, files restored, no backup taken', async (t) => {
    const s = stack(t, 'ghcr.io/x/app:${TAG}', 'TAG=1.0\n');
    const before = s.bytes();
    let calls = 0;
    const docker = new UnlockedFakeDocker({
      composeServiceImages: async () => {
        calls += 1;
        if (calls === 2) throw new ComposeNotStartedError('Refusing to read the images of app: yaml: line 3: did not find expected key');
        return { app: 'ghcr.io/x/app:1.0' };
      },
    });
    const { record, updater } = updaterFor(s, docker);
    let res: Awaited<ReturnType<typeof updater.executeUpdate>> | undefined;
    await assert.doesNotReject(async () => {
      res = await updater.executeUpdate(record, 'app', '2.0');
    }, 'a config failure is a refusal result, not a throw');
    assert.ok(res);
    assert.equal(res.ok, false);
    assert.equal(res.backupId, null);
    assert.match(res.message, /Refusing to read the images of app/);
    assert.deepEqual(docker.called(), ['composeServiceImages', 'composeServiceImages']);
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), []);
  });

  it('a service with no image of its own (extends) is refused as not editable, not a plain error', async (t) => {
    const s = stack(t, 'services:\n  app:\n    extends:\n      file: base.yml\n      service: app\n');
    let out: Awaited<ReturnType<typeof updateTo2>> | undefined;
    await assert.doesNotReject(async () => {
      out = await updateTo2(s);
    }, 'no image is a refusal result, not a plain Error');
    assert.ok(out);
    const { res, pulled } = out;
    assert.equal(res.ok, false);
    assert.match(res.message, /will not edit the image of "app" automatically: it has no image/);
    assert.deepEqual(pulled, []);
    await assert.rejects(updateServiceImageTag(s.composePath, 'app', '2.0', false), (e: Error) => e.name === 'ImageTagNotEditableError');
  });

  it('${IMAGE} holding the whole reference is refused with no file changed; the window run queues it', async (t) => {
    const s = stack(t, '${IMAGE}', 'IMAGE=ghcr.io/x/app:1.0\n');
    const before = s.bytes();
    await assert.rejects(updateServiceImageTag(s.composePath, 'app', '2.0', false), (e: Error) => e.name === 'ImageTagNotEditableError');
    assert.deepEqual(s.bytes(), before);
    assert.deepEqual(s.baks(), [], 'no backup taken');

    const docker = new UnlockedFakeDocker({ composeConfigValidate: async () => ({ ok: true }), pullImage: async () => 'pulled' });
    const { db, record, updater } = updaterFor(s, docker);
    // The window run goes first: executeUpdate records 2.0 as a failed tag (R02), after which the scheduler skips it.
    assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0)), 1);
    const queued = db.listQueue().filter((q) => q.stackName === 'app');
    assert.equal(queued.length, 1);
    assert.match(queued[0]!.summary, /will not edit the image/);
    const res = await updater.executeUpdate(record, 'app', '2.0');
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, false);
    assert.match(res.message, /will not edit the image/);
    assert.deepEqual(docker.called(), [], 'nothing reached Docker');
    assert.deepEqual(s.bytes(), before);
  });

  it('app:v${TAG} (a variable inside the tag) is refused', async (t) => {
    const s = stack(t, 'app:v${TAG}', 'TAG=1.0\n');
    const before = s.bytes();
    await assert.rejects(updateServiceImageTag(s.composePath, 'app', '2.0', false), (e: Error) => e.name === 'ImageTagNotEditableError');
    assert.deepEqual(s.bytes(), before);
  });
});
