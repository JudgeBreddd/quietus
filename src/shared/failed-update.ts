import type { FailedUpdate, StackHold, StackRecord } from './types.js';

/** One service's update to one tag, and the image digest behind it when a watcher sent one. */
export interface UpdateTarget {
  serviceName: string;
  tag: string;
  digest?: string | undefined;
}

/**
 * The failed-update record (R02) for this service and tag, if any. When both sides know the digest, a different
 * digest is a new image under the same (floating) tag and does not match. A record without a digest matches only a
 * target without one; a target without a digest matches a record of that tag whatever its digest.
 */
export function findFailedUpdate(stack: Pick<StackRecord, 'failedUpdates'>, target: UpdateTarget): FailedUpdate | undefined {
  return (stack.failedUpdates ?? []).find(
    (f) => f.serviceName === target.serviceName && f.tag === target.tag && (f.digest ? !target.digest || f.digest === target.digest : !target.digest),
  );
}

/** The message of an update cut off by a Quietus stop: written before the update starts, replaced when it ends. */
export const INTERRUPTED = 'interrupted';
/** The same record once a boot has queued it for review, so the next boot does not queue it again. */
export const INTERRUPTED_REPORTED = 'interrupted: Quietus stopped during this update; queued for review at the next start';

export function wasInterrupted(f: FailedUpdate): boolean {
  return f.message === INTERRUPTED || f.message === INTERRUPTED_REPORTED;
}

/** True when this service already failed an update to this tag (R02): watchers and the scheduler leave it alone. */
export function isFailedUpdate(stack: Pick<StackRecord, 'failedUpdates'>, target: UpdateTarget): boolean {
  return findFailedUpdate(stack, target) !== undefined;
}

/** The plain reason every start and update path gives while a stack is held after a failed rollback or restore (R05). */
export function heldMessage(stackName: string, hold: StackHold): string {
  return `${stackName} is on hold since ${hold.since} because a rollback or restore failed (${hold.reason}). Nothing updates or starts it until an operator clears the hold on the stack.`;
}
