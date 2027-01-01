import type { PendingUpdate, StackRecord, UpdateMark } from '@shared/types';

/** 0.3.1: the label of a waiting update, in the words and colour of the lists. What it is, the server says (`mark`). */
export const MARKS: Record<UpdateMark['kind'], { label: string; variant: 'warning' | 'info' | 'secondary' }> = {
  major: { label: 'Major', variant: 'warning' },
  choice: { label: 'Your choice', variant: 'info' },
  itself: { label: 'Installs by itself', variant: 'secondary' },
};
const ORDER: UpdateMark['kind'][] = ['major', 'choice', 'itself'];

/** The waiting updates of an app, the biggest first; equal ones keep their order. */
export function bySize(s: Pick<StackRecord, 'pendingUpdate' | 'pendingUpdates'>): PendingUpdate[] {
  const all = s.pendingUpdates ?? (s.pendingUpdate ? [s.pendingUpdate] : []);
  const rank = (p: PendingUpdate): number => ORDER.indexOf(p.mark?.kind ?? 'choice');
  return [...all].sort((a, b) => rank(a) - rank(b));
}

/** The line under the label: when it goes in, for one that goes in without a click. */
export function markWhen(m: UpdateMark | undefined): string | null {
  if (!m?.byItself) return null;
  const at = m.window ? `in its window, ${m.window}` : 'at the next check';
  return m.kind === 'major' ? `By itself ${at}` : at.charAt(0).toUpperCase() + at.slice(1);
}
