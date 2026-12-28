import { lazy, type ReactNode, Suspense, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Layers, ShieldCheck, Sparkles } from 'lucide-react';
import { configuredChannels } from '@shared/alert-channels';
import type { BackupRecord, OverviewMetrics, QueueItem, QuietusSettings, StackRecord, UpdateTier, WorkLogEntry } from '@shared/types';
import { DismissAllEscalated, EscalatedItem } from '@/components/escalated-item';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/dialog';
import { InfoTip } from '@/components/info-tip';
import { WatchOnlyBanner } from '@/components/setup-check';
import { api } from '@/lib/api';
import { SkippedUpdateRow } from '@/components/skipped-update';
import { activeSkips, reviewDue } from '@/lib/skips';
import { ProofNote } from '@/components/ProofNote';
import { actorLabel, backupNotes, formatBytes, formatRelative } from '@/lib/utils';
import { getStackStatus, issueContainers, suggestedTierId } from './stacks/shared';

const INBOX_TIERS: UpdateTier[] = ['auto-all', 'auto-minor', 'agent-only', 'pinned'];
const TIER_MEANING: Record<string, string> = {
  'auto-all': 'installs every update on its own, major versions too (except a database\'s).',
  'auto-minor': 'installs patch and minor updates with a backup; a major waits for an agent.',
  'agent-only': 'an agent handles every update, with release notes and a backup.',
  pinned: 'never updated; update alerts are ignored.',
};
const INBOX_FIRST = 6;

// X15: recharts is its own file, fetched after the Overview first renders, not with the first page.
const HealthChart = lazy(() => import('@/components/fleet-charts').then((m) => ({ default: m.HealthChart })));
const InterventionsChart = lazy(() => import('@/components/fleet-charts').then((m) => ({ default: m.InterventionsChart })));

type KpiModal = null | 'health' | 'updates' | 'queue' | 'backups';

/** X07: an Overview card is one real button (keyboard and screen reader); its info tip sits beside it, not inside it. */
function KpiCard(props: { label: string; tip: string; icon: ReactNode; value: string | number; detail: string; onOpen: () => void }) {
  return (
    <Card className="relative transition-colors hover:bg-accent/30">
      <button type="button" onClick={props.onOpen} className="block w-full cursor-pointer rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        {/* spans, not divs: a button may only hold phrasing content */}
        <span className="flex flex-col space-y-1.5 p-5 pb-2">
          <span className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">{props.label}</span>
            {props.icon}
          </span>
          <span className="block text-2xl font-semibold">{props.value}</span>
        </span>
        <span className="block p-5 pt-0 text-xs text-muted-foreground">{props.detail}</span>
      </button>
      <span className="absolute top-3 right-11">
        <InfoTip text={props.tip} />
      </span>
    </Card>
  );
}

export function OverviewView(props: {
  metrics: OverviewMetrics;
  stacks: StackRecord[];
  settings: QuietusSettings | null;
  unassigned: StackRecord[];
  activeQueue: QueueItem[];
  recentLogs: WorkLogEntry[];
  backups: BackupRecord[];
  onAssignTier: (stackName: string, tier: UpdateTier) => Promise<void>;
  onNavigate: (tab: 'overview' | 'stacks' | 'queue' | 'agents' | 'settings' | 'docs') => void;
  onRefresh: () => Promise<void>;
  onSaveSettings: (patch: Partial<QuietusSettings>) => Promise<void>;
}) {
  const { metrics, stacks, settings, unassigned, activeQueue, recentLogs, backups, onAssignTier, onNavigate, onRefresh } = props;
  const [modal, setModal] = useState<KpiModal>(null);
  const [showAllInbox, setShowAllInbox] = useState(false);
  /** The tiers the last "Accept all suggestions" set, so one button puts them back. */
  const [accepted, setAccepted] = useState<string[]>([]);
  const [inboxError, setInboxError] = useState<string | null>(null);

  // X12/X10: one definition of "needs attention", the Stacks list's own (getStackStatus), so the two screens never disagree.
  // A loose container (no compose file) is not a stack Quietus manages: it is counted on its own line, never in the headline.
  const issueStacks = stacks.filter((s) => getStackStatus(s) === 'issue');
  const okStacks = stacks.filter((s) => getStackStatus(s) === 'ok');
  const managedCount = stacks.filter((s) => getStackStatus(s) !== 'loose').length;
  const looseBad = stacks.filter((s) => getStackStatus(s) === 'loose' && issueContainers(s).length > 0);
  const looseAll = stacks.filter((s) => getStackStatus(s) === 'loose');
  const escalated = activeQueue.filter((q) => q.status === 'escalated');
  // The same three states the Queue page lists as active work.
  const activeCount = activeQueue.filter((q) => q.status !== 'escalated').length;
  const allQuiet = issueStacks.length === 0 && escalated.length === 0;
  const headline = allQuiet
    ? 'Silence is operational.'
    : [
        issueStacks.length > 0 ? `${issueStacks.length} stack(s) need attention` : null,
        escalated.length > 0 ? `${escalated.length} escalated job(s) need you` : null,
      ]
        .filter(Boolean)
        .join(' · ');

  const pendingStacks = stacks.filter((s) => s.pendingUpdate !== null);
  // The ones to look at again come first.
  const skipped = stacks
    .flatMap((s) => activeSkips(s).map((skip) => ({ stack: s.name, skip })))
    .sort((a, b) => a.skip.reviewOn.localeCompare(b.skip.reviewOn));
  const skipsDue = skipped.filter((k) => reviewDue(k.skip)).length;

  const inboxStacks = unassigned.filter((s) => s.composeFile !== null);
  const looseContainers = unassigned.filter((s) => s.composeFile === null);
  const shownInbox = showAllInbox ? inboxStacks : inboxStacks.slice(0, INBOX_FIRST);

  async function acceptAll() {
    setInboxError(null);
    try {
      const done: string[] = [];
      for (const s of inboxStacks) {
        if (s.labelFields?.tier) continue; // U07: its compose label decides
        await api.updateStack(s.name, { tier: suggestedTierId(s) });
        done.push(s.name);
      }
      setAccepted(done);
      await onRefresh();
    } catch (err) {
      setInboxError(err instanceof Error ? err.message : String(err));
    }
  }
  async function undoAccept() {
    setInboxError(null);
    try {
      // only the ones still on the suggestion: a tier the owner changed since is theirs
      for (const name of accepted) {
        const s = stacks.find((x) => x.name === name);
        if (s && s.tier === suggestedTierId(s)) await api.updateStack(name, { tier: 'unassigned' });
      }
      setAccepted([]);
      await onRefresh();
    } catch (err) {
      setInboxError(err instanceof Error ? err.message : String(err));
    }
  }

  // X10: three first-run steps; each hides itself when done, and the strip goes when all three are.
  const sorted = inboxStacks.length === 0;
  const alertSet = Boolean(settings && configuredChannels(settings).length);
  const steps = [
    { id: 'sort', label: 'Sort your stacks', done: sorted, text: 'Pick how hands-off each one is, in the inbox below.' },
    { id: 'alerts', label: 'Alerts', done: alertSet, text: 'Add Discord, ntfy, Gotify or another channel so a stuck job reaches you.' },
    { id: 'agent', label: 'Agent', done: metrics.providerReady, text: 'The agent does nothing until an enabled provider has its key set (see Agents).' },
  ];
  const showStrip = settings !== null && steps.some((st) => !st.done);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            {allQuiet ? <CheckCircle2 className="h-5 w-5 text-ok" /> : <AlertTriangle className="h-5 w-5 text-danger" />}
            <h1 className="text-2xl font-semibold tracking-tight">{headline}</h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {okStacks.length}/{managedCount} stacks healthy · {metrics.totalContainers} containers.
          </p>
          {looseAll.length > 0 && (
            <p data-testid="loose-status" className="mt-1 text-sm text-muted-foreground">
              {looseAll.length} loose container(s) outside any stack
              {looseBad.length > 0 ? `; not running cleanly: ${looseBad.map((s) => s.name).join(', ')}` : '; all running cleanly'}.
            </p>
          )}
          {metrics.backupPileUp.length > 0 && (
            <div data-testid="backup-pile-up" role="alert" className="mt-2 rounded-md border border-danger bg-danger/10 p-3 text-sm text-danger">
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="h-4 w-4" />
                Old backups are not being removed
              </div>
              <p className="mt-1">
                More than 5 kept for:{' '}
                {metrics.backupPileUp
                  .map((p) => `${p.stack} (${p.records} restore points${p.snapshots === null ? '' : `, ${p.snapshots} Restic snapshots`})`)
                  .join(', ')}
                . They keep using disk until fixed; the work log says why the prune did not remove them.
              </p>
            </div>
          )}
          {metrics.notifyFailing.length > 0 && (
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-danger">
              <AlertTriangle className="h-4 w-4" />
              Alerts are not reaching {metrics.notifyFailing.join(' or ')}: the last one failed.
              <Button variant="outline" size="sm" onClick={() => onNavigate('settings')}>
                Check in Settings
              </Button>
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={allQuiet ? 'success' : 'destructive'}>
            {allQuiet ? 'All systems nominal' : escalated.length > 0 ? `${escalated.length} escalated` : 'Needs a look'}
          </Badge>
          <Button variant="outline" size="sm" onClick={() => onNavigate('docs')}>
            New here? Read Docs
          </Button>
          <Button variant="outline" size="sm" onClick={() => onNavigate('stacks')}>
            Manage Stacks
          </Button>
        </div>
      </div>

      {settings?.watchOnly && <WatchOnlyBanner onSave={props.onSaveSettings} />}

      {/* Unassigned inbox */}
      {showStrip && (
        <section aria-label="Getting started" className="rounded-lg border border-border bg-card p-4">
          <h2 className="text-sm font-semibold tracking-tight">Getting started: 3 steps</h2>
          <ol className="mt-3 grid gap-3 md:grid-cols-3">
            {steps.map((st, i) => (
              <li key={st.id} className="flex flex-col gap-2 rounded-md border border-border/70 px-3 py-2.5 text-xs">
                <span className="flex items-center gap-2 font-medium">
                  {i + 1}. {st.label}
                  {st.done && <span className="text-ok">done</span>}
                </span>
                {!st.done && <span className="text-muted-foreground">{st.text}</span>}
                {!st.done && st.id === 'alerts' && (
                  <span>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('settings')}>
                      Open Settings
                    </Button>
                  </span>
                )}
                {!st.done && st.id === 'agent' && (
                  <span className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => onNavigate('agents')}>
                      Open Agents
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}

      {accepted.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
          <span>Set the suggested update level on {accepted.length} stacks.</span>
          <Button size="sm" variant="outline" onClick={() => void undoAccept()}>
            Undo ({accepted.length} stacks)
          </Button>
        </div>
      )}

      {unassigned.length > 0 && (
        <Card data-testid="inbox" className="border-warn/40 bg-warn/5">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-warn" />
                <CardTitle>Unassigned Inbox ({unassigned.length})</CardTitle>
                <InfoTip text="Every new container lands here first so Quietus won't touch it until you pick how hands-off you want it to be." />
              </div>
              <Badge variant="warning">Safe mode until classified</Badge>
            </div>
            {inboxStacks.length > 0 && (
              <ul className="space-y-0.5 text-xs text-muted-foreground">
                {INBOX_TIERS.map((t) => (
                  <li key={t}>
                    <span className="font-medium text-foreground">{t}</span> {TIER_MEANING[t]}
                  </li>
                ))}
              </ul>
            )}
          </CardHeader>
          <CardContent className="space-y-2">
            {inboxStacks.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => void acceptAll()}>
                  Accept all suggestions
                </Button>
                <span className="text-xs text-muted-foreground">The highlighted button on each row is the suggestion: databases get agent-only, the rest auto-minor.</span>
              </div>
            )}
            {inboxError && (
              <p role="alert" className="text-xs text-danger">
                {inboxError}
              </p>
            )}
            {shownInbox.map((s) => {
              const suggested = suggestedTierId(s);
              return (
                <div
                  key={s.name}
                  data-testid="inbox-row"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-card/80 px-3 py-2"
                >
                  <div>
                    <span className="text-sm font-medium">{s.name}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {s.containers.length} container(s) · {s.containers[0]?.image ?? 'no image'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {INBOX_TIERS.map((tier) => (
                      <Button
                        key={tier}
                        size="sm"
                        variant={tier === suggested ? 'default' : 'secondary'}
                        data-suggested={tier === suggested ? 'true' : undefined}
                        onClick={() => void onAssignTier(s.name, tier)}
                      >
                        {tier}
                      </Button>
                    ))}
                  </div>
                </div>
              );
            })}
            {inboxStacks.length > INBOX_FIRST && (
              <Button size="sm" variant="ghost" onClick={() => setShowAllInbox((v) => !v)}>
                {showAllInbox ? 'Show fewer' : `Show all ${inboxStacks.length}`}
              </Button>
            )}
            {looseContainers.length > 0 && (
              <div data-testid="loose-group" className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                <p className="font-medium text-foreground">Loose containers ({looseContainers.length})</p>
                <p>
                  Started with docker run, so there is no Compose file for Quietus to update. They stay watched, never changed: {looseContainers.map((s) => s.name).join(', ')}.
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Clickable KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Fleet Health"
          tip="How many of your containers are running and healthy right now. Click to see details."
          icon={<Activity className="h-4 w-4 text-primary" />}
          value={managedCount === 0 ? '100%' : `${Math.round(((managedCount - issueStacks.length) / managedCount) * 100)}%`}
          detail={`${okStacks.length} healthy · ${issueStacks.length} need attention (click to inspect)`}
          onOpen={() => setModal('health')}
        />
        <KpiCard
          label="Pending Updates"
          tip="Apps that have a newer version available from your watcher (WUD/DIUN). Click to see the list."
          icon={<Layers className="h-4 w-4 text-primary" />}
          value={metrics.pendingUpdates}
          detail={`${metrics.unassignedStacks} unassigned${skipped.length > 0 ? ` · ${skipped.length} skipped` : ''}${skipsDue > 0 ? `, ${skipsDue} to review` : ''} · click to view`}
          onOpen={() => setModal('updates')}
        />
        <KpiCard
          label="Active Queue"
          tip="Fixes or major upgrades waiting for an AI agent to handle one at a time. Click to view."
          icon={<ShieldCheck className="h-4 w-4 text-primary" />}
          value={activeCount}
          detail={`${escalated.length} escalated · click to inspect`}
          onOpen={() => setModal('queue')}
        />
        <KpiCard
          label="Backup Snapshots"
          tip="Safety backups saved before updates so Quietus can roll back if anything breaks. Click to view."
          icon={<CheckCircle2 className="h-4 w-4 text-primary" />}
          value={metrics.backupCount}
          detail={`${formatBytes(metrics.backupTotalBytes)} stored · click to inspect`}
          onOpen={() => setModal('backups')}
        />
      </div>

      {/* Graphs */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <div className="flex items-center gap-1.5">
              <CardTitle>14-Day Fleet Health (%)</CardTitle>
              <InfoTip text="Shows how steady your containers have been over the past two weeks." />
            </div>
            <CardDescription>Higher and flatter means quieter operations.</CardDescription>
          </CardHeader>
          <CardContent className="h-56">
            <Suspense fallback={<div className="h-full" />}>
              <HealthChart data={metrics.dailySeries} />
            </Suspense>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-1.5">
              <CardTitle>Updates vs. Agent Interventions</CardTitle>
              <InfoTip text="Compares automatic updates, AI agent fixes, and alerts that needed you." />
            </div>
            <CardDescription>Tracks how often Quietus heals silently vs. escalates.</CardDescription>
          </CardHeader>
          <CardContent className="h-56">
            {metrics.dailySeries.every((d) => d.autoUpdates === 0 && d.agentFixes === 0 && d.escalations === 0) ? (
              <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground">
                Everything is quiet. No updates or interventions recorded in the last 14 days.
              </div>
            ) : (
              <Suspense fallback={<div className="h-full" />}>
                <InterventionsChart data={metrics.dailySeries} />
              </Suspense>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Live Queue & Recent Work Log */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>Live Queue</CardTitle>
              <CardDescription>Jobs waiting for or being worked on by an agent.</CardDescription>
            </div>
            <DismissAllEscalated count={escalated.length} onRefresh={onRefresh} />
            <Button variant="ghost" size="sm" onClick={() => onNavigate('queue')}>
              View all
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {activeQueue.length === 0 ? (
              <p className="text-xs text-muted-foreground">Queue is empty. No agent sessions running.</p>
            ) : (
              // the jobs that need the owner come first, so none is hidden behind the first five
              [...activeQueue.filter((q) => q.status === 'escalated'), ...activeQueue.filter((q) => q.status !== 'escalated')].slice(0, 5).map((q) =>
                q.status === 'escalated' ? (
                  <EscalatedItem key={q.id} item={q} onRefresh={onRefresh} />
                ) : (
                  <div key={q.id} className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-xs">
                    <div>
                      <span className="font-medium">{q.stackName}</span>
                      <span className="ml-2 text-muted-foreground">{q.summary}</span>
                    </div>
                    <Badge variant={q.status === 'running' ? 'default' : 'secondary'}>{q.status === 'deferred' && q.deferredUntil ? `deferred until ${new Date(q.deferredUntil).toLocaleString()}` : q.status}</Badge>
                  </div>
                ),
              )
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>Recent Work Log</CardTitle>
              <CardDescription>Everything Quietus, you, or an agent recently did.</CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate('queue')}>
              Full timeline
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {recentLogs.length === 0 ? (
              <p className="text-xs text-muted-foreground">No entries recorded yet.</p>
            ) : (
              recentLogs.slice(0, 6).map((l) => (
                <div key={l.id} className="flex items-start justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs">
                  <div>
                    <span className="font-medium">{l.stackName}</span>
                    <span className="ml-1.5 text-[0.75rem] text-muted-foreground">({actorLabel(l)})</span>
                    <p className="text-muted-foreground">{l.summary}</p>
                  </div>
                  <span className="shrink-0 text-[0.75rem] text-muted-foreground">{formatRelative(l.createdAt)}</span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* KPI Detail Modals */}
      <Dialog open={modal !== null} onOpenChange={(o) => !o && setModal(null)}>
        {modal === 'health' && (
          <DialogContent
            title="Fleet Health Breakdown"
            description={`${okStacks.length} healthy, ${issueStacks.length} needing attention across ${managedCount} stacks.`}
          >
            {issueStacks.length === 0 ? (
              <p className="text-sm text-ok">Every stack is currently healthy.</p>
            ) : (
              <div className="space-y-2">
                {issueStacks.map((s) => (
                  <div key={s.name} className="flex items-center justify-between gap-2 rounded-md border border-border p-3 text-xs">
                    <div>
                      <div className="font-medium">{s.name}</div>
                      <div className="text-muted-foreground">
                        {s.hold
                          ? 'On hold'
                          : issueContainers(s)
                              .map((c) => `${c.name} (${c.state}${c.state === 'exited' && c.exitCode != null ? `, code ${c.exitCode}` : ''}${c.health !== 'none' ? ` / ${c.health}` : ''})`)
                              .join(', ')}
                      </div>
                    </div>
                    <Badge variant="destructive">issue</Badge>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-4 flex justify-end">
              <Button size="sm" onClick={() => { setModal(null); onNavigate('stacks'); }}>
                Open Stacks
              </Button>
            </div>
          </DialogContent>
        )}

        {modal === 'updates' && (
          <DialogContent title="Pending Updates" description="Newer image tags reported by your configured watcher (WUD / DIUN / custom).">
            {pendingStacks.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {skipped.length > 0 ? 'Nothing is waiting besides the updates you skipped.' : "No pending updates reported yet. Make sure your watcher (WUD or DIUN) is pointed at Quietus's webhook URL in Settings."}
              </p>
            ) : (
              <div className="space-y-2">
                {pendingStacks.map((s) => (
                  <div key={s.name} className="flex items-center justify-between rounded-md border border-border p-3 text-xs">
                    <div>
                      <div className="font-medium">{s.name}</div>
                      <div className="text-muted-foreground">
                        {s.pendingUpdate?.currentTag} → {s.pendingUpdate?.newTag} ({s.pendingUpdate?.semverDiff})
                      </div>
                    </div>
                    <Badge>{s.tier}</Badge>
                  </div>
                ))}
              </div>
            )}
            {skipped.length > 0 && (
              <div className="mt-4 space-y-2">
                <div className="text-xs font-medium">Skipped ({skipped.length})</div>
                {skipped.map((k) => (
                  <SkippedUpdateRow key={`${k.stack}/${k.skip.update.serviceName}/${k.skip.update.newTag}`} skip={k.skip} stackName={k.stack}>
                    <Button size="sm" variant="outline" className="h-6 px-2 text-[0.75rem]" aria-label={`Open ${k.stack}`} onClick={() => { window.location.hash = `#/stacks/${encodeURIComponent(k.stack)}`; }}>
                      Open
                    </Button>
                  </SkippedUpdateRow>
                ))}
              </div>
            )}
          </DialogContent>
        )}

        {modal === 'queue' && (
          <DialogContent title="Active Work Queue" description="Items currently pending, running, or escalated.">
            {activeQueue.length === 0 ? (
              <p className="text-xs text-muted-foreground">No active jobs in the queue right now.</p>
            ) : (
              <div className="space-y-2">
                {activeQueue.map((q) => (
                  <div key={q.id} className="flex items-center justify-between rounded-md border border-border p-3 text-xs">
                    <div>
                      <div className="font-medium">{q.stackName}</div>
                      <div className="text-muted-foreground">{q.summary}</div>
                    </div>
                    <Badge variant={q.status === 'escalated' ? 'destructive' : 'default'}>{q.status}</Badge>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-4 flex justify-end">
              <Button size="sm" onClick={() => { setModal(null); onNavigate('queue'); }}>
                Open Queue & Work Log
              </Button>
            </div>
          </DialogContent>
        )}

        {modal === 'backups' && (
          <DialogContent title="Stored Backup Snapshots" description={`${backups.length} snapshot(s) totaling ${formatBytes(metrics.backupTotalBytes)} in /backups.`}>
            {backups.length === 0 ? (
              <p className="text-xs text-muted-foreground">No backups have been taken yet. Open any stack and click "Backup Now" to test.</p>
            ) : (
              <div className="space-y-2">
                {backups.slice(0, 20).map((b) => (
                  <div key={b.id} className="flex items-center justify-between rounded-md border border-border p-2.5 text-xs">
                    <div>
                      <span className="font-medium">{b.stackName}</span> · {b.driver} ({b.backend}) · tag <code>{b.fromTag}</code>
                      <div className="text-[0.75rem] text-muted-foreground">{b.location}</div>
                      <ProofNote backup={b} />
                      {backupNotes(b).map((n) => (
                        <div key={n} className="break-words text-[0.75rem] text-muted-foreground">
                          {n}
                        </div>
                      ))}
                    </div>
                    <span className="shrink-0 text-muted-foreground">
                      {formatBytes(b.sizeBytes)} · {formatRelative(b.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
