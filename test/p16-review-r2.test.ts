import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { buildAgentInstructions } from '../src/server/context-pack.js';
import { QuietusDB } from '../src/server/db.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { NormalizedWatcherEvent } from '../src/server/watchers.js';
import type { PendingUpdate, QueueItem } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** p16-update-rules review round 2: per-service notes URL in the agent's instructions; the duplicate check of queueAgentUpdate. */
const D = `sha256:${'d'.repeat(64)}`;

function rig(t: TestContext) {
  const dir = tmpDir(t, 'quietus-r2-');
  const db = new QuietusDB(path.join(dir, 'q.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app' })]);
  db.updateSettings({ providerChain: [] });
  const docker = new FakeDocker();
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
  const worker = new WorkQueueWorker(db, docker, updater, new EventHub(), 'http://127.0.0.1:1', 'http://127.0.0.1:1');
  const majors = () => db.listQueue(50).filter((q) => q.kind === 'major-update');
  return { db, worker, majors };
}

const ev = (newTag: string, extra: Partial<NormalizedWatcherEvent> = {}): NormalizedWatcherEvent => ({
  containerName: 'app', image: `busybox:${newTag}`, currentTag: '1', newTag, semverDiff: 'major', watcher: 'wud', ...extra,
});
const pending = (newTag: string): PendingUpdate => ({
  serviceName: 'app', containerName: 'app', currentTag: '1', newTag, semverDiff: 'major', watcher: 'wud', detectedAt: new Date().toISOString(),
});

describe('review r2 P2-1: the agent\'s release-notes URL names the job\'s service', () => {
  it('a db major-update job on a stack with web and db pending reads ?service=db', (t) => {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-r2-ctx-'), 'q.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'vault-web', stackName: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0' }),
      makeContainer({ name: 'vault-db', stackName: 'vault', serviceName: 'db', image: 'postgres:1.0.0', currentTag: '1.0.0' }),
    ]);
    const p = (serviceName: string, containerName: string, newTag: string): PendingUpdate => ({ ...pending(newTag), serviceName, containerName });
    db.updateStack('vault', { pendingUpdates: [p('web', 'vault-web', '1.26.0'), p('db', 'vault-db', '2.0.0')] });
    const item: QueueItem = {
      id: 'q1', stackName: 'vault', containerName: 'vault-db', kind: 'major-update', status: 'running', summary: 'MAJOR update 1.0.0 -> 2.0.0 (db)',
      payload: { serviceName: 'db', newTag: '2.0.0' }, attempts: 0, providerUsed: null, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, lastError: null,
    };
    const text = buildAgentInstructions(db.getSettings(), db.getStack('vault')!, item, 'http://q');
    assert.match(text, /\/api\/agent\/context\/release-notes\/vault\?service=db`/);
  });
});

describe('review r2 P3-1: a stale-cancelled deferred job does not block the same update later', () => {
  it('stale-cancel, the pending update comes back, the next queue call queues exactly one job', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { pendingUpdate: pending('3') });
    r.db.enqueue({ stackName: 'app', kind: 'major-update', summary: 'MAJOR update 1 -> 2 (app)' });
    await r.worker.tick(); // uses the breaker's one attempt
    const deferred = r.db.queueAgentUpdate('app', 'app', ev('3'))!;
    assert.equal(deferred.status, 'deferred');
    // 3 is cleared while it waits (4 found), so promotion cancels the job as stale.
    r.db.updateStack('app', { pendingUpdate: pending('4') });
    r.db.sqlite.prepare('UPDATE circuit_breakers SET attempted_at = ?').run(new Date(Date.now() - 25 * 3600_000).toISOString());
    await r.worker.tick();
    assert.match(r.majors().find((q) => q.id === deferred.id)!.lastError ?? '', /no longer pending/);
    // 3 is the pending update again (4 was pulled); the next queue calls ask once.
    r.db.updateStack('app', { pendingUpdate: pending('3') });
    assert.ok(r.db.queueAgentUpdate('app', 'app', ev('3')), 'the stale cancel blocked the update');
    r.db.queueAgentUpdate('app', 'app', ev('3'));
    const live = r.majors().filter((q) => q.payload.newTag === '3' && q.status !== 'cancelled');
    assert.equal(live.length, 1);
  });
});

describe('review r2 P3-2: a new tag is asked once whichever watcher reports it', () => {
  it('Diun with a digest, then WUD without one: one job', (t) => {
    const r = rig(t);
    const first = r.db.queueAgentUpdate('app', 'app', ev('2', { watcher: 'diun', digest: D }))!;
    // Once the job is no longer active (the owner cancelled it), enqueue's own merge no longer hides a second ask.
    r.db.updateQueueItem(first.id, { status: 'cancelled' });
    r.db.queueAgentUpdate('app', 'app', ev('2'));
    assert.equal(r.majors().length, 1);
  });

  it('a floating tag still asks again for a new digest', (t) => {
    const r = rig(t);
    const float = (digest: string) => ev('latest', { currentTag: 'latest', digest });
    const first = r.db.queueAgentUpdate('app', 'app', float(D))!;
    r.db.updateQueueItem(first.id, { status: 'cancelled' });
    assert.equal(r.db.queueAgentUpdate('app', 'app', float(D)), null, 'a cancelled digest was asked again');
    assert.ok(r.db.queueAgentUpdate('app', 'app', float(`sha256:${'e'.repeat(64)}`)), 'a new digest of a floating tag was not asked');
  });
});
