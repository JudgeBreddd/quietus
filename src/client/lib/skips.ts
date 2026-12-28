import type { SkippedUpdate, StackRecord } from '@shared/types';

/** The browser's own calendar day, as YYYY-MM-DD. */
export function localDay(d: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The skips that hide an update now. */
export function activeSkips(stack: Pick<StackRecord, 'skippedUpdates'>): SkippedUpdate[] {
  return (stack.skippedUpdates ?? []).filter((s) => !s.ended);
}

/** What was skipped: the version behind the tag when the registry named it, else the tag. */
export function skippedVersion(s: SkippedUpdate): string {
  return s.version ?? s.update.newTag;
}

export function reviewDue(s: SkippedUpdate): boolean {
  return s.reviewOn <= localDay(new Date());
}

/** The newest skip of this service, still active or not: its reason belongs beside whatever update comes next. */
export function lastSkip(stack: Pick<StackRecord, 'skippedUpdates'>, serviceName: string): SkippedUpdate | undefined {
  return (stack.skippedUpdates ?? []).filter((s) => s.update.serviceName === serviceName).sort((a, b) => b.skippedAt.localeCompare(a.skippedAt))[0];
}
