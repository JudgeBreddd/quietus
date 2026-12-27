import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { StackUpdater } from '../src/server/updater.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// The pihole outage of 2026-12-13: a failed rollback stopped the stack that serves the host's DNS, and the alert could not
// go out. A stack that publishes host port 53 is never stopped: it is brought up on the old image, held, and escalated.
async function failedRollback(t: Parameters<typeof tmpDir>[0], ports: string[]) {
  const dir = tmpDir(t, 'quietus-dns-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'dns', 'services:\n  db:\n    image: postgres:16\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'dns-db', stackName: 'dns', serviceName: 'db', image: 'postgres:16', currentTag: '16', composeFile: composePath, ports })]);
  db.updateStack('dns', {
    tier: 'auto-minor',
    tags: ['window:02-05'],
    startupGraceSec: 1,
    pendingUpdate: { serviceName: 'db', containerName: 'dns-db', currentTag: '16', newTag: '16.1', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
  });
  const calls: string[] = [];
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async () => 'pulled',
    serviceShape: async () => new Map(),
    composeUp: async () => (calls.push('up'), 'up'),
    composeStop: async () => (calls.push('stop'), 'stopped'),
    listContainers: async () => [{ ...makeContainer({ name: 'dns-db', stackName: 'dns', serviceName: 'db', ports }), state: 'exited', health: 'unhealthy' }],
  });
  Object.assign(docker, {
    restartPolicy: async () => 'always',
    setRestartPolicy: async (n: string, p: string) => void calls.push(`policy ${n} ${p}`),
  });
  class Recorded extends BackupManager {
    override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
      const b: BackupRecord = { id: 'dnsdump1', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '16', location: '', sizeBytes: 1, createdAt: '', verified: true, target: { service: 'db', container: 'dns-db' } };
      db.addBackup(b);
      return b;
    }
  }
  const updater = new StackUpdater(db, docker, new Recorded(db, docker, path.join(dir, 'backups')), stacksDir);
  const escalations: string[] = [];
  Object.assign(updater, { escalate: async (e: { reason: string }) => void escalations.push(e.reason) });
  await updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0));
  return { db, calls, escalations };
}

describe('a failed rollback never stops the stack that serves DNS', () => {
  it('a stack publishing host port 53 stays up on the old image, is held, escalated, and nothing is pinned', async (t) => {
    const { db, calls, escalations } = await failedRollback(t, ['53->53/udp', '53->53/tcp']);
    assert.ok(!calls.includes('stop'), `stopped: ${calls.join(', ')}`);
    assert.ok(!calls.some((c) => c.startsWith('policy')), `pinned: ${calls.join(', ')}`);
    assert.ok(calls.includes('up'));
    assert.match(db.getStack('dns')?.hold?.reason ?? '', /serves DNS, so it was left running on 16/);
    assert.equal(escalations.length, 1);
    assert.match(escalations[0] ?? '', /FAILED.*serves DNS/);
  });

  it('the same failure on a stack without port 53 still stops it and pins it', async (t) => {
    const { db, calls } = await failedRollback(t, ['8080->80/tcp']);
    assert.ok(calls.includes('stop'));
    assert.ok(calls.includes('policy dns-db no'), calls.join(', '));
    assert.match(db.getStack('dns')?.hold?.reason ?? '', /the stack is stopped, not started on mixed data/);
  });
});
