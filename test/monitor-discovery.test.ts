import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import type { DockerEvent } from '../src/server/docker.js';
import { QuietusDB } from '../src/server/db.js';
import { HealthMonitor } from '../src/server/monitor.js';
import type { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { tmpDir } from './helpers/tmp.js';

// A Docker event (another stack's container starting) must not drop a stack that is on disk but not running yet.
it('a docker event keeps on-disk stacks that have no containers', async (t) => {
  const dir = tmpDir(t, 'qmon-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(path.join(stacksDir, 'idle'), { recursive: true });
  fs.writeFileSync(path.join(stacksDir, 'idle', 'docker-compose.yml'), 'services: {}\n');
  const db = new QuietusDB(path.join(dir, 'q.db'));
  let onEvent: ((ev: DockerEvent) => void) | undefined;
  let synced = 0;
  const docker = new FakeDocker({
    listContainers: async () => {
      synced++;
      return [];
    },
    subscribeEvents: (cb) => {
      onEvent = cb;
      return () => undefined;
    },
  });
  const monitor = new HealthMonitor(db, docker, {} as StackUpdater, () => undefined, stacksDir);
  monitor.start();
  t.after(() => monitor.stop());
  await new Promise((r) => setImmediate(r));
  assert.ok(db.getStack('idle'), 'found on disk at start');

  onEvent!({ action: 'start' } as DockerEvent);
  for (let i = 0; i < 1000 && synced < 2; i++) await new Promise((r) => setImmediate(r));
  assert.equal(synced, 2, 'the Docker event ran a discovery sync');
  await new Promise((r) => setImmediate(r));
  assert.ok(db.getStack('idle'), 'still there after a docker event');
});
