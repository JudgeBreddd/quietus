/**
 * 0.3.0: why an update waits, what ends the wait, and since when. Worked out from the record each time it is asked, never
 * stored, so it cannot go stale. The page, the long-wait message and the tests all read this one function.
 */
import { holdSentence } from './recipe-hold.js';
import { findFailedUpdate } from './failed-update.js';
import { manualMoveFor } from './manual-move.js';
import type { PendingUpdate, StackRecord, UpdateWait } from './types.js';

const DAY = 86_400_000;
/** A wait is looked at again this often. */
export const RECHECK_DAYS = 7;
/** An agent that found no way searches again only after this long: each search is a long paid run. */
export const AGENT_AGAIN_DAYS = 28;
/** A wait only the owner can end is said once when it is this old. */
export const LONG_WAIT_DAYS = 14;
/** A backup that was restored in a copy counts this long (they are tried weekly). */
export const PROOF_DAYS = 35;

/** What a move's row says to a reader (moves/store.ts). */
export interface MoveFacts {
  state: string;
  note: string | null;
  createdAt: string;
  by: 'quietus' | 'agent';
  /** Its steps are known: another try needs no agent. */
  found: boolean;
  /** How often this version was moved for real and undone. */
  undone: number;
}

/** When Quietus tries this move again by itself (ms), or null: that is the owner's to say. */
export function moveAgainAt(m: MoveFacts): number | null {
  const at = Date.parse(m.createdAt);
  if (m.state === 'undone') return m.undone < 2 ? at + RECHECK_DAYS * DAY : null;
  if (m.state === 'waits') return at + (m.found || m.by === 'quietus' ? RECHECK_DAYS : AGENT_AGAIN_DAYS) * DAY;
  return null;
}

export interface WaitFacts {
  now: number;
  watchOnly: boolean;
  /** This update needs its data moved. */
  isMove: boolean;
  /** Why no move can be tried here (no rehearsal folder), or null. */
  movesOff: string | null;
  moving: boolean;
  move: MoveFacts | null;
  /** What `decideUpdateAction` says about it. */
  decision: 'ignore' | 'notify-only' | 'auto-update' | 'queue-agent' | 'move';
  /** The update window that is closed now, or null. */
  closedWindow: string | null;
  /** Why a protected app may not move yet, or null. */
  backupNot: string | null;
  link: string | null;
  /** False on a helper: agents run on the main Quietus only, so a job for one waits. */
  agents: boolean;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Null: nothing holds it, it runs at the next check. */
export function waitOf(s: StackRecord, p: PendingUpdate, f: WaitFacts): UpdateWait | null {
  const wait = (why: string, ends: string, owner = false, next: number | null = null): UpdateWait => ({ why, ends, owner, since: p.detectedAt, link: f.link, ...(next ? { next: new Date(next).toISOString() } : {}) });
  const isProtected = s.tags.includes('protected');
  if (s.hold) return wait(`The app is on hold: ${s.hold.reason}`, 'You clear the hold.', true);
  if (f.moving) return wait('Quietus is trying the move now.', 'The move ends.');
  const m = f.move;
  if (m?.state === 'check-failed') return wait(`The app was moved, and the check a day later found a problem: ${m.note ?? ''}`, 'You look at the app. The undo copy is kept.', true);
  if (m && (m.state === 'undone' || m.state === 'waits')) {
    const again = moveAgainAt(m);
    const why = m.state === 'undone' ? `The move was undone: ${m.note ?? ''}` : (m.note ?? 'The move did not pass on a copy.');
    return wait(why, again ? `Quietus tries it again after ${day(again)}, or when you press Move now.` : 'You press Move now, or a newer version comes.', !again || m.state === 'waits', again);
  }
  if (s.operatorStopped) return wait('You stopped the app.', 'You start it again.');
  if (s.tier === 'pinned') return wait('Updates are off for this app.', 'You pick another update level.');
  if (s.tier === 'unassigned') return wait('This app has no update level yet.', 'You pick one.', true);
  if (f.isMove) {
    if (f.movesOff) return wait('Its data has to be moved, and moves are off.', 'You set a rehearsal folder in Settings.', true);
    if (s.tier !== 'auto-all') return wait('Its data has to be moved, and this update level leaves that to you.', 'You press Move now, or set the app to update everything.', true);
    if (isProtected && f.backupNot) return wait(`The app is protected, and ${f.backupNot}.`, 'A backup of it is restored in a copy once. Quietus tries one a week.', true);
    if (f.watchOnly) return wait('Quietus only watches.', 'You switch acting on in Settings.');
    return f.closedWindow ? wait(`Quietus moves it in its update window (${f.closedWindow}).`, 'The window opens.') : null;
  }
  const manual = manualMoveFor(s, p.serviceName, p.newTag);
  if (manual) return wait(`Something has to be moved first: ${manual.manualMove ?? manual.message}`, 'You move it, or a newer version comes.', true);
  const failed = findFailedUpdate(s, { serviceName: p.serviceName, tag: p.newTag, digest: p.digest });
  if (failed) {
    const retry = failed.retryAt ? Date.parse(failed.retryAt) : 0;
    return retry
      ? wait(`The download failed: ${failed.message}`, retry > f.now ? 'Quietus downloads it again.' : 'The next check.', false, retry)
      : wait(`It was tried and put back: ${failed.message}`, 'A newer version comes, or you press Update now.', true);
  }
  if (p.recipeHold) return wait(holdSentence(p.recipeHold.reason, p.recipeHold.wayOut), 'What the line above says.', true);
  if (p.heldReason) return wait(p.heldReason, 'The next check reads the version again.');
  if (isProtected && (s.tier !== 'auto-minor' || f.decision !== 'auto-update')) {
    const why = s.tier !== 'auto-minor' ? 'The app is protected: Quietus updates it only when you say so.' : p.semverDiff === 'unknown' ? 'Nothing says how big the step is, and the app is protected.' : 'It is a big step, and the app is protected.';
    return wait(why, 'You press Update now and type its name.', true);
  }
  if (f.decision === 'queue-agent') return wait(p.newTag === p.currentTag ? `A new build of ${p.newTag} is out, and that name does not say what changed.` : p.semverDiff === 'unknown' ? 'The version name does not say how big the step is.' : s.tier === 'agent-only' ? 'An agent does the updates of this app.' : 'It is a big step for this update level.', f.agents ? 'The agent finishes its job, or you press Update now.' : 'You press Update now. Agents do not run on this machine yet.', true);
  if (f.watchOnly) return wait('Quietus only watches.', 'You switch acting on in Settings.');
  if (f.closedWindow) return wait(`It runs in its update window (${f.closedWindow}).`, 'The window opens.');
  return null;
}

/** True once, when a wait only the owner can end has lasted this long. The caller keeps what it said. */
export const isLongWait = (w: UpdateWait, now: number): boolean => w.owner && now - Date.parse(w.since) >= LONG_WAIT_DAYS * DAY;
