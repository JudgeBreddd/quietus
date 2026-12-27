import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { composeHash, type Recipe, RecipeStore } from '../src/server/rehearsal/recipe.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// Phase 16 carried fix: the "recipe edits undone" line is written after the compose restore and names only what was put back.
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const HASH = composeHash('services: {}\n');

describe('recipe edits undone: the work-log line', () => {
  it('does not name a file the tag edit backed up when putting that backup back failed', async (t) => {
    const dir = tmpDir(t, 'qp16-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 's1', ['services:', '  app:', '    image: example/app:${TAG}', ''].join('\n'));
    const stackDir = path.dirname(composePath);
    fs.writeFileSync(path.join(stackDir, '.env'), 'TAG=1.0.0\nFLAG=old\n');
    fs.writeFileSync(path.join(stackDir, 'app.env'), 'FLAG=old\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1.0.0', imageId: `sha256:${'e'.repeat(64)}`, currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath })]);
    db.updateStack('s1', {
      tier: 'auto-minor',
      tags: ['blue-green', 'window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: { serviceName: 'app', containerName: 's1-app-1', currentTag: '1.0.0', newTag: '1.0.1', digest: NEW, semverDiff: 'patch', watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      pullImage: async () => 'pulled',
      composeUp: async () => 'up',
      listContainers: async () => db.getStack('s1')!.containers,
      // The migration fails, and the tag edit's backup of .env is gone by then: the compose restore cannot put .env back.
      execInContainer: async () => {
        for (const f of fs.readdirSync(stackDir)) if (f.startsWith('.env.') && f.endsWith('.bak')) fs.rmSync(path.join(stackDir, f));
        throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: 'refused' });
      },
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE recipes (id TEXT PRIMARY KEY, stack TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL)');
    const store = new RecipeStore(mem);
    const recipe: Recipe = {
      v: 1,
      stack: 's1',
      steps: [
        { type: 'set-image', service: 'app', digest: NEW },
        { type: 'edit-config-line', file: '.env', old: 'FLAG=old', new: 'FLAG=new' },
        { type: 'edit-config-line', file: 'app.env', old: 'FLAG=old', new: 'FLAG=new' },
        { type: 'exec', service: 'app', cmd: ['migrate'] },
      ],
      costs: [],
      provenAgainst: { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: new Date().toISOString() },
    };
    store.save(recipe);
    updater.useRecipes({ store, liveProof: async () => ({ oldDigest: `example/app@${OLD}`, composeHash: HASH }), policy: () => 'wait' });
    await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0)).catch(() => undefined);
    const notes = db.listWorkLogs().map((w) => w.summary);
    assert.match(fs.readFileSync(path.join(stackDir, '.env'), 'utf8'), /FLAG=new/, `the rig did not break the .env restore:\n${notes.join('\n')}`);
    assert.equal(fs.readFileSync(path.join(stackDir, 'app.env'), 'utf8'), 'FLAG=old\n');
    // app.env had its own backup and was put back: it is named. .env was not put back: it is not.
    assert.deepEqual(
      notes.filter((n) => n.startsWith('recipe edits undone')),
      ['recipe edits undone: app.env'],
    );
  });
});
