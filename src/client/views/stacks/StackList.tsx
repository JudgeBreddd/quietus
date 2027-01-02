import { X } from 'lucide-react';
import type { FleetStatsSnapshot, QueueItem, StackRecord } from '@shared/types';
import { useAgents } from '@/lib/machine';
import { Badge } from '@/components/badge';
import { UpdateMarkBadge } from '@/components/UpdateMarkBadge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/inputs';
import { formatBytes } from '@/lib/utils';
import { activeSkips, reviewDue, skippedVersion } from '@/lib/skips';
import { bySize, markWhen } from '@/lib/update-mark';
import { runningUpdate } from '@shared/failed-update';
import { getStackStatus, issueContainers, tiersFor } from './shared';

export type StatusFilter = 'all' | 'ok' | 'issue' | 'down' | 'loose' | 'updates' | 'skipped';
export type SortBy = 'name' | 'issues' | 'ram' | 'cpu';

/** Search, tier, status, sort, label and tag filters above the list. */
export function StackFilterBar(props: {
  /** On a phone, show the search only. */
  folded: boolean;
  search: string;
  setSearch: (v: string) => void;
  filterTier: string;
  setFilterTier: (v: string) => void;
  filterStatus: StatusFilter;
  setFilterStatus: (v: StatusFilter) => void;
  sortBy: SortBy;
  setSortBy: (v: SortBy) => void;
  filterTag: string;
  setFilterTag: (v: string) => void;
  filterLabel: string;
  setFilterLabel: (v: string) => void;
  statusCounts: { ok: number; issue: number; down: number; loose: number; updates: number; skipped: number };
  allTags: string[];
  allDetectedLabels: string[];
}) {
  const { folded, search, setSearch, filterTier, setFilterTier, filterStatus, setFilterStatus, sortBy, setSortBy, filterTag, setFilterTag, filterLabel, setFilterLabel, statusCounts, allTags, allDetectedLabels } = props;
  const agents = useAgents();
  const fold = folded ? 'max-sm:hidden' : '';
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Input
            className="pr-8"
            aria-label="Filter stacks by name"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter stacks by name..."
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <div className={`contents ${fold}`}>
        {['all', ...tiersFor(agents, filterTier === 'agent-only' ? ['agent-only'] : [])].map((t) => (
          <Button key={t} size="sm" variant={filterTier === t ? 'default' : 'outline'} aria-pressed={filterTier === t} onClick={() => setFilterTier(t)}>
            {t}
          </Button>
        ))}
        </div>
      </div>
      <div className={`flex flex-wrap items-center justify-between gap-2 ${fold}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">Status:</span>
          <Button size="sm" variant={filterStatus === 'all' ? 'secondary' : 'ghost'} aria-pressed={filterStatus === 'all'} onClick={() => setFilterStatus('all')}>
            any
          </Button>
          <Button size="sm" variant={filterStatus === 'issue' ? 'destructive' : 'outline'} aria-pressed={filterStatus === 'issue'} onClick={() => setFilterStatus(filterStatus === 'issue' ? 'all' : 'issue')}>
            issue ({statusCounts.issue})
          </Button>
          <Button size="sm" variant={filterStatus === 'ok' ? 'default' : 'outline'} aria-pressed={filterStatus === 'ok'} onClick={() => setFilterStatus(filterStatus === 'ok' ? 'all' : 'ok')}>
            ok ({statusCounts.ok})
          </Button>
          <Button size="sm" variant={filterStatus === 'down' ? 'default' : 'outline'} aria-pressed={filterStatus === 'down'} onClick={() => setFilterStatus(filterStatus === 'down' ? 'all' : 'down')}>
            down ({statusCounts.down})
          </Button>
          <Button size="sm" variant={filterStatus === 'loose' ? 'default' : 'outline'} aria-pressed={filterStatus === 'loose'} onClick={() => setFilterStatus(filterStatus === 'loose' ? 'all' : 'loose')}>
            loose ({statusCounts.loose})
          </Button>
          <Button size="sm" variant={filterStatus === 'updates' ? 'default' : 'outline'} aria-pressed={filterStatus === 'updates'} onClick={() => setFilterStatus(filterStatus === 'updates' ? 'all' : 'updates')}>
            updates ({statusCounts.updates})
          </Button>
          <Button size="sm" variant={filterStatus === 'skipped' ? 'default' : 'outline'} aria-pressed={filterStatus === 'skipped'} onClick={() => setFilterStatus(filterStatus === 'skipped' ? 'all' : 'skipped')}>
            skipped ({statusCounts.skipped})
          </Button>
        </div>
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Sort:</span>
          <select
            aria-label="Sort stacks"
            className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'name' | 'issues' | 'ram' | 'cpu')}
          >
            <option value="name">Name (A-Z)</option>
            <option value="issues">Issues First</option>
            <option value="ram">RAM (High to Low)</option>
            <option value="cpu">CPU (High to Low)</option>
          </select>
        </div>
      </div>
      {(allTags.length > 0 || allDetectedLabels.length > 0) && (
        <div className={`flex flex-wrap items-center gap-2 ${fold}`}>
          {allDetectedLabels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">Detected labels:</span>
              <Button size="sm" variant={filterLabel === 'all' ? 'secondary' : 'ghost'} onClick={() => setFilterLabel('all')}>
                any
              </Button>
              {allDetectedLabels.map((lbl) => (
                <Button
                  key={lbl}
                  size="sm"
                  variant={filterLabel === lbl ? 'default' : 'outline'}
                  onClick={() => setFilterLabel(filterLabel === lbl ? 'all' : lbl)}
                >
                  {lbl}
                </Button>
              ))}
            </div>
          )}
          {allTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">Tags:</span>
              <Button size="sm" variant={filterTag === 'all' ? 'secondary' : 'ghost'} onClick={() => setFilterTag('all')}>
                any
              </Button>
              {allTags.map((tag) => (
                <Button
                  key={tag}
                  size="sm"
                  variant={filterTag === tag ? 'default' : 'outline'}
                  onClick={() => setFilterTag(filterTag === tag ? 'all' : tag)}
                >
                  #{tag}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** One compact table row per stack; it scrolls with the page. Click a row (or Enter on its name) to open the stack's sheet. */
export function StackList(props: {
  filtered: StackRecord[];
  selectedName: string | undefined;
  queue: QueueItem[];
  updatingStack: { stack: string; service: string } | null;
  fleetStats: FleetStatsSnapshot | null;
  stackDetectedLabels: Map<string, string[]>;
  onSelect: (name: string) => void;
  /** True when the fleet has stacks but the filters hide all of them. */
  anyStacks: boolean;
}) {
  const { filtered, selectedName, queue, updatingStack, fleetStats, stackDetectedLabels, onSelect, anyStacks } = props;
  const agents = useAgents();
  if (filtered.length === 0) {
    return (
      <Card role="status" className="p-8 text-center text-sm text-muted-foreground">
        {anyStacks ? 'No stacks match these filters.' : 'No stacks yet.'}
      </Card>
    );
  }
  return (
    <Card className="min-w-0 overflow-hidden">
      <table className="w-full table-fixed text-left text-xs">
        <caption className="sr-only">Stacks</caption>
        <thead className="border-b border-border text-muted-foreground">
          <tr>
            <th scope="col" className="w-[38%] px-3 py-2 font-medium sm:w-[30%]">Stack</th>
            <th scope="col" className="w-[22%] px-2 py-2 font-medium sm:w-[14%]">State</th>
            <th scope="col" className="hidden px-2 py-2 font-medium md:table-cell md:w-[28%]">Image</th>
            <th scope="col" className="w-[40%] px-2 py-2 font-medium sm:w-[26%] md:w-[18%]">Update</th>
            <th scope="col" className="hidden px-2 py-2 font-medium lg:table-cell lg:w-[14%]">Tags</th>
          </tr>
        </thead>
        <tbody>
          {filtered.map((s) => {
            // the one definition (getStackStatus) the filter, the counts and the Overview use
            const status = getStackStatus(s);
            const badge: { text: string; variant: 'destructive' | 'secondary' | 'success' | 'warning' } = s.hold
              ? { text: 'on hold', variant: 'destructive' }
              : status === 'loose'
                ? issueContainers(s).length > 0
                  ? { text: 'loose · not running', variant: 'warning' }
                  : { text: 'loose', variant: 'secondary' }
                : status === 'down'
                  ? s.containers.length > 0
                    ? { text: 'stopped by you', variant: 'secondary' }
                    : { text: 'down', variant: 'secondary' }
                  : status === 'issue'
                    ? { text: 'issue', variant: 'destructive' }
                    : Object.values(s.operatorStopped ?? {}).some(Boolean)
                      ? { text: 'stopped by you', variant: 'secondary' }
                      : { text: 'ok', variant: 'success' };
            const primary = s.containers[0];
            const updates = bySize(s);
            const biggest = updates[0];
            const when = markWhen(biggest?.mark);
            const activeJob = queue.find((q) => q.stackName === s.name && (q.status === 'running' || q.status === 'pending'));
            const isUpdatingNow = updatingStack?.stack === s.name || Boolean(runningUpdate(s));
            const st = fleetStats?.byStack[s.name];
            const usage = st && (st.memUsedBytes !== 0 || st.cpuPercent !== 0) ? ` · ${formatBytes(st.memUsedBytes)} · ${st.cpuPercent}%` : '';
            const labels = stackDetectedLabels.get(s.name) ?? [];
            return (
              <tr
                key={s.name}
                onClick={() => onSelect(s.name)}
                className={`cursor-pointer border-b border-border last:border-0 hover:bg-accent/40 ${selectedName === s.name ? 'bg-primary/5' : ''} ${isUpdatingNow || activeJob?.status === 'running' ? 'bg-primary/10' : ''}`}
              >
                <td className="px-3 py-2 align-top">
                  <button type="button" className="block w-full cursor-pointer truncate text-left text-sm font-medium" title={s.name}>
                    {s.name}
                  </button>
                  {(isUpdatingNow || activeJob) && (
                    <div className="truncate text-[0.6875rem] font-medium text-primary">
                      {isUpdatingNow
                        ? 'Updating stack...'
                        : activeJob?.status === 'running'
                          ? `Agent working (${activeJob.kind})...`
                          : agents ? `Agent queued (${activeJob?.kind})` : `Waits for an agent (${activeJob?.kind})`}
                    </div>
                  )}
                  <div className="truncate text-muted-foreground">
                    {s.containers.length} ctn · API {s.apiTier}
                    {usage}
                  </div>
                  {/* X06: the Image and Tags columns are hidden on a phone, so the same facts sit under the name (long names break). */}
                  <div className="mt-0.5 break-all font-mono text-muted-foreground md:hidden">{primary ? primary.image : 'compose down (0 containers)'}</div>
                  {(labels.length > 0 || s.tags.length > 0) && (
                    <div className="mt-1 flex flex-wrap gap-1 lg:hidden">
                      {labels.map((lbl) => (
                        <Badge key={`m-lbl-${lbl}`} variant="outline" className="border-info/40 bg-info/10 px-1.5 text-[0.6875rem] text-info">
                          {lbl}
                        </Badge>
                      ))}
                      {s.tags.map((t) => (
                        <Badge key={`m-${t}`} variant="secondary" className="px-1.5 text-[0.6875rem]">
                          #{t}
                        </Badge>
                      ))}
                    </div>
                  )}
                </td>
                <td className="px-2 py-2 align-top">
                  <div className="flex flex-wrap items-start gap-1">
                    <Badge variant={s.tier === 'unassigned' ? 'warning' : 'default'} className="px-1.5 text-[0.6875rem]">
                      {s.tier}
                    </Badge>
                    <Badge variant={badge.variant} className="px-1.5 text-[0.6875rem]">
                      {badge.text}
                    </Badge>
                  </div>
                </td>
                <td className="hidden px-2 py-2 align-top md:table-cell">
                  <div className="break-all font-mono text-muted-foreground" title={primary?.image}>
                    {primary ? primary.image : 'compose down (0 containers)'}
                  </div>
                </td>
                <td className="px-2 py-2 align-top">
                  {biggest && (
                    <div data-testid="update-mark">
                      <UpdateMarkBadge update={biggest} />
                      <div className="mt-0.5 break-all">
                        {biggest.newTag === biggest.currentTag ? `New build of ${biggest.newTag}` : biggest.newTag}
                        {updates.length > 1 && <span className="text-muted-foreground"> +{updates.length - 1} more</span>}
                      </div>
                      {when && <div className="text-muted-foreground">{when}</div>}
                    </div>
                  )}
                  {activeSkips(s).map((k) => (
                    <div key={`${k.update.serviceName}/${k.update.newTag}`} className="text-muted-foreground" title={k.reason}>
                      Skipped: {skippedVersion(k)}
                      {reviewDue(k) && <span className="text-warn"> · review due</span>}
                    </div>
                  ))}
                  {!biggest && activeSkips(s).length === 0 && <span className="text-muted-foreground">Up to date</span>}
                </td>
                <td className="hidden px-2 py-2 align-top lg:table-cell">
                  <div className="flex flex-wrap gap-1">
                    {labels.map((lbl) => (
                      <Badge key={`lbl-${lbl}`} variant="outline" className="border-info/40 bg-info/10 px-1.5 text-[0.6875rem] text-info">
                        {lbl}
                      </Badge>
                    ))}
                    {s.tags.map((t) => (
                      <Badge key={t} variant="secondary" className="px-1.5 text-[0.6875rem]">
                        #{t}
                      </Badge>
                    ))}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}
