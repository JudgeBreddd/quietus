import { manualMoveFor } from './manual-move.js';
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

/**
 * 0.2.2: the update running on this stack now, if one is. Its record says 'interrupted' from the start; it is running, not
 * cut off, when the operation that holds the stack began before the record was written.
 */
export function runningUpdate(stack: Pick<StackRecord, 'failedUpdates' | 'activity'>): FailedUpdate | undefined {
  const since = stack.activity?.startedAt;
  return since ? stack.failedUpdates?.find((f) => f.message === INTERRUPTED && f.failedAt >= since) : undefined;
}

/**
 * True when this service already failed an update to this tag (R02): watchers and the scheduler leave it alone. A
 * download that failed for a passing reason blocks only until its retry time. One that needs a manual move blocks the
 * newer versions as well.
 */
export function isFailedUpdate(stack: Pick<StackRecord, 'failedUpdates'> & Partial<Pick<StackRecord, 'containers'>>, target: UpdateTarget, now = Date.now()): boolean {
  if (manualMoveFor(stack, target.serviceName, target.tag)) return true;
  const f = findFailedUpdate(stack, target);
  return f !== undefined && !(f.retryAt && Date.parse(f.retryAt) <= now);
}

/** Hours to wait after each failed download; when they are used up, the failure is final like any other. */
export const DOWNLOAD_RETRY_HOURS = [1, 4, 12, 24];

const PASSING =
  /too ?many ?requests|rate limit|\b429\b|\b50[0234]\b|internal server error|bad gateway|service unavailable|time-?d? ?out|deadline exceeded|connection (?:was )?(?:reset|refused|closed)|no such host|name resolution|server misbehaving|network is unreachable|no route to host|\bEOF\b/i;

/** Whether a failed `docker pull` may work later (a rate limit, a timeout, a registry that is down), not a missing or refused image. */
export function isPassingDownloadError(message: string, ref: string): boolean {
  return PASSING.test(message.replaceAll(ref, ''));
}

/** The plain reason every start and update path gives while a stack is held after a failed rollback or restore (R05). */
export function heldMessage(stackName: string, hold: StackHold): string {
  return `${stackName} is on hold since ${hold.since} because a rollback or restore failed (${hold.reason}). Nothing updates or starts it until an operator clears the hold on the stack.`;
}
