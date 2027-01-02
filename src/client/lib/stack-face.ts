import type { PendingUpdate, StackRecord } from '@shared/types';
import { activityLine, getStackStatus, isProtected, issueContainers, updateChoices } from '@/views/stacks/shared';
import { waitsForApproval } from '@/lib/rehearsal';

/**
 * 0.3.0: how an app is doing in one sentence, and the one button that fits. The first state that applies wins. The stack
 * page shows it on top; the home page uses the same words.
 */
export type FaceState = 'working' | 'hold' | 'loose' | 'stopped' | 'unhealthy' | 'crashed' | 'asleep' | 'update' | 'healthy';
export type MainAction = 'clear-hold' | 'start' | 'restart' | 'wake' | 'update' | 'backup';

export interface StackFace {
  state: FaceState;
  tone: 'ok' | 'info' | 'warn' | 'danger';
  says: string;
  /** What to know before pressing, or why it waits. */
  more?: string;
  main: { action: MainAction; label: string } | null;
  /** The update the main button is about. */
  update?: PendingUpdate;
}

const names = (list: string[]): string => (list.length < 3 ? list.join(' and ') : `${list.slice(0, 2).join(', ')} and ${list.length - 2} more`);

/** What the button of a waiting update says; null when no button can install it. */
export function updateLabel(s: StackRecord, p: PendingUpdate, agents = true): string | null {
  const c = updateChoices(s, p, agents);
  if (p.heldReason) return null;
  if (waitsForApproval(p)) return 'Review and approve';
  if (c.move) return 'Move now';
  if (c.agent) return 'Let the agent do it';
  return c.now ? 'Update now' : null;
}

export function stackFace(s: StackRecord, agents = true): StackFace {
  if (s.activity) return { state: 'working', tone: 'info', says: activityLine(s), main: null };
  if (s.hold) return { state: 'hold', tone: 'danger', says: 'On hold: an update went wrong, and Quietus could not put everything back.', more: s.hold.reason, main: { action: 'clear-hold', label: 'I checked it, start it again' } };
  const status = getStackStatus(s);
  if (status === 'loose') return { state: 'loose', tone: 'info', says: 'This app was started outside a compose file. Quietus shows it, but does not manage it.', main: null };
  if (status === 'down') {
    return s.containers.length
      ? { state: 'stopped', tone: 'warn', says: 'You stopped this app.', more: 'It stays off until you start it. Its data is safe.', main: { action: 'start', label: 'Start' } }
      : { state: 'stopped', tone: 'warn', says: 'This app is not set up on the server right now.', more: 'Its settings files are here; Start makes it again.', main: { action: 'start', label: 'Start' } };
  }
  const bad = issueContainers(s);
  const crashed = bad.filter((c) => c.state !== 'running');
  const why = bad.map((c) => c.diagnosis).find(Boolean);
  // An app of one part is the app; its part's name says nothing new.
  const who = (list: typeof bad): string => (s.containers.length === 1 ? 'The app' : names(list.map((c) => c.name)));
  if (crashed.length) return { state: 'crashed', tone: 'danger', says: `${who(crashed)} stopped, and nobody asked for it.`, ...(why ? { more: why } : {}), main: { action: 'start', label: 'Start' } };
  if (bad.length) return { state: 'unhealthy', tone: 'danger', says: `${who(bad)} ${bad.length > 1 ? 'run, but fail their' : 'runs, but fails its'} health check.`, ...(why ? { more: why } : {}), main: { action: 'restart', label: 'Restart' } };

  const asleep = s.containers.some((c) => c.health === 'sleeping');
  const pending = s.pendingUpdates ?? (s.pendingUpdate ? [s.pendingUpdate] : []);
  // The one a button can install goes first.
  const p = pending.find((x) => updateLabel(s, x, agents)) ?? pending[0];
  if (p) {
    const label = updateLabel(s, p, agents);
    const what = p.newTag === p.currentTag ? `a new build of ${p.newTag}` : `${p.currentTag} to ${p.newTag}`;
    const rest = pending.length > 1 ? ` ${pending.length - 1} more below.` : '';
    return {
      state: 'update', tone: 'info', update: p,
      says: `${asleep ? 'Asleep' : 'Running well'}. An update is ready for ${p.serviceName}: ${what}.${rest}`,
      more: p.wait ? `${p.wait.why} ${p.wait.ends}` : `Quietus installs it by itself at its next check.${isProtected(s) ? ' You type the name of the app first.' : ''}`,
      main: label ? { action: 'update', label } : { action: 'backup', label: 'Back up now' },
    };
  }
  if (asleep) return { state: 'asleep', tone: 'ok', says: 'Asleep, to save memory. It wakes up when someone opens it.', main: { action: 'wake', label: 'Wake it up' } };
  return { state: 'healthy', tone: 'ok', says: 'Running well. Nothing to do.', main: { action: 'backup', label: 'Back up now' } };
}
