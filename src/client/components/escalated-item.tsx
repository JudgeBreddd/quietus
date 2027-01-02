import { X } from 'lucide-react';
import { useState } from 'react';
import type { QueueItem } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { NO_AGENTS, useAgents, useApi, useMachine } from '@/lib/machine';
import { stackHash } from '@/lib/route';
import { confirmAction } from '@/lib/confirm';
import { formatRelative } from '@/lib/utils';

/**
 * X12: an escalated job is a thing for the owner to decide, so it has the two answers beside it: Retry (queue the same job
 * again) and Dismiss (accept that it failed). The Overview and the Queue page both show it through this one component.
 */
export function EscalatedItem(props: { item: QueueItem; onRefresh: () => Promise<void> }) {
  const api = useApi();
  const machine = useMachine();
  const agents = useAgents();
  const { item: q, onRefresh } = props;
  const [busy, setBusy] = useState<'retry' | 'dismiss' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: 'retry' | 'dismiss') {
    setBusy(kind);
    setError(null);
    try {
      await (kind === 'retry' ? api.retryQueueItem(q.id) : api.dismissQueueItem(q.id));
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div data-testid="escalated-item" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <a href={stackHash(machine, q.stackName)} className="font-medium underline-offset-2 hover:underline">
            {q.stackName}
          </a>
          <Badge variant="outline">{q.kind}</Badge>
          <Badge variant="destructive">not solved</Badge>
        </div>
        <div className="flex items-center gap-1">
          <span className="text-[0.75rem] text-muted-foreground">{formatRelative(q.createdAt)}</span>
          <Button size="sm" variant="ghost" aria-label="Dismiss" title="Dismiss (the work log keeps it)" disabled={busy !== null} onClick={() => void act('dismiss')}>
            {busy === 'dismiss' ? 'Dismissing...' : <><X className="h-3.5 w-3.5" /> Dismiss</>}
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground">{q.summary}</p>
      {q.lastError && <p className="text-danger">{q.lastError}</p>}
      <div className="flex flex-wrap gap-2">
        {agents && (
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act('retry')}>
            {busy === 'retry' ? 'Retrying...' : 'Retry'}
          </Button>
        )}
        <span className="self-center text-muted-foreground">{agents ? 'Retry: the agent tries again, on your AI plan.' : NO_AGENTS} Dismiss: you leave it; the work log keeps it.</span>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** Dismiss all: closes every escalated job at once; the work log keeps them. */
export function DismissAllEscalated(props: { count: number; onRefresh: () => Promise<void> }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  if (props.count < 2) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={async () => {
        if (!(await confirmAction({ title: `Dismiss all ${props.count} escalated jobs?`, description: 'The work log keeps them.', confirmLabel: 'Dismiss jobs', tone: 'warn' }))) return;
        setBusy(true);
        try {
          await api.dismissAllEscalated();
          await props.onRefresh();
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Dismissing...' : `Dismiss all (${props.count})`}
    </Button>
  );
}
