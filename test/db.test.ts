import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

function dbWithApp(t: TestContext): QuietusDB {
  const db = new QuietusDB(path.join(tmpDir(t, 'quietus-db-'), 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({
      id: 'c1',
      name: 'app-web',
      stackName: 'app',
      serviceName: 'web',
      image: 'nginx:1.25.0',
      currentTag: '1.25.0',
      startedAt: new Date().toISOString(),
      ports: ['8080->80/tcp'],
    }),
  ]);
  return db;
}

describe('QuietusDB: stacks and queue', () => {
  it('stores a newly discovered stack as unassigned', (t) => {
    const stack = dbWithApp(t).getStack('app');
    assert.ok(stack);
    assert.equal(stack.tier, 'unassigned');
  });

  it('returns the existing pending item when the same stack and kind is enqueued twice', (t) => {
    const db = dbWithApp(t);
    const q1 = db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'unhealthy' })!;
    const q2 = db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'duplicate' })!;
    assert.equal(q1.id, q2.id);
  });
});

describe('QuietusDB: operator API keys', () => {
  it('creates a qts_ key that verifies to its record', (t) => {
    const db = dbWithApp(t);
    const { record, rawKey } = db.createOperatorApiKey({ name: 'cli', scope: 'tags-and-tiers', allowEnvAccess: false });
    assert.ok(rawKey.startsWith('qts_'));
    assert.equal(db.verifyOperatorApiKey(rawKey)?.id, record.id);
  });

  it('no longer verifies a revoked key', (t) => {
    const db = dbWithApp(t);
    const { record, rawKey } = db.createOperatorApiKey({ name: 'cli', scope: 'tags-and-tiers', allowEnvAccess: false });
    db.revokeOperatorApiKey(record.id);
    assert.equal(db.verifyOperatorApiKey(rawKey), null);
  });
});

describe('QuietusDB: 24h circuit breaker on automatic enqueue', () => {
  const summary = 'MAJOR update 16-alpine -> 19-alpine (infisical-db)';
  function afterOneEscalatedAttempt(t: TestContext) {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-cb-dedupe-'), 'quietus.db'));
    // Default maxAttemptsPer24h is 1
    const first = db.enqueue({ stackName: 'infisical', kind: 'major-update', summary })!;
    db.recordCircuitBreakerAttempt('infisical', 'major-update');
    db.updateQueueItem(first.id, { status: 'escalated', finishedAt: new Date().toISOString() });
    return { db, first };
  }

  it('keeps a second job within 24h as deferred, and a repeat poll returns that same row (R15)', (t) => {
    const { db, first } = afterOneEscalatedAttempt(t);
    const second = db.enqueue({ stackName: 'infisical', kind: 'major-update', summary })!;
    assert.notEqual(second.id, first.id);
    assert.equal(second.status, 'deferred');
    assert.ok(second.deferredUntil, 'the deferred row carries the time it may run');
    assert.equal(db.enqueue({ stackName: 'infisical', kind: 'major-update', summary })!.id, second.id);
    assert.equal(db.listQueue(20).length, 2);
  });

  it('still creates a pending manual task within the cooldown', (t) => {
    const { db, first } = afterOneEscalatedAttempt(t);
    const manual = db.enqueue({ stackName: 'infisical', kind: 'manual-task', summary: 'Operator requested check on infisical' })!;
    assert.notEqual(manual.id, first.id);
    assert.equal(manual.status, 'pending');
    assert.equal(db.listQueue(20).length, 2);
  });
});
