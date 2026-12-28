import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { INTERRUPTED, runningUpdate } from '../src/shared/failed-update.js';
import type { FailedUpdate, WorkLogEntry } from '../src/shared/types.js';

// 0.2.2 (4), (7), (11): the page follows a running update and never calls it interrupted or crashed.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-activity-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('what runs on a stack now', () => {
  it('the lock tells of the start, each step and the end, and names the containers it stopped', async () => {
    const locks = new OperationLockManager();
    const heard: string[] = [];
    locks.onChange = (name, c) => heard.push(`${name} ${c.ended ? 'ended' : (locks.activity(name)?.step ?? 'started')} [${c.stopped}]`);
    await locks.withStackLock('immich', 'update', async () => {
      locks.note('immich', { step: 'backing up the data', stopped: ['immich-db'] });
      locks.note('immich', { step: 'starting the new version' });
      const a = locks.activity('immich')!;
      assert.equal(a.op, 'update');
      assert.deepEqual(a.stopped, ['immich-db'], 'a later step keeps the names');
      assert.ok(Date.parse(a.startedAt) <= Date.now());
    });
    assert.deepEqual(heard, ['immich started []', 'immich backing up the data [immich-db]', 'immich starting the new version [immich-db]', 'immich ended [immich-db]']);
    assert.equal(locks.activity('immich'), null);
  });

  it('a note on a stack nothing holds does nothing, and a listener that throws does not break the operation', async () => {
    const locks = new OperationLockManager();
    locks.note('immich', { step: 'x' });
    assert.equal(locks.activity('immich'), null);
    locks.onChange = () => {
      throw new Error('page gone');
    };
    assert.equal(await locks.withStackLock('immich', 'update', async () => 'done'), 'done');
    assert.equal(locks.isStackLocked('immich'), null);
  });

  it('an update is running only when its record was written by the operation that holds the stack now', () => {
    const rec = (failedAt: string, message = INTERRUPTED): FailedUpdate => ({ serviceName: 'db', tag: '17', failedAt, message }) as FailedUpdate;
    const activity = { op: 'update', startedAt: '2026-12-28T10:00:00.000Z' };
    const now = rec('2026-12-28T10:00:00.000Z');
    assert.equal(runningUpdate({ failedUpdates: [now], activity }), now);
    assert.equal(runningUpdate({ failedUpdates: [now] }), undefined, 'nothing runs: it was cut off');
    assert.equal(runningUpdate({ failedUpdates: [rec('2026-12-28T09:59:59.999Z')], activity: { ...activity, op: 'backup' } }), undefined, 'an old one during a backup');
    assert.equal(runningUpdate({ failedUpdates: [rec('2026-12-28T10:00:01.000Z', 'Health check failed')], activity }), undefined, 'a real failure');
  });

  it('the last update of each stack is the newest one that ended, not other log rows', async () => {
    const db = new QuietusDB(path.join(root, 'quietus.db'));
    const log = async (stackName: string, outcome: WorkLogEntry['outcome'], summary: string) => {
      db.addWorkLog({ queueId: null, stackName, actor: 'quietus', provider: null, outcome, summary, details: '' });
      await new Promise((r) => setTimeout(r, 3));
    };
    await log('a', 'updated', 'first');
    await log('a', 'rolled-back', 'second');
    await log('a', 'info', 'chatter');
    await log('b', 'info', 'chatter');
    const last = db.lastUpdates();
    assert.equal(last.get('a')?.summary, 'second');
    assert.equal(last.get('a')?.outcome, 'rolled-back');
    assert.equal(last.has('b'), false);
  });
});
