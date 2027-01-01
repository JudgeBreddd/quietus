import type { PendingUpdate } from '@shared/types';
import { Badge } from '@/components/badge';
import { MARKS } from '@/lib/update-mark';

/** Major, Installs by itself or Your choice; the reason on hover. */
export function UpdateMarkBadge({ update }: { update: PendingUpdate }) {
  const { label, variant } = MARKS[update.mark?.kind ?? 'choice'];
  return (
    <Badge variant={variant} className="px-1.5 text-[0.6875rem]" title={update.wait ? `${update.wait.why} ${update.wait.ends}` : undefined}>
      {label}
    </Badge>
  );
}
