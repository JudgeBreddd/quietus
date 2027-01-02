import type { UpdateMark } from '@shared/types';

/** 0.3.1: the label of a waiting update, in the words and colour of the lists. What it is, the server says (`mark`). */
export const MARKS: Record<UpdateMark['kind'], { label: string; variant: 'warning' | 'info' | 'secondary' }> = {
  major: { label: 'Major', variant: 'warning' },
  choice: { label: 'Your choice', variant: 'info' },
  itself: { label: 'Installs by itself', variant: 'secondary' },
};
export { bySize } from '@shared/stack-status';

/** The line under the label: when it goes in, for one that goes in without a click. */
export function markWhen(m: UpdateMark | undefined): string | null {
  if (!m?.byItself) return null;
  const at = m.window ? `in its window, ${m.window}` : 'at the next check';
  return m.kind === 'major' ? `By itself ${at}` : at.charAt(0).toUpperCase() + at.slice(1);
}
