/**
 * Lightweight in-process concurrency locks and short-TTL Idempotency-Key deduplication.
 * Prevents double-clicks, slow-network retries, duplicate watcher webhooks, and
 * overlapping UI/API/agent operations from racing on the same stack or host resource.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export class OperationConflictError extends Error {
  readonly status = 409 as const;
  constructor(
    public readonly target: string,
    public readonly activeOp: string,
  ) {
    super(`Operation "${activeOp}" is already in progress for ${target}. Wait for it to finish and try again.`);
    this.name = 'OperationConflictError';
  }
}

interface StackHold {
  op: string;
  startedAt: number;
}

export class OperationLockManager {
  private readonly stackLocks = new Map<string, StackHold>();
  private readonly globalLocks = new Map<string, { op: string; startedAt: number }>();
  /** The stack holds the current async call chain took (withStackLock), so a held lock is not taken again (no self-409). */
  private readonly held = new AsyncLocalStorage<ReadonlySet<StackHold>>();

  isStackLocked(stackName: string): string | null {
    return this.stackLocks.get(stackName)?.op ?? null;
  }

  /** Every stack with an operation running now (an update holds its lock through its health wait and rollback). */
  heldStacks(): string[] {
    return [...this.stackLocks.keys()];
  }

  isGlobalLocked(opKey: string): string | null {
    return this.globalLocks.get(opKey)?.op ?? null;
  }

  /**
   * Not re-entrant on purpose: a second taker of a held stack gets OperationConflictError (409), never a wait. A
   * caller that may already hold it uses withStackLockHeld.
   */
  async withStackLock<T>(stackName: string, op: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.stackLocks.get(stackName);
    if (existing) {
      throw new OperationConflictError(`stack "${stackName}"`, existing.op);
    }
    const hold: StackHold = { op, startedAt: Date.now() };
    this.stackLocks.set(stackName, hold);
    try {
      return await this.held.run(new Set([...(this.held.getStore() ?? []), hold]), fn);
    } finally {
      this.stackLocks.delete(stackName);
    }
  }

  /** True when this async call chain took the stack's lock and still holds it (a promise left running after release says false). */
  holdsStackLock(stackName: string): boolean {
    const hold = this.stackLocks.get(stackName);
    return !!hold && !!this.held.getStore()?.has(hold);
  }

  /**
   * C01-ui P2: runs fn under the stack's lock: the lock this call chain already holds, else a new one (busy:
   * OperationConflictError). DockerClient.composeUp and composeCleanOrphans run through here, so every `up` of a stack
   * is serialised with updates, rollbacks, restores and the other lifecycle routes.
   */
  async withStackLockHeld<T>(stackName: string, op: string, fn: () => Promise<T>): Promise<T> {
    return this.holdsStackLock(stackName) ? await fn() : await this.withStackLock(stackName, op, fn);
  }

  async withGlobalLock<T>(opKey: string, opLabel: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.globalLocks.get(opKey);
    if (existing) {
      throw new OperationConflictError('host', existing.op);
    }
    this.globalLocks.set(opKey, { op: opLabel, startedAt: Date.now() });
    try {
      return await fn();
    } finally {
      this.globalLocks.delete(opKey);
    }
  }
}

interface CachedResponse<T> {
  expiresAt: number;
  value: T;
}

/**
 * 60-second in-memory Idempotency-Key cache that coalesces BOTH concurrent in-flight
 * retries and sequential retries within the TTL window so non-idempotent POST creates
 * execute at most once per key.
 */
export class IdempotencyCache {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly completed = new Map<string, CachedResponse<unknown>>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly maxEntries = 500,
  ) {}

  async run<T>(scopeKey: string, idempotencyKey: string | undefined, fn: () => Promise<T> | T): Promise<T> {
    const rawKey = idempotencyKey?.trim();
    if (!rawKey) return await fn();

    const fullKey = `${scopeKey}:${rawKey}`;
    const now = Date.now();

    const hit = this.completed.get(fullKey);
    if (hit && hit.expiresAt > now) {
      return hit.value as T;
    }
    if (hit) this.completed.delete(fullKey);

    const active = this.inFlight.get(fullKey);
    if (active) {
      return (await active) as T;
    }

    const promise = Promise.resolve()
      .then(() => fn())
      .then((value) => {
        this.prune(now);
        this.completed.set(fullKey, { expiresAt: Date.now() + this.ttlMs, value });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(fullKey);
      });

    this.inFlight.set(fullKey, promise);
    return await promise;
  }

  private prune(now: number): void {
    for (const [k, v] of this.completed.entries()) {
      if (v.expiresAt <= now) this.completed.delete(k);
    }
    while (this.completed.size >= this.maxEntries) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }
}
