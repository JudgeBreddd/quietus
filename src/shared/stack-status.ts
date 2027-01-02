import type { PendingUpdate, UpdateMark } from './types.js';

// How an app is doing, by the one rule the lists, the home page and the main Quietus's list of other machines all use.

/** 'loose' = a container that is not part of a compose stack; Quietus does not manage it, so it is never counted as a stack needing attention. */
export type StackStatus = 'ok' | 'issue' | 'down' | 'loose';

/** What the rule reads of a container, and of a stack: a whole StackRecord fits, and so does the part a main Quietus keeps. */
export interface ContainerFacts {
  name: string;
  state: string;
  health: string;
  exitCode?: number | null;
}
export interface StackFacts<C extends ContainerFacts = ContainerFacts> {
  composeFile: string | null;
  containers: C[];
  hold?: object | null;
  operatorStopped?: Record<string, string>;
  activity?: { stopped?: string[] };
}

/** 0.2.2: down because Quietus itself stopped it for the backup of an update that runs now. */
export const stoppedForBackup = (s: Pick<StackFacts, 'activity'>, c: { name: string; state: string }) => c.state !== 'running' && Boolean(s.activity?.stopped?.includes(c.name));

/** The containers of a stack that are not running cleanly: not stopped by the owner, not by Quietus for a backup, not asleep, not a clean exit, not a healthy runner. */
export const issueContainers = <C extends ContainerFacts>(s: StackFacts<C>): C[] =>
  s.containers.filter(
    (c) =>
      !s.operatorStopped?.[c.name] &&
      !stoppedForBackup(s, c) &&
      c.health !== 'sleeping' &&
      !(c.state === 'exited' && c.exitCode === 0) &&
      !(c.state === 'running' && c.health !== 'unhealthy'),
  );

export const getStackStatus = (s: StackFacts): StackStatus => {
  // R05: a held stack is never "ok", even with every container cleanly stopped. The row's "on hold" badge says so for a
  // loose container too, so it is counted as an issue and not as loose (p17 carry a).
  if (s.hold) return 'issue';
  if (s.composeFile === null) return 'loose';
  // R11: a container the owner stopped is not an issue; every container stopped by the owner is down.
  if (s.containers.length === 0 || s.containers.every((c) => s.operatorStopped?.[c.name])) return 'down';
  return issueContainers(s).length === 0 ? 'ok' : 'issue';
};

const ORDER: UpdateMark['kind'][] = ['major', 'choice', 'itself'];
type Marked = { mark?: Pick<UpdateMark, 'kind'> };

/** The waiting updates of an app, the biggest first; equal ones keep their order. */
export function bySize<P extends Marked = PendingUpdate>(s: { pendingUpdate: P | null; pendingUpdates?: P[] }): P[] {
  const all = s.pendingUpdates ?? (s.pendingUpdate ? [s.pendingUpdate] : []);
  const rank = (p: P): number => ORDER.indexOf(p.mark?.kind ?? 'choice');
  return [...all].sort((a, b) => rank(a) - rank(b));
}
