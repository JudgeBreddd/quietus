import { digestTick } from './digest.js';
import type { BackupManager } from './backups.js';
import type { QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import type { OperationLockManager } from './locks.js';
import type { HealthMonitor } from './monitor.js';
import type { WorkQueueWorker } from './queue.js';
import type { DockerRun } from './rehearsal/helper.js';
import { LOCK_KEY, checkRehearsalDir, defaultSelfImage } from './rehearsal/runner.js';
import { RehearsalStore } from './rehearsal/store.js';
import { bootSweep } from './rehearsal/sweep.js';
import { instanceId, sandboxDataDir } from './sandbox.js';
import type { StackUpdater } from './updater.js';

export interface BackgroundDeps {
  stacksDir: string;
  /** Update-window scheduler tick; unset = the scheduler's own 15 minutes. */
  windowTickMs?: number;
  db: QuietusDB;
  docker: Pick<DockerApi, 'removeRestoreHelpers'>;
  locks: OperationLockManager;
  monitor: Pick<HealthMonitor, 'start'>;
  worker: Pick<WorkQueueWorker, 'recoverAfterRestart' | 'start'>;
  /** This Quietus works for a main one (QUIETUS_JOIN). */
  helper?: boolean;
  backups: Pick<BackupManager, 'startScheduler'>;
  updater: Pick<StackUpdater, 'startWindowScheduler'>;
  /** The docker CLI of the rehearsal sweep. */
  run: DockerRun;
  /** Tells the open pages that something changed. */
  changed: () => void;
  refreshStatsCache: () => Promise<unknown>;
  syncWud: () => Promise<unknown>;
  checkFloatingTags: () => Promise<unknown>;
  /** One automatic update briefing, when the owner switched them on and one is due. */
  briefingTick: () => Promise<unknown>;
  /** Settles when every app whose move was cut off is whole again (index.ts): the sweep would remove the helpers it uses. */
  movesWhole: Promise<unknown>;
  /** 0.3.0: the moves that are due, in each stack's update window. */
  moveTick: () => Promise<unknown>;
  /** 0.3.0: the look a day after a move, and undo copies past their time. */
  moveDaily: () => Promise<unknown>;
  /** A main Quietus only: asks each connected machine for its apps, so that what is shown of one that goes off is fresh. */
  machineTick?: () => Promise<unknown>;
}

/**
 * Reads QUIETUS_SCHEDULERS: true for `off`, false for unset, empty or `on`. Any other value throws. index.ts calls it
 * before anything else, so a typo stops the start before any boot work.
 */
export function schedulersOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.QUIETUS_SCHEDULERS ?? '').trim().toLowerCase();
  if (flag === 'off') return true;
  if (flag !== '' && flag !== 'on') throw new Error(`QUIETUS_SCHEDULERS is "${flag}": only "off" and "on" (the default) are known; not starting on a guess`);
  return false;
}

/**
 * Everything Quietus does without being asked: the startup jobs that remove containers, volumes or networks, and
 * every timer (index.ts starts none itself; test/schedulers-off.test.ts holds it to that).
 *
 * P15-0: `QUIETUS_SCHEDULERS=off` starts none of it, so a second Quietus pointed at a real stacks folder acts only
 * when a request names a stack. Off means: no leftover helpers removed (a helper an older version made has no owner
 * label, and could be the running restore of another Quietus: only a default install removes those, as it always
 * did), no rehearsal or sandbox startup sweep, no health monitor (its discovery sync and its Docker event listener go with it: the stack list changes only on
 * POST /stacks/sync), no queue worker (a queued agent job stays pending), no backup or update-window scheduler, no
 * WUD sync, no floating-tag check, no stats refresh, no weekly digest, no update briefing, no move of an app's data. Unset, empty or `on`: all of it, as before (`off` is what
 * `schedulersOff` read).
 */
export async function startBackground(d: BackgroundDeps, off: boolean): Promise<void> {
  if (off) {
    console.log('[quietus] QUIETUS_SCHEDULERS=off: no startup sweep, health monitor, queue worker, backup or update scheduler, WUD sync, floating-tag check, stats refresh or weekly summary; Quietus acts only on a request');
    return;
  }
  const owner = instanceId(sandboxDataDir());

  // R05: a helper a crash or restart left behind is removed: this Quietus's own, and one without an owner label.
  void d.docker.removeRestoreHelpers(owner).then(
    (n) => n && console.warn(`[quietus] removed ${n} leftover restore helper container(s)`),
    (err: unknown) => console.warn(`[quietus] could not look for leftover restore helpers: ${err instanceof Error ? err.message : String(err)}`),
  );
  // Rehearsal startup sweep (spec § a11): labelled leftovers of a run this process no longer has.
  void (async () => {
    await d.movesWhole;
    const store = new RehearsalStore(d.db.sqlite);
    const image = await defaultSelfImage(d.run).catch(() => '');
    const current = d.db.getSettings().rehearsalDir ?? '';
    const bad = current ? await checkRehearsalDir(current, d.stacksDir) : null;
    if (bad) console.warn(`[quietus] rehearsals: ${bad}`);
    // Under the rehearsal lock: a rehearsal started in the first seconds is never swept from under it.
    await d.locks.withGlobalLock(LOCK_KEY, 'rehearsal startup sweep', async () => {
      const before = d.db.previousRehearsalDirs();
      const left = await bootSweep({ run: d.run, image, owner, markUnfinished: () => store.markUnfinished(), checkDir: (dir) => checkRehearsalDir(dir, d.stacksDir) }, current, before, (m) => console.warn(`[quietus] ${m}`));
      // Keep a dir a settings change added while this ran.
      d.db.setPreviousRehearsalDirs([...left, ...d.db.previousRehearsalDirs().filter((x) => !before.includes(x))]);
    });
  })().catch((e: Error) => console.warn(`[quietus] rehearsal sweep: ${e.message}`));
  d.monitor.start();
  await d.worker.recoverAfterRestart();
  // Agents run on the main Quietus only, so a helper's jobs wait in its queue.
  if (!d.helper) d.worker.start();
  d.backups.startScheduler(d.changed);
  d.updater.startWindowScheduler(d.changed, d.windowTickMs);
  setTimeout(() => void d.refreshStatsCache(), 4_000);
  setInterval(() => void d.refreshStatsCache(), 60_000);
  setTimeout(() => void d.syncWud().catch(() => undefined), 10_000);
  setInterval(() => void d.syncWud().catch(() => undefined), 15 * 60_000);
  // C03: floating tags against their registries, hourly (HEAD requests; Docker Hub does not count them as pulls).
  setTimeout(() => void d.checkFloatingTags().catch(() => undefined), 30_000);
  setInterval(() => void d.checkFloatingTags().catch(() => undefined), 60 * 60_000);
  const moved = (p: Promise<unknown>) => void p.catch((e: Error) => console.warn(`[quietus] moves: ${e.message}`));
  setInterval(() => moved(d.moveTick()), d.windowTickMs ?? 15 * 60_000);
  setInterval(() => moved(d.moveDaily()), 60 * 60_000);
  setInterval(() => void d.briefingTick().catch((e: Error) => console.warn(`[quietus] update briefing: ${e.message}`)), 60 * 60_000);
  const { machineTick } = d;
  if (machineTick) setInterval(() => void machineTick().catch((e: Error) => console.warn(`[quietus] machines: ${e.message}`)), 60_000);
  // U05: the weekly digest, when it is switched on and due.
  setInterval(() => void digestTick(d.db).catch((e: Error) => console.warn(`[quietus] weekly summary: ${e.message}`)), 60 * 60_000);
}
