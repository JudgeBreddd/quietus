import { useMemo, useState } from 'react';
import { Copy, X } from 'lucide-react';
import type { QueueItem, WorkLogEntry } from '@shared/types';
import { outcomeTone as outcomeVariant } from '@shared/work-log';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/dialog';
import { DismissAllEscalated, EscalatedItem } from '@/components/escalated-item';
import { InfoTip } from '@/components/info-tip';
import { Input } from '@/components/inputs';
import { NO_AGENTS, useAgents, useApi } from '@/lib/machine';
import { actorLabel, copyText, formatRelative } from '@/lib/utils';

export function QueueView(props: { queue: QueueItem[]; workLogs: WorkLogEntry[]; onRefresh: () => Promise<void> }) {
  const api = useApi();
  const agents = useAgents();
  const { queue, workLogs, onRefresh } = props;
  const [filterActor, setFilterActor] = useState<string>('all');
  const [filterOutcome, setFilterOutcome] = useState<string>('all');
  const [logSearch, setLogSearch] = useState('');
  const [selectedLog, setSelectedLog] = useState<WorkLogEntry | null>(null);
  const [copied, setCopied] = useState(false);
  const [showQueueHistory, setShowQueueHistory] = useState(false);

  const activeQueue = useMemo(() => queue.filter((q) => q.status === 'pending' || q.status === 'running' || q.status === 'deferred'), [queue]);
  // X12: an escalated job is shown once, above, with Retry and Dismiss; it is not part of the history list too.
  const escalated = useMemo(() => queue.filter((q) => q.status === 'escalated'), [queue]);
  const history = useMemo(() => queue.filter((q) => q.status !== 'escalated'), [queue]);
  const pastQueueCount = history.length - activeQueue.length;
  const visibleQueue = showQueueHistory ? history : activeQueue;

  const actors = useMemo(() => Array.from(new Set(workLogs.map((l) => l.actor))).sort(), [workLogs]);
  const outcomes = useMemo(() => Array.from(new Set(workLogs.map((l) => l.outcome))).sort(), [workLogs]);

  const filteredLogs = useMemo(
    () =>
      workLogs.filter((l) => {
        if (filterActor !== 'all' && l.actor !== filterActor) return false;
        if (filterOutcome !== 'all' && l.outcome !== filterOutcome) return false;
        if (logSearch.trim()) {
          const q = logSearch.trim().toLowerCase();
          const hay = `${l.stackName} ${l.summary} ${l.details ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }),
    [workLogs, filterActor, filterOutcome, logSearch],
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Queue & Work Log</h1>
        <p className="text-sm text-muted-foreground">
          {agents ? 'Quietus owns the live queue; sandboxed agents drain one item at a time and append plain-English work logs.' : `What Quietus did on this machine. ${NO_AGENTS} A job for one waits here; cancel it, or do it yourself on the app's page.`}
        </p>
      </div>

      {escalated.length > 0 && (
        <Card className="border-danger/40">
          <CardHeader className="flex flex-row items-start justify-between gap-2">
            <div>
              <CardTitle>Needs you ({escalated.length})</CardTitle>
              <CardDescription>The agent gave up on these. {agents && 'Retry queues the same job again; '}✕ dismisses it and keeps the work log.</CardDescription>
            </div>
            <DismissAllEscalated count={escalated.length} onRefresh={onRefresh} />
          </CardHeader>
          <CardContent className="space-y-2">
            {escalated.map((q) => (
              <EscalatedItem key={q.id} item={q} onRefresh={onRefresh} />
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CardTitle>Active Work Queue ({activeQueue.length})</CardTitle>
              <InfoTip text="Service-owned sequential queue. Finished items move out of the active queue automatically; toggle Show history to inspect past runs." />
            </div>
            {pastQueueCount > 0 && (
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => setShowQueueHistory((v) => !v)}>
                {showQueueHistory ? 'Active only' : `Show history (${pastQueueCount})`}
              </Button>
            )}
          </div>
          <CardDescription>Protected by a global single-session lock and 24h circuit breaker per stack and job kind. A job over the limit waits as deferred until it may run.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {visibleQueue.length === 0 ? (
            <p className="text-xs text-muted-foreground">Queue is clear. Nothing pending or running.</p>
          ) : (
            visibleQueue.map((q) => (
              <div key={q.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2.5 text-xs">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{q.stackName}</span>
                    <Badge variant="outline">{q.kind}</Badge>
                    {q.providerUsed && <span className="text-muted-foreground">{q.providerUsed}</span>}
                  </div>
                  <p className="text-muted-foreground">{q.summary}</p>
                  {q.lastError && <p className="text-danger">{q.lastError}</p>}
                  {q.status === 'deferred' && q.deferredUntil && (
                    <p className="text-warn">Over the 24h attempt limit for this kind of job. Runs after {new Date(q.deferredUntil).toLocaleString()}.</p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[0.75rem] text-muted-foreground">{formatRelative(q.createdAt)}</span>
                  <Badge
                    variant={
                      q.status === 'resolved'
                        ? 'success'
                        : q.status === 'escalated'
                          ? 'destructive'
                          : q.status === 'declined'
                            ? 'warning'
                            : q.status === 'running'
                            ? 'default'
                            : 'secondary'
                    }
                  >
                    {q.status}
                  </Badge>
                  {(q.status === 'pending' || q.status === 'running' || q.status === 'deferred') && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void api.cancelQueueItem(q.id).then(onRefresh)}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CardTitle>Agent & System Work Log ({filteredLogs.length})</CardTitle>
              <InfoTip text="Short plain-English summaries of what Quietus or an agent found, did, and decided." />
            </div>
            <div className="relative w-full max-w-xs">
              <Input
                className="h-8 pr-8 text-xs"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder="Filter logs by stack or text..."
              />
              {logSearch && (
                <button
                  type="button"
                  aria-label="Clear log filter"
                  onClick={() => setLogSearch('')}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-muted-foreground">Actor:</span>
              <Button size="sm" className="h-6 px-2 text-[0.75rem]" variant={filterActor === 'all' ? 'secondary' : 'ghost'} onClick={() => setFilterActor('all')}>
                all
              </Button>
              {actors.map((a) => (
                <Button
                  key={a}
                  size="sm"
                  className="h-6 px-2 text-[0.75rem]"
                  variant={filterActor === a ? 'default' : 'outline'}
                  onClick={() => setFilterActor(filterActor === a ? 'all' : a)}
                >
                  {a}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-muted-foreground">Outcome:</span>
              <Button size="sm" className="h-6 px-2 text-[0.75rem]" variant={filterOutcome === 'all' ? 'secondary' : 'ghost'} onClick={() => setFilterOutcome('all')}>
                all
              </Button>
              {outcomes.map((o) => (
                <Button
                  key={o}
                  size="sm"
                  className="h-6 px-2 text-[0.75rem]"
                  variant={filterOutcome === o ? 'default' : 'outline'}
                  onClick={() => setFilterOutcome(filterOutcome === o ? 'all' : o)}
                >
                  {o}
                </Button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          {filteredLogs.length === 0 ? (
            <p className="text-xs text-muted-foreground">No matching work log entries.</p>
          ) : (
            filteredLogs.map((l) => (
              <div
                key={l.id}
                role="button"
                tabIndex={0}
                onClick={() => {
                  setCopied(false);
                  setSelectedLog(l);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setCopied(false);
                    setSelectedLog(l);
                  }
                }}
                className="cursor-pointer rounded-md border border-border p-3 text-xs transition-colors hover:border-primary/50 hover:bg-accent/30"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{l.stackName}</span>
                    <Badge variant="secondary">{actorLabel(l)}</Badge>
                    <Badge variant={outcomeVariant(l.outcome)}>
                      {l.outcome}
                    </Badge>
                    {l.provider && !l.provider.startsWith('api-key:') && <span className="font-mono text-[0.75rem] text-muted-foreground">{l.provider}</span>}
                  </div>
                  <span className="text-[0.75rem] text-muted-foreground">{formatRelative(l.createdAt)}</span>
                </div>
                <p className="mt-1.5 text-foreground">{l.summary}</p>
                {l.details && (
                  <pre className="mt-2 max-h-40 overflow-hidden rounded bg-background p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                    {l.details}
                  </pre>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Dialog open={selectedLog !== null} onOpenChange={(open) => !open && setSelectedLog(null)}>
        <DialogContent
          className="max-w-3xl"
          title={selectedLog ? `${selectedLog.stackName}: Work Log Event` : 'Work Log Event'}
          description={selectedLog ? `${new Date(selectedLog.createdAt).toLocaleString()} (${formatRelative(selectedLog.createdAt)})` : undefined}
        >
          {selectedLog && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{selectedLog.stackName}</h2>
                  <Badge variant="secondary">{actorLabel(selectedLog)}</Badge>
                  <Badge variant={outcomeVariant(selectedLog.outcome)}>
                    {selectedLog.outcome}
                  </Badge>
                  {selectedLog.provider && !selectedLog.provider.startsWith('api-key:') && <Badge variant="outline">{selectedLog.provider}</Badge>}
                </div>
                <span className="font-mono text-xs text-muted-foreground">
                  {new Date(selectedLog.createdAt).toLocaleString()} ({formatRelative(selectedLog.createdAt)})
                </span>
              </div>

              <div className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
                {selectedLog.summary}
              </div>

              {selectedLog.queueId && (
                <div className="font-mono text-xs text-muted-foreground">Queue Job ID: {selectedLog.queueId}</div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">Event Details</span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      const text = `${selectedLog.stackName} [${actorLabel(selectedLog)}/${selectedLog.outcome}]\n${selectedLog.summary}\n\n${selectedLog.details ?? ''}`.trim();
                      void copyText(text).then((ok) => {
                        if (ok) {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 2000);
                        }
                      });
                    }}
                  >
                    <Copy className="h-3 w-3" />
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <pre className="max-h-[55vh] overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {selectedLog.details || 'No additional details recorded for this event.'}
                </pre>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
