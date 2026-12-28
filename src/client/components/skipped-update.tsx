import type { ReactNode } from 'react';
import type { SkippedUpdate } from '@shared/types';
import { Badge } from '@/components/badge';
import { reviewDue, skippedVersion } from '@/lib/skips';

/** One skipped update: what, why, and when to look again. The stack's page and the Overview list both use it. */
export function SkippedUpdateRow({ skip, stackName, children }: { skip: SkippedUpdate; stackName?: string; children?: ReactNode }) {
  return (
    <div data-testid="skipped-update" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
      <div className="min-w-0 flex-1 basis-48">
        <div className="font-medium">{stackName && stackName !== skip.update.serviceName ? `${stackName} · ${skip.update.serviceName}` : skip.update.serviceName}</div>
        <div className="break-all text-muted-foreground">
          {skip.update.currentTag} → {skippedVersion(skip)}
        </div>
        <div className="break-words">Why: {skip.reason}</div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {reviewDue(skip) ? <Badge variant="warning">review due since {skip.reviewOn}</Badge> : <span className="text-muted-foreground">review on {skip.reviewOn}</span>}
        {children}
      </div>
    </div>
  );
}
