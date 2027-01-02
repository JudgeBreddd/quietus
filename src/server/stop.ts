import type { OperationLockManager } from './locks.js';

/** How long work on an app may go on after Docker asks Quietus to stop: inside Docker's own 10 seconds. */
export const STOP_WAIT_MS = 8_000;

export interface StopDeps {
  locks: Pick<OperationLockManager, 'refuseNew' | 'running'>;
  /** Stops what starts work by itself: the queue and the schedulers. */
  quiet: () => void;
  /** Work that takes no lock (a scheduled backup). */
  busy?: () => boolean;
  exit: () => void;
  waitMs?: number;
}

/**
 * Docker asks (SIGTERM) and Quietus goes: at once when nothing runs, else when the running work ends, at the latest
 * after `waitMs`. Nothing is saved here, because Docker may not wait: an update writes "cut off" in the database
 * before it starts (updater.ts), and the next start reads it.
 */
export function stopper(d: StopDeps): () => void {
  let asked = false;
  return () => {
    if (asked) return;
    asked = true;
    d.locks.refuseNew();
    d.quiet();
    const free = () => d.locks.running() === 0 && !d.busy?.();
    if (free()) return d.exit();
    console.log('[quietus] asked to stop: waiting for the running work, a few seconds at most');
    const until = Date.now() + (d.waitMs ?? STOP_WAIT_MS);
    const look = setInterval(() => {
      if (!free() && Date.now() < until) return;
      clearInterval(look);
      d.exit();
    }, 100);
  };
}
