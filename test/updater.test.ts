import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { ShadowRunnerFn } from '../src/server/updater.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** Docker that accepts every compose call and counts `compose up`; `listContainers` answers with `containers()`. */
function countingDocker(containers: () => ReturnType<typeof makeContainer>[], onUp: (n: number) => void = () => undefined) {
  let upCalls = 0;
  const docker = new UnlockedFakeDocker({
    // R30: the updater reads the pulled tag before the pull; no such local image here.
    imageId: async () => null,
    composeConfigValidate: async () => ({ ok: true }),
    serviceShape: async () => new Map(),
    pullImage: async () => 'pulled',
    composeUp: async () => {
      upCalls += 1;
      onUp(upCalls);
      return 'up';
    },
    listContainers: async () => containers(),
  });
  return { docker, upCalls: () => upCalls };
}

describe('StackUpdater: rollback', () => {
  it('rolls back both docker-compose.yml and volume data when a stateful update fails health checks', async (t) => {
    const dir = tmpDir(t, 'quietus-rollback-');
    const stacksDir = path.join(dir, 'stacks');
    const dataVol = path.join(dir, 'vol-app');
    fs.mkdirSync(dataVol, { recursive: true });
    fs.writeFileSync(path.join(dataVol, 'state.txt'), 'good-v1-state', 'utf8');
    const composePath = createStackOnDisk(
      stacksDir,
      'stateful-app',
      ['services:', '  app:', '    image: example/app:1.0.0', '    restart: unless-stopped'].join('\n'),
    );
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({
        id: 'c30',
        name: 'stateful-app',
        serviceName: 'app',
        image: 'example/app:1.0.0',
        currentTag: '1.0.0',
        startedAt: new Date().toISOString(),
        composeFile: composePath,
        mounts: [{ type: 'bind', source: dataVol, destination: '/data' }],
      }),
    ]);
    const stack = db.updateStack('stateful-app', { startupGraceSec: 1 })!;
    const { docker, upCalls } = countingDocker(
      () => [{ ...stack.containers[0]!, state: 'exited', health: 'unhealthy', exitCode: 1 }],
      (n) => {
        // Simulate broken v2 migration corrupting the data volume
        if (n === 1) fs.writeFileSync(path.join(dataVol, 'state.txt'), 'corrupted-v2-state', 'utf8');
      },
    );
    // R05: the restore reads what runs now from the same Docker the update uses.
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));

    const res = await new StackUpdater(db, docker, backups, stacksDir).executeUpdate(stack, 'app', '2.0.0');

    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.ok(res.backupId);
    // Both compose file AND data volume must be restored to v1
    assert.ok(fs.readFileSync(composePath, 'utf8').includes('image: example/app:1.0.0'));
    assert.equal(fs.readFileSync(path.join(dataVol, 'state.txt'), 'utf8'), 'good-v1-state');
    assert.equal(upCalls(), 2); // 1 for broken v2 + 1 for rolled-back v1
  });
});

describe('StackUpdater: windowed auto-updates', () => {
  /** An auto-minor stack tagged window:02-05 with a pending 1.25.0 -> 1.25.1 update. */
  function setup(t: TestContext) {
    const dir = tmpDir(t, 'quietus-win-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(
      stacksDir,
      'win-app',
      ['services:', '  web:', '    image: nginx:1.25.0', '    restart: unless-stopped'].join('\n'),
    );
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({
        id: 'c40',
        name: 'win-app',
        serviceName: 'web',
        image: 'nginx:1.25.0',
        currentTag: '1.25.0',
        exitCode: 0,
        startedAt: new Date().toISOString(),
        composeFile: composePath,
      }),
    ]);
    db.updateStack('win-app', {
      tier: 'auto-minor',
      tags: ['blue-green', 'window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: {
        serviceName: 'web',
        containerName: 'win-app',
        currentTag: '1.25.0',
        newTag: '1.25.1',
        semverDiff: 'patch',
        watcher: 'wud',
        detectedAt: new Date().toISOString(),
      },
    });
    const { docker, upCalls } = countingDocker(() => db.getStack('win-app')!.containers);
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    return { updater, upCalls, composePath };
  }

  it('runs nothing outside the window', async (t) => {
    const { updater, upCalls } = setup(t);
    assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 14, 0, 0)), 0);
    assert.equal(upCalls(), 0);
  });

  it('runs the pending update once the window opens', async (t) => {
    const { updater, upCalls, composePath } = setup(t);
    assert.equal(await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0)), 1);
    assert.equal(upCalls(), 1);
    assert.ok(fs.readFileSync(composePath, 'utf8').includes('image: nginx:1.25.1'));
  });
});

describe('StackUpdater: shadow dry-run pre-flight', () => {
  /** A stack tagged shadow-dry-run, updated with the given shadow result. */
  async function updateWithShadow(t: TestContext, shadow: ShadowRunnerFn) {
    const dir = tmpDir(t, 'quietus-shadow-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(
      stacksDir,
      'shadow-app',
      ['services:', '  app:', '    image: example/app:1.0.0', '    restart: unless-stopped'].join('\n'),
    );
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({
        id: 'c41',
        name: 'shadow-app',
        serviceName: 'app',
        image: 'example/app:1.0.0',
        currentTag: '1.0.0',
        exitCode: 0,
        startedAt: new Date().toISOString(),
        composeFile: composePath,
      }),
    ]);
    const stack = db.updateStack('shadow-app', { tags: ['blue-green', 'shadow-dry-run'], startupGraceSec: 1 })!;
    const { docker, upCalls } = countingDocker(() => stack.containers);
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    const res = await new StackUpdater(db, docker, backups, stacksDir, shadow).executeUpdate(stack, 'app', '2.0.0');
    return { res, upCalls: upCalls(), compose: fs.readFileSync(composePath, 'utf8') };
  }

  it('aborts before the live compose up when the shadow fails, leaving compose untouched', async (t) => {
    const { res, upCalls, compose } = await updateWithShadow(t, async () => ({
      ok: false,
      summary: 'Shadow container crashed (exit 1)',
      logs: 'fatal: migration failed',
    }));
    assert.equal(res.ok, false);
    assert.equal(upCalls, 0);
    assert.ok(compose.includes('image: example/app:1.0.0'));
  });

  it('proceeds to the live update when the shadow passes', async (t) => {
    const { res, upCalls, compose } = await updateWithShadow(t, async () => ({ ok: true, summary: 'Shadow dry-run passed', logs: '' }));
    assert.equal(res.ok, true);
    assert.equal(upCalls, 1);
    assert.ok(compose.includes('image: example/app:2.0.0'));
  });
});
