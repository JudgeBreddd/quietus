import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { QueueItem, QueueItemKind } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R15: the 24-hour breaker (default one automatic attempt) counts per (stack, job kind). A job it refuses is kept as
 * `deferred` with the time it may run, and runs once the window has passed. No provider is set up, so a job that runs
 * is escalated at once ("No enabled agent providers"): it still used its attempt.
 */
function rig(t: TestContext, dbPath?: string) {
  const dir = tmpDir(t, 'quietus-r15-');
  const db = new QuietusDB(dbPath ?? path.join(dir, 'q.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app' })]);
  db.updateSettings({ providerChain: [] });
  const docker = new FakeDocker();
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
  const worker = new WorkQueueWorker(db, docker, updater, new EventHub(), 'http://127.0.0.1:1', 'http://127.0.0.1:1');
  const job = (kind: QueueItemKind, summary: string) => db.enqueue({ stackName: 'app', kind, summary })!;
  /** The item as stored now (enqueue's return is a snapshot). */
  const now = (q: QueueItem) => db.listQueue(50).find((x) => x.id === q.id)!;
  /** Read without the field in the type, so this file checks against code from before R15 too. */
  const deferredUntil = (q: QueueItem): unknown => Reflect.get(q, 'deferredUntil');
  /** Every attempt the breaker counted happened 25 hours ago. */
  const windowPassed = () => db.sqlite.prepare('UPDATE circuit_breakers SET attempted_at = ?').run(new Date(Date.now() - 25 * 3600_000).toISOString());
  return { db, worker, job, now, deferredUntil, windowPassed };
}

describe('R15: the 24-hour breaker counts per stack and job kind', () => {
  it('a health fix this morning does not block the major update this afternoon', async (t) => {
    const r = rig(t);
    const fix = r.job('health-fix', 'Health failure (app)');
    await r.worker.tick();
    assert.equal(r.now(fix).status, 'escalated', 'the health fix did not run');
    const major = r.job('major-update', 'MAJOR update 1 -> 2 (app)');
    assert.notEqual(major.id, fix.id, 'the major update was folded into the health fix');
    assert.equal(major.status, 'pending');
    await r.worker.tick();
    assert.equal(r.now(major).attempts, 1, 'the major update did not run');
  });

  it('a second major update within 24 h is kept as deferred with its time, and runs after the window', async (t) => {
    const r = rig(t);
    const first = r.job('major-update', 'MAJOR update 1 -> 2 (app)');
    await r.worker.tick();
    const second = r.job('major-update', 'MAJOR update 2 -> 3 (app)');
    assert.notEqual(second.id, first.id, 'the second major update was dropped into the first');
    assert.equal(second.status, 'deferred');
    const until = Date.parse(String(r.deferredUntil(second)));
    assert.ok(until > Date.now() + 23 * 3600_000 && until <= Date.now() + 24 * 3600_000, `runs after: ${String(r.deferredUntil(second))}`);
    assert.equal(r.job('major-update', 'MAJOR update 2 -> 3 (app)').id, second.id, 'a repeat poll added another row');
    assert.equal(r.now(second).status, 'deferred', 'not visible in the queue as deferred');
    await r.worker.tick();
    assert.equal(r.now(second).attempts, 0, 'it ran inside the window');
    r.windowPassed();
    await r.worker.tick();
    assert.equal(r.now(second).attempts, 1, 'it did not run after the window');
    assert.equal(r.now(second).status, 'escalated');
  });

  it('review r1: a deferred major update whose tag is no longer the service\'s pending update is cancelled, not run', async (t) => {
    const r = rig(t);
    const pending = { serviceName: 'app', containerName: 'app', currentTag: '1', newTag: '2', semverDiff: 'major' as const, watcher: 'wud' as const, detectedAt: new Date().toISOString() };
    r.db.updateStack('app', { pendingUpdate: { ...pending, newTag: '3' } });
    const first = r.job('major-update', 'MAJOR update 1 -> 2 (app)');
    await r.worker.tick();
    const second = r.db.enqueue({ stackName: 'app', kind: 'major-update', summary: 'MAJOR update 1 -> 3 (app)', payload: { ...pending, newTag: '3' } })!;
    assert.notEqual(second.id, first.id);
    assert.equal(second.status, 'deferred');
    // Meanwhile the owner applied 3 by hand (its pending entry cleared); a later scan found 4.
    r.db.updateStack('app', { pendingUpdate: { ...pending, newTag: '4' } });
    r.windowPassed();
    await r.worker.tick();
    assert.equal(r.now(second).attempts, 0, 'a stale update ran');
    assert.equal(r.now(second).status, 'cancelled');
    assert.match(r.now(second).lastError ?? '', /no longer pending/);
  });

  it('old data: a breaker row written before R15 (no job kind) still counts, against every kind', (t) => {
    const file = path.join(tmpDir(t, 'quietus-r15-old-'), 'q.db');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE circuit_breakers (stack_name TEXT NOT NULL, attempted_at TEXT NOT NULL)');
    old.prepare('INSERT INTO circuit_breakers (stack_name, attempted_at) VALUES (?, ?)').run('app', new Date().toISOString());
    old.close();
    const r = rig(t, file);
    assert.equal(r.job('major-update', 'MAJOR update 1 -> 2 (app)').status, 'deferred');
    assert.equal(r.job('health-fix', 'Health failure (app)').status, 'deferred');
  });
});
