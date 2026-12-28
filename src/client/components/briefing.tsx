import type { Briefing, PendingUpdate, StackRecord } from '@shared/types';
import { Badge } from '@/components/badge';
import { formatRelative } from '@/lib/utils';

const VERDICTS: Record<Briefing['verdict'], [variant: 'success' | 'warning' | 'destructive' | 'secondary', label: string]> = {
  go: ['success', 'Go'],
  wait: ['warning', 'Wait'],
  move: ['destructive', 'Needs a move first'],
  unsure: ['warning', 'Not sure'],
  failed: ['secondary', 'No answer'],
};

/** What an agent said about this waiting update. One about another version is not shown. */
export function BriefingNote({ stack, pending }: { stack: Pick<StackRecord, 'briefings'>; pending: PendingUpdate }) {
  const b = (stack.briefings ?? []).find((x) => x.serviceName === pending.serviceName && x.newTag === pending.newTag && (x.digest ?? '') === (pending.digest ?? ''));
  if (!b) return null;
  const [variant, label] = VERDICTS[b.verdict];
  return (
    <div className="mt-1.5 space-y-1 rounded-md border border-border p-2 text-xs" data-testid="briefing">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={variant}>{label}</Badge>
        <span className="text-muted-foreground">
          Briefing on {b.newTag}, {formatRelative(b.at)}
        </span>
      </div>
      <p className="break-words">{b.why}</p>
      {b.points.length > 0 && (
        <ul className="list-disc space-y-0.5 break-words pl-4 text-muted-foreground">
          {b.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {b.verdict !== 'failed' && <p className="text-muted-foreground">An AI agent read this up. It is advice; nothing is held back by it.</p>}
    </div>
  );
}
