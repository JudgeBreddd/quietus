import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, HardDrive, Layers, Plus, RefreshCw, SlidersHorizontal, Tag, Wrench } from 'lucide-react';
import type { FleetStatsSnapshot, LabelRule, PendingUpdate, QueueItem, StackRecord } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { InfoTip } from '@/components/info-tip';
import { RecipeApprovalDialog } from '@/components/recipe-approval';
import type { UpdateOptions } from '@/lib/api';
import { nameOn, useApi, useMachine } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';
import { activeSkips } from '@/lib/skips';
import { setLeaveGuard, useRoute } from '@/lib/route';
import { BulkPolicyDialog } from './stacks/BulkPolicyDialog';
import { HostImagesDialog } from './stacks/HostImagesDialog';
import { OrphanVolumesDialog } from './stacks/OrphanVolumesDialog';
import { LabelMacroDialog } from './stacks/LabelMacroDialog';
import { NewStackDialog } from './stacks/NewStackDialog';
import { describeFailure, detectStackLabels, getStackStatus, type Status } from './stacks/shared';
import { StatusBanner } from './stacks/StatusBanner';
import { StackDetail } from './stacks/StackDetail';
import { type SortBy, StackFilterBar, StackList, type StatusFilter } from './stacks/StackList';

/** The Stacks screen: header, filters, the list, the selected stack's detail, and the dialogs the header opens. */
export function StacksView(props: { stacks: StackRecord[]; queue?: QueueItem[]; labelRules?: LabelRule[]; onRefresh: () => Promise<void> }) {
  const api = useApi();
  const machine = useMachine();
  const { stacks, queue = [], labelRules = [], onRefresh } = props;
  // X08: the open stack and its tab are the URL (#/stacks/<name>/<tab>), so a reload and a link land on the same stack.
  const { route, go } = useRoute();
  const selectedName = route.view === 'stacks' ? route.stack : null;
  /** A link named a stack that does not exist: said once, in the place the sheet would have been. */
  const [notFound, setNotFound] = useState<string | null>(null);
  /** Bumped by every click on a stack, so clicking the open one reloads its logs, files and images. */
  const [reloadKey, setReloadKey] = useState(0);
  /** X01: the files in the open stack with edits not saved yet (StackDetail reports them). */
  const [dirtyFiles, setDirtyFiles] = useState<string[]>([]);
  const closing = useRef(false);
  const [search, setSearch] = useState('');
  const [filterTier, setFilterTier] = useState<string>('all');
  const [filterStatus, setFilterStatus] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortBy>('name');
  const [filterTag, setFilterTag] = useState<string>('all');
  const [filterLabel, setFilterLabel] = useState<string>('all');
  /** Phone only: the tools and filters fold behind one button, so the list is on the first screen. Wider screens always show them. */
  const [moreOpen, setMoreOpen] = useState(false);
  const activeFilters = [filterTier, filterStatus, filterTag, filterLabel].filter((f) => f !== 'all').length;
  const [newStackOpen, setNewStackOpen] = useState(false);
  const [hostImagesOpen, setHostImagesOpen] = useState(false);
  const [orphanVolumesOpen, setOrphanVolumesOpen] = useState(false);
  const [macroOpen, setMacroOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  // v0.3: Live resource stats and port conflict lint
  const [fleetStats, setFleetStats] = useState<FleetStatsSnapshot | null>(null);
  const [usedHostPorts, setUsedHostPorts] = useState<number[]>([]);
  const [suggestedPort, setSuggestedPort] = useState<{ port: number; usedCount: number } | null>(null);
  /**
   * X05: what is running, per stack (`'*'` is the whole screen: sync, the dialogs). A counter per key, so overlapping actions
   * never free each other; one stack's backup freezes that stack's controls only. `label` says what the pressed button is doing.
   */
  const [busyBy, setBusyBy] = useState<Record<string, { n: number; label: string | null }>>({});
  const setBusyFor = (key: string, on: boolean, label?: string) =>
    setBusyBy((prev) => {
      const cur = prev[key] ?? { n: 0, label: null };
      const n = Math.max(0, cur.n + (on ? 1 : -1));
      return { ...prev, [key]: { n, label: on ? (label ?? null) : n > 0 ? cur.label : null } };
    });
  const busy = (busyBy['*']?.n ?? 0) > 0;
  const setBusy = (on: boolean) => setBusyFor('*', on);
  const [updatingStack, setUpdatingStack] = useState<{ stack: string; service: string } | null>(null);
  /** X05: the last message, tagged with its stack (null: the whole screen) so a late answer never shows on another stack. */
  const [status, setStatus] = useState<Status | null>(null);
  const say = (stack: string | null) => (msg: string | null, kind: 'ok' | 'working' = 'ok') => setStatus(msg === null ? null : { kind, text: msg, stack });
  const fail = (stack: string | null) => (err: unknown, prefix?: string) => setStatus({ kind: 'error', ...describeFailure(err, prefix), stack });
  const setStatusMsg = say(null);
  /**
   * C04 step 6, C04 UI review P1-1: the pending update whose costly recipe waits on the owner. The server decides: a click
   * on a recipe with a cost is a 409 naming the recipe; the screen shows that recipe, and Approve sends its id back.
   * `changed`: the recipe approved before was replaced by a newer version meanwhile (P2-1).
   */
  const [approval, setApproval] = useState<{ stack: string; pending: PendingUpdate; recipeId: string; changed: boolean; force: boolean } | null>(null);
  const runUpdate = async (stackName: string, pending: PendingUpdate, opts: UpdateOptions = {}) => {
    setBusyFor(stackName, true, 'Updating…');
    setUpdatingStack({ stack: stackName, service: pending.serviceName });
    say(stackName)(`Updating ${stackName} (${pending.currentTag} -> ${pending.newTag})...`, 'working');
    try {
      const r = await api.triggerUpdate(stackName, pending.serviceName, pending.newTag, opts);
      await onRefresh();
      say(stackName)(r.message || `Updated ${stackName} to ${pending.newTag}.`);
    } catch (err) {
      const e = err as { needsApproval?: boolean; recipeId?: string };
      if (e.needsApproval && e.recipeId) {
        say(stackName)(null);
        setApproval({ stack: stackName, pending, recipeId: e.recipeId, changed: opts.approvedRecipeId !== undefined, force: opts.force === true });
        return;
      }
      await onRefresh();
      fail(stackName)(err, 'Update failed');
    } finally {
      setUpdatingStack(null);
      setBusyFor(stackName, false);
    }
  };

  // Poll cached container CPU / RAM / volume stats + bound ports for Compose lint
  useEffect(() => {
    const loadStatsAndPorts = () => {
      void api.stats().then((r) => setFleetStats(r.stats)).catch(() => undefined);
      void api.freePort(3000).then((r) => setUsedHostPorts(r.usedPorts)).catch(() => undefined);
    };
    loadStatsAndPorts();
    const timer = setInterval(loadStatsAndPorts, 60_000);
    return () => clearInterval(timer);
  }, []);

  async function findNextFreePort() {
    const nextStart = suggestedPort ? suggestedPort.port + 1 : 3000;
    try {
      const res = await api.freePort(nextStart);
      setSuggestedPort({ port: res.freePort, usedCount: res.usedPorts.length });
    } catch {
      // ignore transient error
    }
  }

  const allTags = Array.from(new Set(stacks.flatMap((s) => s.tags))).sort();
  const stackDetectedLabels = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const s of stacks) {
      map.set(s.name, detectStackLabels(s, labelRules));
    }
    return map;
  }, [stacks, labelRules]);
  const allDetectedLabels = Array.from(new Set(Array.from(stackDetectedLabels.values()).flat())).sort();

  const statusCounts = useMemo(() => {
    let ok = 0;
    let issue = 0;
    let down = 0;
    let loose = 0;
    let updates = 0;
    let skipped = 0;
    for (const s of stacks) {
      const st = getStackStatus(s);
      if (st === 'ok') ok++;
      else if (st === 'issue') issue++;
      else if (st === 'down') down++;
      else loose++;
      if (s.pendingUpdate) updates++;
      if (activeSkips(s).length > 0) skipped++;
    }
    return { ok, issue, down, loose, updates, skipped };
  }, [stacks]);

  const filtered = stacks
    .filter((s) => {
      if (filterTier !== 'all' && s.tier !== filterTier) return false;
      if (filterStatus === 'updates' && !s.pendingUpdate) return false;
      if (filterStatus === 'skipped' && activeSkips(s).length === 0) return false;
      if (filterStatus !== 'all' && filterStatus !== 'updates' && filterStatus !== 'skipped' && getStackStatus(s) !== filterStatus) return false;
      if (filterTag !== 'all' && !s.tags.includes(filterTag)) return false;
      if (filterLabel !== 'all' && !(stackDetectedLabels.get(s.name) ?? []).includes(filterLabel)) return false;
      if (search.trim() && !s.name.toLowerCase().includes(search.trim().toLowerCase())) return false;
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'issues') {
        const rank = { issue: 0, down: 1, ok: 2, loose: 3 };
        return rank[getStackStatus(a)] - rank[getStackStatus(b)] || a.name.localeCompare(b.name);
      }
      if (sortBy === 'ram') {
        return (fleetStats?.byStack[b.name]?.memUsedBytes ?? 0) - (fleetStats?.byStack[a.name]?.memUsedBytes ?? 0);
      }
      if (sortBy === 'cpu') {
        return (fleetStats?.byStack[b.name]?.cpuPercent ?? 0) - (fleetStats?.byStack[a.name]?.cpuPercent ?? 0);
      }
      return a.name.localeCompare(b.name);
    });

  // The open stack stays open when its own change (a new tier) takes it out of the filter; the sheet closes only when the stack is gone.
  const selected = stacks.find((s) => s.name === selectedName) ?? null;
  // Unsaved edits in a stack that has gone (sync, purge, rename) are not thrown away: the sheet stays on its last known record with a notice.
  const lastSeen = useRef<StackRecord | null>(null);
  if (selected) lastSeen.current = selected;
  const gone = !!selectedName && !selected && dirtyFiles.length > 0 && lastSeen.current?.name === selectedName;
  const shown = selected ?? (gone ? lastSeen.current : null);
  useEffect(() => {
    if (selectedName && !selected && !gone) {
      setNotFound(selectedName);
      go({ view: 'stacks', stack: null }, { replace: true });
    }
  }, [selectedName, selected, gone, go]);

  /** The leave question, for Escape, a click outside, the close button and (through the route's guard) Back. True: go ahead. */
  const confirmLeave = async (): Promise<boolean> => {
    if (dirtyFiles.length === 0) return true;
    return confirmAction({
      title: `Discard unsaved changes to ${dirtyFiles.join(', ')}?`,
      description: 'Closing this stack throws away edits you have not saved.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
    });
  };
  const confirmLeaveRef = useRef(confirmLeave);
  confirmLeaveRef.current = confirmLeave;
  const hasDirty = dirtyFiles.length > 0;
  useEffect(() => {
    if (!hasDirty) return;
    setLeaveGuard(() => confirmLeaveRef.current());
    return () => setLeaveGuard(null);
  }, [hasDirty]);

  // A reload or closing the tab with unsaved edits gets the browser's own leave prompt.
  useEffect(() => {
    if (dirtyFiles.length === 0) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirtyFiles.length]);

  /** Escape, a click outside and the close button all land here. Leaving a field saves it, but unmounting a focused field does not fire its blur, so blur it first. */
  async function requestClose() {
    if (closing.current) return;
    closing.current = true;
    try {
      (document.activeElement as HTMLElement | null)?.blur();
      if (!(await confirmLeave())) return;
      go({ view: 'stacks', stack: null });
    } finally {
      closing.current = false;
    }
  }

  function selectStack(name: string) {
    setNotFound(null);
    if (name !== selectedName) go({ view: 'stacks', stack: name });
    setReloadKey((k) => k + 1);
  }

  function openNewStackModal() {
    setSuggestedPort(null);
    setNewStackOpen(true);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Stacks ({stacks.length})</h1>
          <p className="text-sm text-muted-foreground">
            Full Compose lifecycle, jailed config editor, attached images, and update tiers. Syncs every 30 seconds.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={openNewStackModal}>
            <Plus className="h-3.5 w-3.5" />
            New Stack
          </Button>
          <Button variant="outline" size="sm" className="sm:hidden" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Tools & filters{activeFilters > 0 ? ` (${activeFilters} on)` : ''}
          </Button>
          <div className={`contents ${moreOpen ? '' : 'max-sm:hidden'}`}>
          <Button variant="outline" size="sm" onClick={() => setHostImagesOpen(true)}>
            <Layers className="h-3.5 w-3.5" />
            Host Images
          </Button>
          <Button variant="outline" size="sm" onClick={() => setOrphanVolumesOpen(true)}>
            <HardDrive className="h-3.5 w-3.5" />
            Orphan Volumes
          </Button>
          <Button variant="outline" size="sm" onClick={() => setMacroOpen(true)}>
            <Tag className="h-3.5 w-3.5" />
            Label Macros
          </Button>
          <InfoTip text="Refreshes your container list right now. Quietus already checks Docker every 30s automatically." />
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              setBusy(true);
              try {
                await api.syncStacks();
                await onRefresh();
                setStatusMsg('Synced with Docker.');
              } catch (err) {
                fail(null)(err, 'Sync failed');
              } finally {
                setBusy(false);
              }
            }}
            disabled={busy}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Sync Docker Now
          </Button>
          <Button size="sm" variant="outline" onClick={() => setBulkOpen(true)}>
            <Wrench className="h-3.5 w-3.5" />
            Bulk Policy
          </Button>
          </div>
        </div>
      </div>

      <StackFilterBar
        folded={!moreOpen}
        search={search}
        setSearch={setSearch}
        filterTier={filterTier}
        setFilterTier={setFilterTier}
        filterStatus={filterStatus}
        setFilterStatus={setFilterStatus}
        sortBy={sortBy}
        setSortBy={setSortBy}
        filterTag={filterTag}
        setFilterTag={setFilterTag}
        filterLabel={filterLabel}
        setFilterLabel={setFilterLabel}
        statusCounts={statusCounts}
        allTags={allTags}
        allDetectedLabels={allDetectedLabels}
      />

      {status && !selected && <StatusBanner status={status} />}
      {notFound && (
        <div role="status" data-testid="stack-not-found" className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
          Stack {notFound} was not found. It may have been removed, or the link is wrong.
        </div>
      )}

      <StackList
        filtered={filtered}
        selectedName={selected?.name}
        queue={queue}
        updatingStack={updatingStack}
        fleetStats={fleetStats}
        stackDetectedLabels={stackDetectedLabels}
        onSelect={selectStack}
        anyStacks={stacks.length > 0}
      />

      {/* The detail is a side sheet (full width on a phone) on the shared Radix dialog. */}
      <Dialog open={!!shown} onOpenChange={(o) => !o && void requestClose()}>
        {shown && (
          <DialogContent title={nameOn(shown.name, machine)} className="top-0 right-0 left-auto h-full max-h-none w-full max-w-none translate-x-0 translate-y-0 rounded-none border-y-0 border-r-0 p-3 sm:p-5 lg:max-w-3xl">
            <Button variant="outline" size="sm" className="mb-3 lg:hidden" onClick={() => void requestClose()}>
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to stacks
            </Button>
            {gone && (
              <div role="alert" data-testid="stack-gone" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
                This stack is gone; copy your edits before you close this.
              </div>
            )}
            <StackDetail
              stack={shown}
              reloadKey={reloadKey}
              busy={busy || (busyBy[shown.name]?.n ?? 0) > 0}
              busyLabel={busyBy[shown.name]?.label ?? null}
              setBusy={(on, label) => setBusyFor(shown.name, on, label)}
              status={status && status.stack === shown.name ? status : null}
              setStatusMsg={say(shown.name)}
              setStatusError={fail(shown.name)}
              onRefresh={onRefresh}
              fleetStats={fleetStats}
              usedHostPorts={usedHostPorts}
              suggestedPort={suggestedPort}
              findNextFreePort={findNextFreePort}
              updatingStack={updatingStack}
              runUpdate={runUpdate}
              onDirtyChange={setDirtyFiles}
              tab={route.tab}
              onTabChange={(tab) => go({ tab }, { replace: true })}
            />
          </DialogContent>
        )}
      </Dialog>

      <NewStackDialog
        open={newStackOpen}
        onOpenChange={setNewStackOpen}
        busy={busy}
        setBusy={setBusy}
        onRefresh={onRefresh}
        setStatusMsg={setStatusMsg}
        usedHostPorts={usedHostPorts}
        suggestedPort={suggestedPort}
        findNextFreePort={findNextFreePort}
      />
      <HostImagesDialog open={hostImagesOpen} onOpenChange={setHostImagesOpen} busy={busy} setBusy={setBusy} />
      <OrphanVolumesDialog open={orphanVolumesOpen} onOpenChange={setOrphanVolumesOpen} busy={busy} setBusy={setBusy} />
      <LabelMacroDialog
        open={macroOpen}
        onOpenChange={setMacroOpen}
        stacks={stacks}
        stackDetectedLabels={stackDetectedLabels}
        busy={busy}
        setBusy={setBusy}
        onRefresh={onRefresh}
      />
      <BulkPolicyDialog open={bulkOpen} onOpenChange={setBulkOpen} stacks={stacks} onRefresh={onRefresh} />
      {approval && (
        <RecipeApprovalDialog
          stack={approval.stack}
          pending={approval.pending}
          recipeId={approval.recipeId}
          changed={approval.changed}
          onClose={() => {
            say(approval.stack)(`Declined: ${approval.stack} stays on ${approval.pending.currentTag}; the update stays pending.`);
            setApproval(null);
          }}
          onApprove={() => {
            const a = approval;
            setApproval(null);
            void runUpdate(a.stack, a.pending, { approvedRecipeId: a.recipeId, force: a.force });
          }}
        />
      )}
    </div>
  );
}
