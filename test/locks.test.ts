import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdempotencyCache, OperationConflictError, OperationLockManager } from '../src/server/locks.js';

const is409 = (err: unknown) => err instanceof OperationConflictError && err.status === 409;

/** A lock manager holding an `update` lock on `immich` until `release()` is called. */
function heldImmich() {
  const locks = new OperationLockManager();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const first = locks.withStackLock('immich', 'update', async () => {
    await gate;
    return 'done-immich';
  });
  return { locks, release, first };
}

describe('OperationLockManager', () => {
  it('refuses an overlapping operation on the same stack with 409', async () => {
    const { locks, release, first } = heldImmich();
    assert.equal(locks.isStackLocked('immich'), 'update');
    await assert.rejects(() => locks.withStackLock('immich', 'backup', async () => 'should-not-run'), is409);
    release();
    await first;
  });

  it('runs an operation on another stack while one stack is locked', async () => {
    const { locks, release, first } = heldImmich();
    assert.equal(await locks.withStackLock('vaultwarden', 'backup', async () => 'done-vw'), 'done-vw');
    release();
    await first;
  });

  it('releases the stack lock when the operation finishes', async () => {
    const { locks, release, first } = heldImmich();
    release();
    assert.equal(await first, 'done-immich');
    assert.equal(locks.isStackLocked('immich'), null);
    assert.equal(await locks.withStackLock('immich', 'backup', async () => 'ok-again'), 'ok-again');
  });

  it('refuses an overlapping global host operation with 409', async () => {
    const locks = new OperationLockManager();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const p1 = locks.withGlobalLock('prune-dangling', 'prune-dangling', async () => {
      await gate;
      return 'pruned';
    });
    await assert.rejects(() => locks.withGlobalLock('prune-dangling', 'prune-dangling', async () => 'dup'), is409);
    release();
    assert.equal(await p1, 'pruned');
  });
});

describe('IdempotencyCache', () => {
  /** A cache whose `run(key)` counts how many times the create body really ran. */
  function counter() {
    const cache = new IdempotencyCache(60_000);
    let calls = 0;
    const run = (key: string, delayMs = 0) =>
      cache.run('POST:/operator-keys', key, async () => {
        calls += 1;
        const n = calls;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        return { id: `created-${n}` };
      });
    return { run, calls: () => calls };
  }

  it('runs two concurrent requests with the same key once and gives both the result', async () => {
    const c = counter();
    const [a, b] = await Promise.all([c.run('key-123', 20), c.run('key-123')]);
    assert.equal(c.calls(), 1);
    assert.deepEqual(a, { id: 'created-1' });
    assert.deepEqual(b, { id: 'created-1' });
  });

  it('returns the cached result to a retry within the TTL without running again', async () => {
    const c = counter();
    await c.run('key-123');
    const again = await c.run('key-123');
    assert.equal(c.calls(), 1);
    assert.deepEqual(again, { id: 'created-1' });
  });

  it('runs a request with a different key', async () => {
    const c = counter();
    await c.run('key-123');
    const d = await c.run('key-456');
    assert.equal(c.calls(), 2);
    assert.deepEqual(d, { id: 'created-2' });
  });
});
