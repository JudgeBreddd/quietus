import { Hono } from 'hono';
import type { HelperPlace } from '../../shared/machine-levels.js';
import type { BackupManager } from '../backups.js';
import { type DockerApi, RemovalUnsureError } from '../docker.js';
import type { OperationLockManager } from '../locks.js';

/** How long nothing new starts on a helper that is being removed. If it is still there after that, it works on. */
export const LEAVE_PAUSE_MS = 90_000;
/** When the removal has ended, whatever came of it. A stop sent just before still has its 15 seconds within the pause. */
export const LEAVE_END_MS = 75_000;

interface OwnDeps {
  docker: Pick<DockerApi, 'ownPlace' | 'startOwnRemoval'>;
  locks: Pick<OperationLockManager, 'running' | 'heldStacks' | 'pause' | 'paused'>;
  backups: Pick<BackupManager, 'working' | 'pause'>;
}

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What the main Quietus may ask about the helper itself. Only a helper has these addresses. */
export function ownRoutes(d: OwnDeps): Hono {
  const r = new Hono();

  r.get('/helper', async (c) => {
    try {
      const place: HelperPlace = await d.docker.ownPlace();
      return c.json(place);
    } catch (e) {
      return c.json({ error: 'helper-unknown', message: words(e) }, 409);
    }
  });

  /** Takes nothing from the request: what goes is the container this process runs in. */
  r.post('/helper/leave', async (c) => {
    const paused = d.locks.paused();
    if (paused === 'updated') return c.json({ error: 'helper-busy', message: 'This helper is being updated now. Wait a few minutes, then try again. Nothing was removed.' }, 409);
    if (paused) return c.json({ error: 'helper-leaving', message: 'A removal of this helper was started just now. If it is still there in a minute and a half, it works on, and you can try again.' }, 409);
    if (d.locks.running() > 0 || d.backups.working) {
      const on = d.locks.heldStacks();
      return c.json({ error: 'helper-busy', message: `Quietus is working there now${on.length ? ` (${on.join(', ')})` : ''}. Wait until that is done, then try again. Nothing was removed.` }, 409);
    }
    // Before anything waits: no update, backup or restore may start between this answer and the end.
    d.locks.pause(LEAVE_PAUSE_MS);
    d.backups.pause(LEAVE_PAUSE_MS);
    try {
      const place: HelperPlace = await d.docker.startOwnRemoval(Date.now() + LEAVE_END_MS);
      return c.json(place);
    } catch (e) {
      // It may still come: the pause stays, and ends by itself.
      if (e instanceof RemovalUnsureError)
        return c.json({ error: 'helper-unsure', message: `The helper may still go: ${words(e)}. If it is still there in a minute and a half, it works on, and you can try again.` }, 409);
      d.locks.pause(0);
      d.backups.pause(0);
      return c.json({ error: 'helper-stays', message: `The helper could not start its removal: ${words(e)}` }, 409);
    }
  });
  return r;
}
