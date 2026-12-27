import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// mealie sleeps under Sablier: its 03:00 dump failed every night on a stopped database. Asleep, the scheduled backup is
// skipped quietly; awake and a whole period behind, it runs on the next tick whatever the hour.
function setup(t: TestContext, opts: { sablier: boolean; state: string; hoursAgo: number; at: Date }) {
  const dir = tmpDir(t, 'quietus-sablier-');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  const labels: Record<string, string> = opts.sablier ? { 'sablier.enable': 'true', 'sablier.group': 'mealie' } : {};
  db.upsertDiscoveredContainers([
    makeContainer({ name: 'mealie', stackName: 'mealie', serviceName: 'mealie', labels, state: opts.state }),
    makeContainer({ name: 'recipes-site', stackName: 'mealie', serviceName: 'recipes-site' }),
  ]);
  db.updateStack('mealie', { backupSchedule: 'daily-03', lastScheduledBackupAt: new Date(opts.at.getTime() - opts.hoursAgo * 3600_000).toISOString() });
  const made: string[] = [];
  class Recorded extends BackupManager {
    override async createBackup(stack: StackRecord): Promise<BackupRecord | null> {
      made.push(stack.name);
      return { id: `b${made.length}`, stackName: stack.name, driver: 'volume-tar', backend: 'zstd', fromTag: 'x', location: '', sizeBytes: 1, createdAt: '', verified: true };
    }
    override async pruneRetention(): Promise<number> {
      return 0;
    }
  }
  const mgr = new Recorded(db, new FakeDocker(), path.join(dir, 'backups'));
  mgr.now = () => opts.at.getTime();
  return { db, mgr, made };
}

describe('scheduled backups of a stack Sablier puts to sleep', () => {
  it('asleep at 03:00: skipped, no error logged', async (t) => {
    const h = setup(t, { sablier: true, state: 'exited', hoursAgo: 24, at: new Date(2026, 11, 8, 3, 0) });
    assert.equal(await h.mgr.runDueScheduledBackups(), 0);
    assert.deepEqual(h.made, []);
    assert.equal(h.db.listWorkLogs().filter((w) => w.outcome === 'error').length, 0);
  });

  it('awake at 14:00 and 30 h behind: backed up now, and the clock moves', async (t) => {
    const at = new Date(2026, 11, 8, 14, 0);
    const h = setup(t, { sablier: true, state: 'running', hoursAgo: 30, at });
    assert.equal(await h.mgr.runDueScheduledBackups(), 1);
    assert.deepEqual(h.made, ['mealie']);
    assert.equal(h.db.getStack('mealie')?.lastScheduledBackupAt, at.toISOString());
  });

  it('awake at 14:00 but backed up 10 h ago: not due', async (t) => {
    const h = setup(t, { sablier: true, state: 'running', hoursAgo: 10, at: new Date(2026, 11, 8, 14, 0) });
    assert.equal(await h.mgr.runDueScheduledBackups(), 0);
  });

  it('a stack without Sablier keeps the 03:00 slot: 30 h behind at 14:00 waits', async (t) => {
    const h = setup(t, { sablier: false, state: 'running', hoursAgo: 30, at: new Date(2026, 11, 8, 14, 0) });
    assert.equal(await h.mgr.runDueScheduledBackups(), 0);
  });
});
