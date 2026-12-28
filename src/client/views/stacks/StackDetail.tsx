import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  BookmarkPlus,
  CheckCircle2,
  FileCode2,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Network,
  RotateCcw,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { BackupRecord, FleetStatsSnapshot, PendingUpdate, StackFileItem, StackImageInfo, StackRecord } from '@shared/types';
import { forgetGaveUp } from '@shared/types';
import { findFailedUpdate, runningUpdate, wasInterrupted } from '@shared/failed-update';
import { manualMoveFor } from '@shared/manual-move';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';
import { CodeEditor } from '@/components/ui/code-editor-lazy';
import { InfoTip } from '@/components/info-tip';
import { Input, Textarea } from '@/components/inputs';
import { BriefingNote } from '@/components/briefing';
import { SkippedUpdateRow } from '@/components/skipped-update';
import { RehearsalControls } from '@/components/rehearsal-controls';
import { tierNote, waitsForApproval } from '@/lib/rehearsal';
import { api, type UpdateOptions } from '@/lib/api';
import { confirmAction, promptText } from '@/lib/confirm';
import { activeSkips, lastSkip, skippedVersion } from '@/lib/skips';
import { ProofNote } from '@/components/ProofNote';
import { backupNotes, floatingNote, formatBytes, formatRelative, putBackIfUnchanged } from '@/lib/utils';
import { lintComposeBestPractices, validateYamlLive } from '@/lib/yaml-lint';
import { LogsDialog } from './LogsDialog';
import { PurgeDialog } from './PurgeDialog';
import { SkipDialog } from './SkipDialog';
import { ReleaseNotesDialog, type ReleaseNotesData } from './ReleaseNotesDialog';
import {
  activityLine,
  API_TIERS,
  askForeignVolumes,
  BACKUP_SCHEDULES,
  COMMON_TAGS,
  type DrawerTab,
  confirmAgentLevel,
  confirmTier,
  detectStackStatefulness,
  isProtected,
  updateChoices,
  LIFECYCLE_BUSY,
  type Status,
  stoppedForBackup,
  TIER_FEEDBACK,
  TIERS,
} from './shared';
import { StackTools } from './StackTools';
import { StatusBanner } from './StatusBanner';

/** U07: says which compose label sets a field, so its controls being off explains itself. */
function SetByLabel({ label }: { label?: string }) {
  if (!label) return null;
  return (
    <Badge variant="outline" className="px-1.5 text-[0.6875rem] font-normal" title="Change it in the compose file, then recreate the stack.">
      Set by label {label}
    </Badge>
  );
}

/** The selected stack: header actions, lifecycle buttons and the Policy, Config Files and Images & Logs tabs. */
export function StackDetail(props: {
  stack: StackRecord;
  /** Bumped when the operator clicks a stack again: the detail reloads its logs, files and images. */
  reloadKey: number;
  busy: boolean;
  /** X05: what this stack is doing ("Backing up…"), so the pressed button can say so. */
  busyLabel: string | null;
  setBusy: (busy: boolean, label?: string) => void;
  status: Status | null;
  setStatusMsg: (msg: string | null, kind?: 'ok' | 'working') => void;
  setStatusError: (err: unknown, prefix?: string) => void;
  onRefresh: () => Promise<void>;
  fleetStats: FleetStatsSnapshot | null;
  usedHostPorts: number[];
  suggestedPort: { port: number; usedCount: number } | null;
  findNextFreePort: () => Promise<void>;
  /** The update clicked on this page and still running: its stack and service. */
  updatingStack: { stack: string; service: string } | null;
  runUpdate: (stackName: string, pending: PendingUpdate, opts?: UpdateOptions) => Promise<void>;
  /** X01: the files with unsaved edits, so the sheet can ask before it closes. */
  onDirtyChange: (paths: string[]) => void;
  /** X08: the open tab lives in the URL hash, so a reload and a link keep it. */
  tab: DrawerTab;
  onTabChange: (tab: DrawerTab) => void;
}) {
  const { stack: selected, reloadKey, busy, busyLabel, setBusy, status, setStatusMsg, setStatusError, onRefresh, fleetStats, usedHostPorts, suggestedPort, findNextFreePort, updatingStack, runUpdate, onDirtyChange } = props;
  const drawerTab = props.tab;
  const [customTagInput, setCustomTagInput] = useState('');
  /** X02: the note beside the tier or agent-level buttons after a save, with the value to put back. */
  const [undoNote, setUndoNote] = useState<{ group: 'tier' | 'apiTier'; text: string; previous: Partial<StackRecord>; saved: string } | null>(null);
  const [logs, setLogs] = useState<Record<string, string>>({});
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [files, setFiles] = useState<StackFileItem[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [fileDrafts, setFileDrafts] = useState<Record<string, string>>({});
  const [savedFiles, setSavedFiles] = useState<Record<string, string>>({});
  const [logsExpanded, setLogsExpanded] = useState(false);
  const logsPreRef = useRef<HTMLPreElement | null>(null);
  const [images, setImages] = useState<StackImageInfo[]>([]);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [skipping, setSkipping] = useState<PendingUpdate | null>(null);
  const [fileHistory, setFileHistory] = useState<Array<{ backupRelPath: string; sizeBytes: number; mtime: string }>>([]);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesData, setReleaseNotesData] = useState<ReleaseNotesData | null>(null);
  const [queueingAgent, setQueueingAgent] = useState(false);
  const [justQueuedStack, setJustQueuedStack] = useState<string | null>(null);
  const [probeInput, setProbeInput] = useState('');
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<{ ok: boolean; message: string } | null>(null);

  /** 0.2.2: the owner installs it here, also where the policy would send it to the agent; asked first then (a protected stack asks for its name). */
  const updateNow = async (p: PendingUpdate) => {
    const { now, routed } = updateChoices(selected, p);
    const force = routed && now;
    if (force && !waitsForApproval(p) && (p.semverDiff === 'major' || !isProtected(selected))) {
      const yes = await confirmAction({
        title: `Update ${p.serviceName} to ${p.newTag} now?`,
        description: `${p.semverDiff === 'major' ? 'This is a new major version: read its release notes first. ' : ''}Quietus installs it itself, without the agent, and puts the old version back if the new one does not come up healthy.`,
        confirmLabel: 'Update Now',
      });
      if (!yes) return;
    }
    await runUpdate(selected.name, p, force ? { force } : {});
  };
  /** 0.2.2: from `latest` to the version tag of the very image that runs now; the server finds it and checks it again. */
  const switchToVersion = async (serviceName: string, currentTag: string) => {
    setBusy(true, 'Looking up the version…');
    setStatusMsg(`Looking up which version ${serviceName} runs...`, 'working');
    try {
      const { tag, reason } = await api.versionTag(selected.name, serviceName);
      if (!tag) return setStatusError(new Error(reason ?? 'No version tag found.'));
      setStatusMsg(null);
      const yes = await confirmAction({
        title: `Switch ${serviceName} from ${currentTag} to ${tag}?`,
        description: `${tag} is the version it runs now, so the app itself does not change. Quietus makes its usual backup, recreates the container, and puts the old line back if it does not come up healthy.`,
        confirmLabel: `Switch to ${tag}`,
      });
      if (!yes) return;
      setBusy(true, 'Switching…');
      setStatusMsg(`Switching ${serviceName} to ${tag}...`, 'working');
      const r = await api.switchToVersionTag(selected.name, serviceName, tag);
      await onRefresh();
      setStatusMsg(r.message);
    } catch (err) {
      setStatusError(err, 'Switch failed');
    } finally {
      setBusy(false);
    }
  };
  const isSelf = selected.name === 'quietus' || selected.containers.some((c) => c.name === 'quietus');
  const fileContent = activeFilePath ? (fileDrafts[activeFilePath] ?? '') : '';
  const dirtyPaths = Object.keys(fileDrafts).filter((p) => fileDrafts[p] !== savedFiles[p]);
  const activeIsYaml = Boolean(activeFilePath && /\.ya?ml$/i.test(activeFilePath));
  const activeIsCompose = Boolean(activeFilePath && /^(docker-)?compose\.ya?ml$/i.test(activeFilePath));
  const activeFileCheck = useMemo(
    () => (activeIsYaml ? validateYamlLive(fileContent, activeIsCompose) : null),
    [activeIsYaml, activeIsCompose, fileContent],
  );

  useEffect(() => {
    setStatusMsg(null);
    setUndoNote(null);
    setActiveFilePath(null);
    setFileDrafts({});
    setSavedFiles({});
    void loadStack(selected.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected.name, reloadKey]);

  // The note belongs to the value it saved: once the tier or agent level is something else (another save, a sync, the API), it goes.
  useEffect(() => {
    if (undoNote && selected[undoNote.group] !== undoNote.saved) setUndoNote(null);
  }, [undoNote, selected]);

  const dirtyKey = dirtyPaths.join('\n');
  useEffect(() => {
    onDirtyChange(dirtyKey ? dirtyKey.split('\n') : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirtyKey]);
  useEffect(() => () => onDirtyChange([]), []); // eslint-disable-line react-hooks/exhaustive-deps

  // The Config Files tab shows a file: the compose file first. Runs on a tab click and on a reload of #/stacks/<name>/files.
  useEffect(() => {
    if (drawerTab !== 'files' || activeFilePath || files.length === 0) return;
    const preferred = files.find((f) => f.isCompose) ?? files[0];
    if (preferred) void openFile(selected.name, preferred.relPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawerTab, files, activeFilePath]);

  useEffect(() => {
    void api
      .stackBackups(selected.name)
      .then((b) => setBackups(b.backups))
      .catch(() => undefined);
  }, [selected]);

  useEffect(() => {
    setProbeInput(selected.httpProbeUrl ?? '');
    setProbeResult(null);
  }, [selected.name, selected.httpProbeUrl]);

  const combinedLogs = useMemo(
    () =>
      Object.entries(logs)
        .map(([k, v]) => `=== ${k} ===\n${v}`)
        .join('\n\n'),
    [logs],
  );

  // Auto-scroll logs to newest lines (bottom) whenever logs load or tab/modal opens
  useEffect(() => {
    if (drawerTab === 'images-logs' && logsPreRef.current) {
      logsPreRef.current.scrollTop = logsPreRef.current.scrollHeight;
    }
  }, [combinedLogs, drawerTab]);

  /** Reloads logs, backups, file list and images. Never touches the editor's drafts: a refresh must not throw away edits (X01). */
  async function loadStack(name: string) {
    const [l, b, f, im] = await Promise.all([
      api.stackLogs(name).catch(() => ({ logs: {} })),
      api.stackBackups(name).catch(() => ({ backups: [] })),
      api.stackFiles(name).catch(() => ({ files: [], stackDir: null })),
      api.stackImages(name).catch(() => ({ images: [] })),
    ]);
    setLogs(l.logs);
    setBackups(b.backups);
    setFiles(f.files);
    setImages(im.images);
  }

  async function openFile(stackName: string, relPath: string) {
    void api.stackFileHistory(stackName, relPath).then((r) => setFileHistory(r.backups)).catch(() => setFileHistory([]));
    // If already loaded/edited in memory, switch straight to it without losing unsaved edits!
    if (Object.prototype.hasOwnProperty.call(fileDrafts, relPath)) {
      setActiveFilePath(relPath);
      return;
    }
    setBusy(true);
    try {
      const res = await api.readStackFile(stackName, relPath);
      setActiveFilePath(res.path);
      setSavedFiles((prev) => ({ ...prev, [res.path]: res.content }));
      setFileDrafts((prev) => ({ ...prev, [res.path]: res.content }));
    } catch (err) {
      setStatusError(err, 'Could not open the file');
    } finally {
      setBusy(false);
    }
  }

  async function saveFile(recreate: boolean) {
    if (!selected || !activeFilePath) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      await api.writeStackFile(selected.name, activeFilePath, fileContent, recreate);
      setSavedFiles((prev) => ({ ...prev, [activeFilePath]: fileContent }));
      await onRefresh();
      setStatusMsg(`Saved ${activeFilePath} (with .bak snapshot)${recreate ? ' and recreated stack.' : ' (no restart).'}`);
    } catch (err) {
      setStatusError(err, 'Save failed');
    } finally {
      setBusy(false);
    }
  }

  async function saveAllDirty(recreate: boolean) {
    if (!selected || dirtyPaths.length === 0) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      // Save non-compose files (like .env) first so compose validation sees updated env vars
      const ordered = [...dirtyPaths].sort((a, b) => {
        const aCompose = /^(docker-)?compose\.ya?ml$/i.test(a) ? 1 : 0;
        const bCompose = /^(docker-)?compose\.ya?ml$/i.test(b) ? 1 : 0;
        return aCompose - bCompose;
      });
      for (let i = 0; i < ordered.length; i++) {
        const p = ordered[i]!;
        const isLast = i === ordered.length - 1;
        const content = fileDrafts[p] ?? '';
        await api.writeStackFile(selected.name, p, content, recreate && isLast);
        setSavedFiles((prev) => ({ ...prev, [p]: content }));
      }
      await onRefresh();
      setStatusMsg(`Saved ${ordered.join(', ')}${recreate ? ' and recreated stack.' : ' (no restart).'}`);
    } catch (err) {
      setStatusError(err, 'Save failed');
    } finally {
      setBusy(false);
    }
  }

  /** X05: the pressed button shows a spinner and what it is doing; every other button of the stack just waits. */
  const doing = (label: string, text: string, icon?: ReactNode) =>
    busy && busyLabel === label ? (
      <>
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        {label}
      </>
    ) : (
      <>
        {icon}
        {text}
      </>
    );

  async function runLifecycle(op: 'up' | 'recreate' | 'stop' | 'down' | 'restart' | 'pull' | 'clean-orphans') {
    if (!selected) return;
    // C02: a protected stack asks for its typed name instead (the server's 409; one box in apiFetch).
    if (op === 'down' && !isProtected(selected)) {
      const yes = await confirmAction({
        title: `Compose Down ${selected.name}?`,
        description: 'Removes the stack\'s containers and networks. Volumes and config files are kept.',
        confirmLabel: 'Compose Down',
      });
      if (!yes) return;
    }
    if (op === 'recreate' && !isProtected(selected)) {
      const yes = await confirmAction({
        title: `Force recreate ${selected.name}?`,
        description: 'Makes new containers even if nothing changed, so the stack is down for a moment. Fixes a lost network or a stuck container. Volumes and config files are kept.',
        confirmLabel: 'Force Recreate',
        tone: 'warn',
      });
      if (!yes) return;
    }
    if (op === 'clean-orphans' && !isProtected(selected)) {
      const yes = await confirmAction({
        title: `Clean orphans on ${selected.name}?`,
        description: 'Starts the stack and removes containers of this project that are no longer in its compose file. Volumes and config files are kept.',
        confirmLabel: 'Clean Orphans',
      });
      if (!yes) return;
    }
    if (op === 'stop' && !isProtected(selected)) {
      const yes = await confirmAction({
        title: `Stop ${selected.name}?`,
        description: 'Every container of the stack stops until someone starts it again. Volumes and config files are kept.',
        confirmLabel: 'Stop',
      });
      if (!yes) return;
    }
    setBusy(true, LIFECYCLE_BUSY[op]);
    setStatusMsg(null);
    try {
      try {
        await api.lifecycleOp(selected.name, op);
      } catch (err) {
        const confirmVolumes = await askForeignVolumes(err, `Start "${selected.name}" anyway and let it use that data? Quietus remembers this answer.`);
        if (!confirmVolumes) return;
        await api.lifecycleOp(selected.name, op, confirmVolumes);
      }
      await onRefresh();
      await loadStack(selected.name);
      setStatusMsg(`Completed compose ${op} on ${selected.name}.`);
    } catch (err) {
      setStatusError(err, `Compose ${op} failed`);
    } finally {
      setBusy(false);
    }
  }

  async function patchStack(name: string, patch: Partial<StackRecord>, feedback?: string) {
    await api.updateStack(name, patch);
    await onRefresh();
    if (feedback) setStatusMsg(feedback);
  }

  /** A control that saves by itself (a click, leaving a field): a refusal shows the server's reason, and `putBack` shows the stored value again. */
  function saveField(name: string, patch: Partial<StackRecord>, feedback: string, putBack?: () => void, onSaved?: () => void) {
    void patchStack(name, patch, feedback).then(onSaved).catch((err: unknown) => {
      setStatusError(err, 'Not saved');
      putBack?.();
    });
  }

  /** The note next to a control group after a save; Undo saves the previous value again, and asks first when that value raises the risk (auto-all on a stateful stack, a higher agent level). */
  function renderUndo(note: NonNullable<typeof undoNote>) {
    return (
      <div data-testid={`undo-${note.group}`} className="flex flex-wrap items-center gap-2 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-xs">
        <span>{note.text}</span>
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-[0.75rem]"
          onClick={async () => {
            const prev = note.previous;
            // Undo can raise the risk too (back to auto-all, up an agent level): the same question as a click on the button.
            if (prev.tier && !(await confirmTier(selected, prev.tier))) return;
            if (prev.apiTier && !(await confirmAgentLevel(selected, prev.apiTier))) return;
            setUndoNote(null);
            saveField(selected.name, prev, `Undone: back to ${Object.values(prev)[0] as string} on ${selected.name}.`);
          }}
        >
          Undo
        </Button>
      </div>
    );
  }

  // U07: a field a compose label sets is read-only here; `protected` can still be switched unless the label lists it.
  const byLabel = selected.labelFields ?? {};
  const tagLocked = (tag: string) => Boolean(byLabel.tags) && (tag !== 'protected' || Boolean(selected.labelTags?.includes(tag)));

  async function toggleTag(stack: StackRecord, tag: string) {
    const adding = !stack.tags.includes(tag);
    const next = adding ? [...stack.tags, tag] : stack.tags.filter((t) => t !== tag);
    saveField(stack.name, { tags: next }, `${adding ? 'Added' : 'Removed'} tag "${tag}" on ${stack.name}.`);
  }

  return (
    <>
      <Card className="border-0 bg-transparent shadow-none">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              {/* The sheet's own title already names the stack, so the header keeps only the protected badge and the compose path. */}
              {isSelf && <Badge variant="warning" className="mb-1">Self (protected)</Badge>}
              <CardDescription className="break-all">{selected.composeOverride || selected.composeFile || 'Compose path not mapped yet'}</CardDescription>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true, 'Backing up…');
                  setStatusMsg(null);
                  try {
                    const res = await api.triggerBackup(selected.name);
                    const b = await api.stackBackups(selected.name);
                    setBackups(b.backups);
                    setStatusMsg(
                      res.backup
                        ? `Data backup created (${res.backup.driver} · ${formatBytes(res.backup.sizeBytes)}).`
                        : 'Backup finished.',
                    );
                  } catch (err) {
                    setStatusError(err, 'Backup failed');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {doing('Backing up…', 'Backup', <Archive className="h-3.5 w-3.5" />)}
              </Button>
              <Button
                size="sm"
                variant={justQueuedStack === selected.name ? 'default' : 'outline'}
                disabled={queueingAgent}
                onClick={async () => {
                  setQueueingAgent(true);
                  setStatusMsg(`Queuing agent for ${selected.name}...`, 'working');
                  try {
                    const pending = selected.pendingUpdate;
                    const prompt = pending
                      ? `Operator requested agent review of release notes and update ${pending.serviceName} (${pending.currentTag} -> ${pending.newTag}) if safe and permitted.`
                      : `Operator requested agent check on ${selected.name}`;
                    await api.enqueue(selected.name, 'manual-task', prompt);
                    setJustQueuedStack(selected.name);
                    setStatusMsg(`Queued ${selected.name} for the agent (bypasses 24h circuit breaker). Watch progress in Queue & Work Log.`);
                    setTimeout(() => setJustQueuedStack((cur) => (cur === selected.name ? null : cur)), 3000);
                    await onRefresh();
                  } catch (err) {
                    setStatusError(err, 'Queue Agent failed');
                  } finally {
                    setQueueingAgent(false);
                  }
                }}
              >
                <Wrench className="h-3.5 w-3.5" />
                {queueingAgent ? 'Queuing...' : justQueuedStack === selected.name ? 'Queued ✓' : 'Queue Agent'}
              </Button>
            </div>
          </div>

          {selected.hold && (
            <div role="alert" className="mt-3 flex flex-col gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 sm:flex-1">
                <div className="font-medium text-destructive">On hold: a rollback or restore failed {formatRelative(selected.hold.since)}</div>
                <p className="mt-1 break-words text-muted-foreground">{selected.hold.reason}</p>
                <p className="mt-1 text-muted-foreground">Nothing updates or starts this stack until you check it and clear the hold.</p>
                <p className="mt-1 text-muted-foreground">Containers set to restart: always can still come back by themselves after a Docker or host restart.</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {([false, true] as const).map((start) => (
                  <Button
                    key={String(start)}
                    size="sm"
                    variant={start ? 'outline' : 'destructive'}
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.clearStackHold(selected.name, start);
                        setStatusMsg(start ? `Hold cleared on ${selected.name} and the stack started.` : `Hold cleared on ${selected.name}.`);
                      } catch (err) {
                        setStatusError(err, `${start ? 'Clear hold and start' : 'Clearing the hold'} failed`);
                      } finally {
                        try {
                          await onRefresh();
                        } finally {
                          setBusy(false);
                        }
                      }
                    }}
                  >
                    {start ? 'Clear hold and start' : 'Clear hold'}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {/* Lifecycle controls: routine ones first, the ones that stop or remove things apart (X11). */}
          <div className="mt-3 space-y-2 border-t border-border pt-3">
            <div role="group" aria-label="Routine actions" className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void runLifecycle('up')}>
                {doing(LIFECYCLE_BUSY.up, 'Up / Recreate')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || isSelf}
                title={isSelf ? 'Quietus cannot recreate itself' : 'New containers even if nothing changed (keeps volumes & files)'}
                onClick={() => void runLifecycle('recreate')}
              >
                {doing(LIFECYCLE_BUSY.recreate, 'Force Recreate')}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void runLifecycle('restart')}>
                {doing(LIFECYCLE_BUSY.restart, 'Restart')}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void runLifecycle('pull')}>
                {doing(LIFECYCLE_BUSY.pull, 'Pull')}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void runLifecycle('clean-orphans')}>
                {doing(LIFECYCLE_BUSY['clean-orphans'], 'Clean Orphans')}
              </Button>
            </div>
            <div role="group" aria-label="Dangerous actions" className="flex flex-wrap items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-2">
              <span className="mr-1 text-[0.75rem] font-medium text-destructive">Dangerous</span>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || isSelf}
                title={isSelf ? 'Quietus cannot stop itself' : 'Stop containers without removing them'}
                onClick={() => void runLifecycle('stop')}
              >
                {doing(LIFECYCLE_BUSY.stop, 'Stop')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || isSelf}
                title={isSelf ? 'Quietus cannot Compose Down itself' : 'Stop and remove stack containers (keeps volumes & files)'}
                onClick={() => void runLifecycle('down')}
              >
                {doing(LIFECYCLE_BUSY.down, 'Compose Down')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || isSelf}
                title={isSelf ? 'Quietus cannot purge itself' : 'Full cleanup: optionally remove named volumes (-v) and stack images'}
                onClick={() => setPurgeOpen(true)}
              >
                Purge...
              </Button>
            </div>
          </div>

          {/* Sub-tabs */}
          <div className="mt-3 flex flex-wrap gap-1.5 border-b border-border pb-2">
            {(
              [
                ['policy', 'Policy & Health'],
                ['files', `Config Files (${files.length})`],
                ['images-logs', `Images (${images.length}) & Logs`],
              ] as const
            ).map(([id, label]) => (
              <Button
                key={id}
                size="sm"
                variant={drawerTab === id ? 'default' : 'ghost'}
                aria-current={drawerTab === id ? 'true' : undefined}
                onClick={() => props.onTabChange(id)}
              >
                {label}
                {id === 'files' && dirtyPaths.length > 0 && (
                  <span data-testid="files-dirty-dot" title="Unsaved edits" className="ml-1.5 inline-block h-2 w-2 rounded-full bg-warn">
                    <span className="sr-only">Unsaved edits</span>
                  </span>
                )}
              </Button>
            ))}
          </div>

          {selected.activity ? (
            <div role="status" data-testid="stack-activity" className="mt-2 break-words rounded-md border border-info/40 bg-info/10 px-3 py-2 text-xs">
              {activityLine(selected)}
            </div>
          ) : (
            selected.lastUpdate && (
              <div data-testid="last-update" className="mt-2 break-words text-xs text-muted-foreground">
                Last update, {formatRelative(selected.lastUpdate.createdAt)}: <span className={selected.lastUpdate.outcome === 'updated' ? '' : 'text-warn'}>{selected.lastUpdate.summary}</span>
              </div>
            )
          )}
          {status && !(status.kind === 'working' && selected.activity) && <StatusBanner status={status} className="mt-2" />}
        </CardHeader>

        <CardContent className="space-y-5">
          {drawerTab === 'policy' && (
            <>
              {/* Issue Diagnosis Banner (surfaces Docker State.Error, OOMKilled, ExitCode, and Health.Log) */}
              {(() => {
                const diagnosed = selected.containers.filter(
                  (c) =>
                    !stoppedForBackup(selected, c) &&
                    (c.diagnosis || !(
                      c.health === 'sleeping' ||
                      (c.state === 'exited' && c.exitCode === 0) ||
                      (c.state === 'running' && c.health !== 'unhealthy')
                    )),
                );
                if (diagnosed.length === 0) return null;
                return (
                  <div className="space-y-1.5 rounded-md border border-danger/40 bg-danger/10 p-3 text-xs text-danger">
                    <div className="flex items-center gap-1.5 font-semibold text-danger">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Issue Diagnosis ({diagnosed.length} container{diagnosed.length > 1 ? 's' : ''})
                    </div>
                    {diagnosed.map((c) => (
                      <div key={c.id} className="space-y-0.5">
                        <span className="font-mono font-medium text-danger">{c.name}:</span>{' '}
                        <span className="whitespace-pre-wrap">
                          {c.diagnosis || `State "${c.state}", health "${c.health}"${c.exitCode !== null ? ` (exit ${c.exitCode})` : ''}`}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {/* Containers & Image Versions */}
              <div className="space-y-1.5">
                <div className="text-xs font-medium">Containers & Image Versions</div>
                <div className="space-y-1.5">
                  {selected.containers.map((c) => {
                    const isSelfCtn = c.name === 'quietus';
                    const isRunning = c.state === 'running';
                    return (
                      <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
                        <div className="min-w-0">
                          <span className="font-medium">{c.name}</span>
                          {stoppedForBackup(selected, c) && <span className="ml-2 text-muted-foreground">stopped for the backup, comes back by itself</span>}
                          <div className="break-all font-mono text-xs text-muted-foreground">Current: {c.image}</div>
                          {c.database && (selected.tier === 'auto-all' || selected.tier === 'auto-minor') && (
                            <div className="text-xs text-muted-foreground" data-testid="database-majors-note">
                              database: majors need you
                            </div>
                          )}
                          {(() => {
                            const waiting = (selected.pendingUpdates ?? (selected.pendingUpdate ? [selected.pendingUpdate] : [])).find((p) => p.containerName === c.name);
                            const stuck = waiting && !updateChoices(selected, waiting).agent && !updateChoices(selected, waiting).now;
                            const before = waiting && lastSkip(selected, waiting.serviceName);
                            const move = waiting && manualMoveFor(selected, waiting.serviceName, waiting.newTag);
                            return (
                              <>
                                {move && (
                                  <div className="break-words text-warn" data-testid="manual-move">
                                    {move.tag} needs its data moved by hand first: &ldquo;{move.manualMove}&rdquo; Quietus leaves it and newer versions to you.
                                  </div>
                                )}
                                {stuck && (
                                  <div className="break-words text-warn" data-testid="database-major-waits">
                                    {waiting.newTag} is a new major version of a database. Its data has to be moved first, so no button installs it.
                                  </div>
                                )}
                                {waiting && <BriefingNote stack={selected} pending={waiting} />}
                                {before && (
                                  <div className="break-words text-warn" data-testid="skipped-before">
                                    You skipped {skippedVersion(before)} on {before.skippedAt.slice(0, 10)}: {before.reason}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                          {(() => {
                            const cs = fleetStats?.byContainer[c.name];
                            if (!cs) return null;
                            return (
                              <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-[0.75rem] text-muted-foreground">
                                <span>CPU {cs.cpuPercent}%</span>
                                <span>RAM {formatBytes(cs.memUsedBytes)}</span>
                                {cs.volumeBytes > 0 && <span>Vol {formatBytes(cs.volumeBytes)}</span>}
                                {cs.writableBytes > 0 && <span>RW {formatBytes(cs.writableBytes)}</span>}
                              </div>
                            );
                          })()}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(() => {
                            // R14: each container row shows its own service's pending update.
                            const cp = (selected.pendingUpdates ?? (selected.pendingUpdate ? [selected.pendingUpdate] : [])).find((p) => p.containerName === c.name) ?? null;
                            if (!cp) return <Badge variant="outline">Tag: {c.currentTag}</Badge>;
                            const choices = updateChoices(selected, cp);
                            const sends = choices.agent;
                            return (
                            <>
                              <Badge variant="warning">Latest: {cp.newTag}</Badge>
                              {(() => {
                                const p = cp;
                                const f = findFailedUpdate(selected, { serviceName: p.serviceName, tag: p.newTag, digest: p.digest });
                                if (manualMoveFor(selected, p.serviceName, p.newTag) && !runningUpdate(selected)) return <Badge variant="destructive">Needs a manual move</Badge>;
                                return f && f !== runningUpdate(selected) ? (
                                  <Badge variant="destructive" className="min-w-0 max-w-full" title={f.message}>
                                    <span className="truncate">
                                      {f.retryAt ? `Download of ${f.tag} failed` : `Update to ${f.tag} ${wasInterrupted(f) ? 'was interrupted' : 'failed'}`} {formatRelative(f.failedAt)}
                                    </span>
                                  </Badge>
                                ) : null;
                              })()}
                              {(choices.agent || choices.now) && (
                              <Button
                                size="sm"
                                variant="default"
                                className="h-6 px-2 text-[0.75rem]"
                                // C03: a registry pending update with no digest is refused (409);
                                // the row's hold line says why.
                                disabled={busy || updatingStack !== null || Boolean(selected.activity) || Boolean(cp.heldReason)}
                                title={cp.heldReason}
                                data-testid="update-button"
                                onClick={() => {
                                  // A recipe with a cost: the server answers with the approval screen's recipe (409), never applies it.
                                  if (sends && !(choices.now && waitsForApproval(cp))) void runUpdate(selected.name, cp);
                                  else void updateNow(cp);
                                }}
                              >
                                {(updatingStack?.stack === selected.name && updatingStack.service === cp.serviceName) || runningUpdate(selected)?.serviceName === cp.serviceName
                                  ? 'Updating...'
                                  : waitsForApproval(cp)
                                    ? 'Review and approve'
                                    : sends
                                      ? 'Send to Agent'
                                      : 'Update Now'}
                              </Button>
                              )}
                              {sends && choices.now && !waitsForApproval(cp) && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-6 px-2 text-[0.75rem]"
                                  disabled={busy || updatingStack !== null || Boolean(selected.activity) || Boolean(cp.heldReason)}
                                  title="Install it here, without the agent"
                                  data-testid="update-now"
                                  onClick={() => void updateNow(cp)}
                                >
                                  Update Now
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[0.75rem]"
                                disabled={busy}
                                onClick={async () => {
                                  setBusy(true);
                                  try {
                                    const r = await api.releaseNotes(selected.name, cp.serviceName);
                                    setReleaseNotesData({ stackName: selected.name, ...r.preview });
                                    setReleaseNotesOpen(true);
                                  } catch (err) {
                                    setStatusError(err, 'Could not load the release notes');
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                Notes
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[0.75rem]"
                                disabled={busy || Boolean(selected.briefingNow)}
                                title="An AI agent reads the release notes and open bug reports, then says go, wait or move. Takes a few minutes and uses your AI plan."
                                data-testid="brief-me"
                                onClick={async () => {
                                  setStatusMsg(null);
                                  try {
                                    await api.briefUpdate(selected.name, cp.serviceName);
                                    await onRefresh();
                                  } catch (err) {
                                    setStatusError(err, 'Could not start the briefing');
                                  }
                                }}
                              >
                                {selected.briefingNow === cp.serviceName ? 'Reading up...' : 'Brief me'}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[0.75rem]"
                                disabled={busy || updatingStack !== null}
                                title="Hide this version, with a reason; a newer one is still offered"
                                onClick={() => setSkipping(cp)}
                              >
                                Skip
                              </Button>
                              <RehearsalControls key={`${selected.name}/${cp.serviceName}`} stack={selected.name} pending={cp} disabled={busy || updatingStack !== null} />
                            </>
                          );
                          })()}
                          <Badge
                            variant={
                              c.health === 'sleeping' || (c.state === 'exited' && c.exitCode === 0) || stoppedForBackup(selected, c)
                                ? 'secondary'
                                : c.state === 'running' && c.health !== 'unhealthy'
                                  ? 'success'
                                  : 'destructive'
                            }
                          >
                            {c.health === 'sleeping'
                              ? 'sleeping (sablier)'
                              : c.state === 'exited' && c.exitCode === 0
                                ? 'completed'
                                : c.health !== 'none'
                                  ? c.health
                                  : c.state}
                          </Badge>
                          {!isRunning ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 px-2 text-[0.75rem]"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true, `Starting ${c.name}…`);
                                setStatusMsg(null);
                                try {
                                  await api.containerOp(selected.name, c.name, 'start');
                                  await onRefresh();
                                  setStatusMsg(`Started container ${c.name}.`);
                                } catch (err) {
                                  setStatusError(err, 'Start failed');
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              {doing(`Starting ${c.name}…`, 'Start')}
                            </Button>
                          ) : (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[0.75rem]"
                                disabled={busy || isSelfCtn}
                                title={isSelfCtn ? 'Quietus cannot stop itself' : `Stop only ${c.name}`}
                                onClick={async () => {
                                  if (!isProtected(selected) && !(await confirmAction({ title: `Stop ${c.name}?`, description: `Only this container stops; the rest of ${selected.name} keeps running.`, confirmLabel: 'Stop' }))) return;
                                  setBusy(true, `Stopping ${c.name}…`);
                                  setStatusMsg(null);
                                  try {
                                    await api.containerOp(selected.name, c.name, 'stop');
                                    await onRefresh();
                                    setStatusMsg(`Stopped container ${c.name}.`);
                                  } catch (err) {
                                    setStatusError(err, 'Stop failed');
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                {doing(`Stopping ${c.name}…`, 'Stop')}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-[0.75rem]"
                                disabled={busy}
                                title={`Restart only ${c.name}`}
                                onClick={async () => {
                                  setBusy(true, `Restarting ${c.name}…`);
                                  setStatusMsg(null);
                                  try {
                                    await api.containerOp(selected.name, c.name, 'restart');
                                    await onRefresh();
                                    setStatusMsg(`Restarted container ${c.name}.`);
                                  } catch (err) {
                                    setStatusError(err, 'Restart failed');
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                {doing(`Restarting ${c.name}…`, 'Restart')}
                              </Button>
                            </>
                          )}
                        </div>
                        {/* C03: the server says the tag floats (registry.ts imageFloats); the note takes its own line. */}
                        {floatingNote(c) && (
                          <div
                            data-testid="floating-note"
                            className="flex basis-full items-start gap-1.5 rounded-sm border-l-2 border-warn/60 bg-muted/40 px-2 py-1 text-[0.75rem] leading-snug text-foreground/80"
                          >
                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" aria-hidden />
                            <div className="min-w-0 space-y-1">
                              <div>{floatingNote(c)}</div>
                              {selected.tier !== 'pinned' && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-6 px-2 text-[0.75rem]"
                                  disabled={busy || updatingStack !== null || Boolean(selected.activity)}
                                  data-testid="switch-version-tag"
                                  onClick={() => void switchToVersion(c.serviceName, c.currentTag)}
                                >
                                  Switch to a version tag
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {activeSkips(selected).length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium">Skipped ({activeSkips(selected).length})</div>
                  {activeSkips(selected).map((k) => (
                    <SkippedUpdateRow key={`${k.update.serviceName}/${k.update.newTag}`} skip={k}>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[0.75rem]"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setStatusMsg(null);
                          try {
                            const r = await api.endSkip(selected.name, k.update.serviceName, k.update.newTag);
                            await onRefresh();
                            setStatusMsg(r.message);
                          } catch (err) {
                            setStatusError(err, 'Could not offer it again');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Offer again
                      </Button>
                    </SkippedUpdateRow>
                  ))}
                </div>
              )}

              <StackTools key={selected.name} stack={selected} busy={busy} />

              {!!selected.labelWarnings?.length && (
                <div data-testid="label-warnings" className="space-y-1 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" aria-hidden /> Compose labels
                  </div>
                  {selected.labelWarnings.map((w) => (
                    <p key={w} className="break-words text-foreground/80">{w}</p>
                  ))}
                </div>
              )}

              {/* Update Tier */}
              <div className="space-y-2">
                {(() => {
                  const hint = detectStackStatefulness(selected);
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-1.5 font-medium">
                        Update Tier <InfoTip text="Pick how hands-off you want this app to be. Takes effect immediately." />
                        <SetByLabel label={byLabel.tier} />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Badge variant={hint.variant} className="px-1.5 text-[0.6875rem]">
                          {hint.label}
                        </Badge>
                        <span className="text-[0.75rem] text-muted-foreground">{hint.suggestedTier}</span>
                      </div>
                    </div>
                  );
                })()}
                <div className="flex flex-wrap gap-1.5">
                  {TIERS.map((tier) => (
                    <Button
                      key={tier}
                      size="sm"
                      variant={selected.tier === tier ? 'default' : 'outline'}
                      disabled={Boolean(byLabel.tier)}
                      onClick={async () => {
                        if (!(await confirmTier(selected, tier))) return;
                        const text = tierNote(selected.pendingUpdate, tier, TIER_FEEDBACK[tier]);
                        saveField(selected.name, { tier }, '', undefined, () => setUndoNote({ group: 'tier', text, previous: { tier: selected.tier }, saved: tier }));
                      }}
                    >
                      {tier}
                    </Button>
                  ))}
                </div>
                {undoNote?.group === 'tier' && renderUndo(undoNote)}
              </div>

              {/* Behavior & Custom Organizational Tags */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  Behavior & Custom Tags{' '}
                  <InfoTip text="Built-in tags change behavior (blue-green, protected, http-probe, no-auto-heal). Custom tags (like overwatch, media, dev-space) are purely for grouping and filtering." />
                  <SetByLabel label={byLabel.tags} />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {COMMON_TAGS.map((tag) => (
                    <Button
                      key={tag}
                      size="sm"
                      variant={selected.tags.includes(tag) ? 'secondary' : 'outline'}
                      disabled={tagLocked(tag)}
                      onClick={() => void toggleTag(selected, tag)}
                    >
                      {selected.tags.includes(tag) ? '✓ ' : '+ '}
                      {tag}
                    </Button>
                  ))}
                  {selected.tags
                    .filter((t) => !COMMON_TAGS.includes(t))
                    .map((tag) => (
                      <Button key={tag} size="sm" variant="secondary" disabled={tagLocked(tag)} onClick={() => void toggleTag(selected, tag)}>
                        #{tag}{tagLocked(tag) ? '' : ' ×'}
                      </Button>
                    ))}
                </div>
                {!byLabel.tags && <div className="flex max-w-sm gap-2 pt-1">
                  <Input
                    className="min-w-0"
                    value={customTagInput}
                    onChange={(e) => setCustomTagInput(e.target.value)}
                    placeholder="Add custom label (e.g. overwatch, dev-space, media)"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const clean = customTagInput.trim().toLowerCase().replace(/[^a-z0-9._:-]/g, '-');
                        if (clean && !selected.tags.includes(clean)) {
                          setCustomTagInput('');
                          void toggleTag(selected, clean);
                        }
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const clean = customTagInput.trim().toLowerCase().replace(/[^a-z0-9._:-]/g, '-');
                      if (clean && !selected.tags.includes(clean)) {
                        setCustomTagInput('');
                        void toggleTag(selected, clean);
                      }
                    }}
                  >
                    Add Tag
                  </Button>
                </div>}
              </div>

              {/* API Permission Level */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  Agent Permission Level <InfoTip text="How much power a sandboxed agent gets on this stack. Customize L0–L3 under Agents & API." />
                </div>
                <div className="flex gap-1.5">
                  {API_TIERS.map((lvl) => (
                    <Button
                      key={lvl}
                      size="sm"
                      variant={selected.apiTier === lvl ? 'default' : 'outline'}
                      onClick={async () => {
                        if (!(await confirmAgentLevel(selected, lvl))) return;
                        const text = `Saved: future agent runs on ${selected.name} capped at ${lvl}.`;
                        saveField(selected.name, { apiTier: lvl }, '', undefined, () => setUndoNote({ group: 'apiTier', text, previous: { apiTier: selected.apiTier }, saved: lvl }));
                      }}
                    >
                      {lvl}
                    </Button>
                  ))}
                </div>
                {undoNote?.group === 'apiTier' && renderUndo(undoNote)}
              </div>

              {/* Advanced settings (X11): collapsed until asked for. */}
              <details className="rounded-md border border-border" data-testid="advanced-settings">
                <summary className="cursor-pointer px-3 py-2 text-xs font-medium">Advanced settings: health probe, log pattern, runbook, backup schedule</summary>
                <div className="space-y-3 border-t border-border p-3">
                  {/* Health probes & Runbook */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-1 text-xs font-medium">
                          HTTP Health Probe URL <InfoTip text="Optional URL Quietus pings to confirm the app is actually answering. Use Auto-detect to probe published ports, or Test to verify before saving." />
                        </label>
                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[0.75rem]"
                            disabled={probeBusy || Boolean(byLabel.httpProbeUrl)}
                            onClick={async () => {
                              setProbeBusy(true);
                              setProbeResult(null);
                              try {
                                const res = await api.detectProbe(selected.name);
                                if (res.found && res.url) {
                                  setProbeInput(res.url);
                                  await patchStack(selected.name, { httpProbeUrl: res.url }, `Auto-detected & saved HTTP probe: ${res.url}`);
                                  setProbeResult({ ok: true, message: `Detected ${res.url} (HTTP ${res.status ?? 'OK'}, ${res.latencyMs ?? 0}ms)` });
                                } else {
                                  setProbeResult({ ok: false, message: res.error || 'No responding HTTP endpoint found.' });
                                }
                              } catch (err) {
                                setProbeResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
                              } finally {
                                setProbeBusy(false);
                              }
                            }}
                          >
                            {probeBusy ? '...' : 'Auto-detect'}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[0.75rem]"
                            disabled={probeBusy || !probeInput.trim()}
                            onClick={async () => {
                              setProbeBusy(true);
                              setProbeResult(null);
                              try {
                                const res = await api.testProbe(selected.name, probeInput.trim());
                                setProbeResult({
                                  ok: res.ok,
                                  message: res.ok
                                    ? `Reachable: HTTP ${res.status} (${res.latencyMs}ms)`
                                    : `Failed: ${res.error || `HTTP ${res.status}`} (${res.latencyMs}ms)`,
                                });
                              } catch (err) {
                                setProbeResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
                              } finally {
                                setProbeBusy(false);
                              }
                            }}
                          >
                            Test
                          </Button>
                        </div>
                      </div>
                      {byLabel.httpProbeUrl && <div><SetByLabel label={byLabel.httpProbeUrl} /></div>}
                      <Input
                        value={probeInput}
                        disabled={Boolean(byLabel.httpProbeUrl)}
                        onChange={(e) => setProbeInput(e.target.value)}
                        placeholder="http://192.168.x.x:8080/health"
                        onBlur={() => {
                          const nextVal = probeInput.trim() || null;
                          if (nextVal !== (selected.httpProbeUrl ?? null)) {
                            const sent = probeInput;
                            const stored = selected.httpProbeUrl ?? '';
                            saveField(selected.name, { httpProbeUrl: nextVal }, 'Saved HTTP probe.', () =>
                              setProbeInput((cur) => putBackIfUnchanged(cur, sent, stored)),
                            );
                          }
                        }}
                      />
                      {probeResult && (
                        <div
                          className={`rounded px-2 py-1 text-[0.75rem] ${
                            probeResult.ok
                              ? 'border border-ok/40 bg-ok/10 text-ok'
                              : 'border border-danger/40 bg-danger/10 text-danger'
                          }`}
                        >
                          {probeResult.ok ? '✓ ' : '✗ '}
                          {probeResult.message}
                        </div>
                      )}
                    </div>
                    <div className="space-y-1">
                      <label className="flex items-center gap-1 text-xs font-medium">
                        Log Error Pattern <InfoTip text="Optional regex checked against recent logs to catch specific fatal errors." />
                      </label>
                      <Input
                        defaultValue={selected.logRegex ?? ''}
                        placeholder="FATAL|disk image malformed"
                        onBlur={(e) => {
                          const el = e.currentTarget;
                          const sent = el.value;
                          const stored = selected.logRegex ?? '';
                          saveField(selected.name, { logRegex: sent.trim() || null }, 'Saved log pattern.', () => {
                            el.value = putBackIfUnchanged(el.value, sent, stored);
                          });
                        }}
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="flex items-center gap-1 text-xs font-medium">
                      Operator Runbook <InfoTip text="Plain-English hints the agent reads before touching this stack." />
                    </label>
                    <Textarea
                      defaultValue={selected.runbook}
                      placeholder="Add upgrade hints or quirks for this stack..."
                      // A refused runbook keeps what was typed (long notes are not thrown away); the message says it is not saved.
                      onBlur={(e) => saveField(selected.name, { runbook: e.target.value }, 'Saved runbook notes.')}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[0.75rem] text-muted-foreground">Schedule:</span>
                      <SetByLabel label={byLabel.backupSchedule} />
                      {BACKUP_SCHEDULES.map((sch) => (
                        <Button
                          key={sch.id}
                          size="sm"
                          className="h-6 px-2 text-[0.75rem]"
                          variant={(selected.backupSchedule || 'off') === sch.id ? 'default' : 'outline'}
                          disabled={Boolean(byLabel.backupSchedule)}
                          onClick={() =>
                            saveField(
                              selected.name,
                              { backupSchedule: sch.id },
                              `Backup schedule for ${selected.name} set to ${sch.label}.`,
                            )
                          }
                        >
                          {sch.label}
                        </Button>
                      ))}
                    </div>
                    {selected.lastScheduledBackupAt && (
                      <div className="text-[0.75rem] text-muted-foreground">
                        Last scheduled backup: {formatRelative(selected.lastScheduledBackupAt)}
                      </div>
                    )}
                  </div>
                </div>
              </details>

              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    Data Backups ({backups.length})
                    <InfoTip text="Volume and database snapshots stored under /backups. Config file .bak snapshots are saved automatically inside the stack folder whenever you edit files." />
                  </div>
                </div>
                {backups.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No volume/DB backups recorded yet (click Backup above to create one).</p>
                ) : (
                  // R07 round 3 P3-2: a record whose Restic forget Quietus gave up on stays visible past the first 4, with a retry.
                  [...backups.slice(0, 4), ...backups.slice(4).filter(forgetGaveUp)].map((b) => (
                    <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5 text-xs">
                      <div className="min-w-0">
                        {b.driver} ({b.backend}) · <code>{b.fromTag}</code>
                        <ProofNote backup={b} />
                        {backupNotes(b).map((n) => (
                          <div key={n} className="break-words text-[0.75rem] text-muted-foreground">
                            {n}
                          </div>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">
                          {formatBytes(b.sizeBytes)} · {formatRelative(b.createdAt)}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[0.75rem]"
                          disabled={busy}
                          onClick={async () => {
                            if (!isProtected(selected)) {
                              const yes = await confirmAction({
                                title: `Restore backup onto ${selected.name}?`,
                                description: `Puts this backup back onto ${selected.name}.`,
                                details: [`Taken ${new Date(b.createdAt).toLocaleString()}`, `Size ${formatBytes(b.sizeBytes)}`, `Kind ${b.driver}, from tag ${b.fromTag}`, 'This replaces current data; anything written since the backup is lost.'],
                                confirmLabel: 'Restore backup',
                              });
                              if (!yes) return;
                            }
                            setBusy(true, `Restoring ${b.id.slice(0, 8)}…`);
                            setStatusMsg(null);
                            try {
                              await api.restoreBackup(selected.name, b.id);
                              setStatusMsg(`Restored backup ${b.id.slice(0, 8)} onto ${selected.name}.`);
                            } catch (err) {
                              setStatusError(err, 'Restore failed');
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {doing(`Restoring ${b.id.slice(0, 8)}…`, 'Restore', <RotateCcw className="h-3 w-3" />)}
                        </Button>
                        {forgetGaveUp(b) && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[0.75rem]"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              setStatusMsg(null);
                              try {
                                const r = await api.retryForget(selected.name, b.id);
                                setStatusMsg(r.removed > 0 ? `Restic forget ran; ${r.removed} restore point(s) dropped.` : 'Restic forget tried again; see the work log.');
                              } catch (err) {
                                setStatusError(err, 'Retry failed');
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            Retry forget
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {drawerTab === 'files' && (
            <div className="space-y-3">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <FileCode2 className="h-3.5 w-3.5" /> Jailed Stack Config Files
                <InfoTip text="Only text config files (< 1 MB) inside this stack's folder appear here. Every save writes a .bak snapshot and validates compose YAML first." />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {files.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No editable config files found for this stack under /stacks.</p>
                ) : (
                  files.map((f) => {
                    const isDirty = Object.prototype.hasOwnProperty.call(fileDrafts, f.relPath) && fileDrafts[f.relPath] !== savedFiles[f.relPath];
                    return (
                      <Button
                        key={f.relPath}
                        size="sm"
                        variant={activeFilePath === f.relPath ? 'default' : 'outline'}
                        onClick={() => void openFile(selected.name, f.relPath)}
                      >
                        {f.relPath}
                        {isDirty && <span className="ml-1 inline-block h-2 w-2 rounded-full bg-warn" title="Unsaved edits" />}
                      </Button>
                    );
                  })
                )}
              </div>
              {activeFilePath && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono text-muted-foreground">{activeFilePath}</span>
                      {activeFileCheck &&
                        (activeFileCheck.ok ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-ok/15 px-2 py-0.5 text-[0.75rem] text-ok">
                            <CheckCircle2 className="h-3 w-3" /> Valid YAML
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-2 py-0.5 text-[0.75rem] text-danger">
                            <AlertTriangle className="h-3 w-3" /> YAML Error{activeFileCheck.line ? ` (line ${activeFileCheck.line})` : ''}
                          </span>
                        ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {fileHistory.length > 0 && (
                        <select
                          className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                          value=""
                          onChange={async (e) => {
                            const bak = e.target.value;
                            if (!bak || !selected || !activeFilePath) return;
                            if (!isProtected(selected)) {
                              const yes = await confirmAction({
                                title: `Restore ${activeFilePath} from ${bak}?`,
                                description: 'The current file is saved to a new .bak first.',
                                confirmLabel: 'Restore file',
                                tone: 'warn',
                              });
                              if (!yes) return;
                            }
                            setBusy(true);
                            try {
                              const r = await api.restoreStackFile(selected.name, activeFilePath, bak);
                              setFileDrafts((prev) => ({ ...prev, [activeFilePath]: r.content }));
                              setSavedFiles((prev) => ({ ...prev, [activeFilePath]: r.content }));
                              const hist = await api.stackFileHistory(selected.name, activeFilePath);
                              setFileHistory(hist.backups);
                              setStatusMsg(`Restored ${activeFilePath} from ${bak}.`);
                            } catch (err) {
                              setStatusError(err, 'Restore failed');
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <option value="">History ({fileHistory.length} .bak)</option>
                          {fileHistory.slice(0, 10).map((h) => (
                            <option key={h.backupRelPath} value={h.backupRelPath}>
                              Restore {formatRelative(h.mtime)} ({formatBytes(h.sizeBytes)})
                            </option>
                          ))}
                        </select>
                      )}
                      {activeIsCompose && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            const tplName = await promptText({
                              title: 'Save as template',
                              description: 'Save this compose file as a custom template.',
                              input: { label: 'Template name', initial: `${selected.name} template` },
                              confirmLabel: 'Save template',
                              tone: 'warn',
                            });
                            if (!tplName) return;
                            await api.saveTemplate({
                              name: tplName,
                              description: `Saved from stack ${selected.name}`,
                              composeYaml: fileContent,
                              envTemplate: fileDrafts['.env'] ?? '',
                            });
                            setStatusMsg(`Saved custom template "${tplName}". Available in + New Stack.`);
                          }}
                        >
                          <BookmarkPlus className="h-3.5 w-3.5" />
                          Save as Template
                        </Button>
                      )}
                      {suggestedPort && (
                        <span className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-foreground">
                          Free port: <strong>{suggestedPort.port}</strong>
                        </span>
                      )}
                      <Button size="sm" variant="outline" onClick={() => void findNextFreePort()}>
                        <Network className="h-3.5 w-3.5" />
                        Find Free Port
                      </Button>
                    </div>
                  </div>
                  <CodeEditor
                    value={fileContent}
                    onChange={(val) => setFileDrafts((prev) => ({ ...prev, [activeFilePath]: val }))}
                    language={activeIsYaml ? 'yaml' : 'plain'}
                    errorLine={activeFileCheck && !activeFileCheck.ok ? activeFileCheck.line : undefined}
                    onQuickFix={
                      activeFileCheck && !activeFileCheck.ok && activeFileCheck.fixedText
                        ? () => setFileDrafts((prev) => ({ ...prev, [activeFilePath]: activeFileCheck.fixedText! }))
                        : undefined
                    }
                    minHeight="240px"
                    maxHeight="420px"
                  />
                  {activeFileCheck && !activeFileCheck.ok && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                      <div>
                        <div className="font-semibold">{activeFileCheck.hint}</div>
                        {activeFileCheck.rawMessage !== activeFileCheck.hint && (
                          <div className="mt-0.5 font-mono text-[0.75rem] text-danger">{activeFileCheck.rawMessage}</div>
                        )}
                      </div>
                      {activeFileCheck.fixedText && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => setFileDrafts((prev) => ({ ...prev, [activeFilePath]: activeFileCheck.fixedText! }))}
                        >
                          Fix Line (Alt+Enter)
                        </Button>
                      )}
                    </div>
                  )}
                  {activeFileCheck && activeFileCheck.ok && activeIsCompose && (() => {
                    const ownPorts = selected.containers.flatMap((ct) =>
                      ct.ports.map((p) => Number(p.split('->')[0])).filter((n) => Number.isInteger(n) && n > 0),
                    );
                    const warns = lintComposeBestPractices(fileContent, usedHostPorts, ownPorts);
                    if (warns.length === 0) return null;
                    return (
                      <div className="space-y-1 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
                        <div className="font-semibold">Compose Best-Practices Warnings (non-blocking)</div>
                        {warns.map((w, i) => (
                          <div key={i}>• {w}</div>
                        ))}
                      </div>
                    );
                  })()}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" disabled={busy || (activeFileCheck !== null && !activeFileCheck.ok)} onClick={() => void saveFile(false)}>
                      Save File (no restart)
                    </Button>
                    <Button size="sm" disabled={busy || (activeFileCheck !== null && !activeFileCheck.ok)} onClick={() => void saveFile(true)}>
                      Save & Recreate Stack
                    </Button>
                    {dirtyPaths.length > 1 && (
                      <Button size="sm" variant="outline" disabled={busy || (activeFileCheck !== null && !activeFileCheck.ok)} onClick={() => void saveAllDirty(true)}>
                        Save All ({dirtyPaths.length}) & Recreate
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {drawerTab === 'images-logs' && (
            <div className="space-y-5">
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <Layers className="h-3.5 w-3.5" /> Attached Images ({images.length})
                  <InfoTip text="Images matching this stack's repositories. Unused older tags can be safely removed right here." />
                </div>
                {images.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No matching images found.</p>
                ) : (
                  <div className="space-y-1.5">
                    {images.map((img) => {
                      const tag = img.repoTags[0] ?? img.id.slice(7, 19);
                      const unused = img.inUseBy.length === 0 && !img.reservedReason;
                      return (
                        <div key={img.id} className="flex items-center justify-between gap-2 rounded border border-border px-3 py-2 text-xs">
                          <div>
                            <div className="font-mono text-xs">{tag}</div>
                            <div className="text-xs text-muted-foreground">
                              {formatBytes(img.sizeBytes)} ·{' '}
                              {img.inUseBy.length > 0 ? (
                                `In use by ${img.inUseBy.join(', ')}`
                              ) : img.reservedReason ? (
                                <span data-testid="stack-image-reserved">
                                  <Badge variant="outline" className="mr-1 text-xs">Reserved</Badge>
                                  {img.reservedReason}
                                </span>
                              ) : (
                                'Unused old tag (not referenced by any container)'
                              )}
                            </div>
                          </div>
                          {unused && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Delete image ${tag}`}
                              onClick={async () => {
                                if (!isProtected(selected) && !(await confirmAction({ title: `Delete image ${tag}?`, description: 'Removes this unused image from the host (docker rmi without -f). A container still using it blocks the removal.', confirmLabel: 'Delete image' }))) return;
                                setBusy(true);
                                setStatusMsg(null);
                                try {
                                  await api.removeStackImage(selected.name, tag);
                                  const im = await api.stackImages(selected.name);
                                  setImages(im.images);
                                  setStatusMsg(`Removed unused image ${tag}.`);
                                } catch (err) {
                                  setStatusError(err, 'Remove failed');
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-danger" />
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-medium">
                    <Terminal className="h-3.5 w-3.5" /> Recent Container Logs (newest at bottom)
                  </span>
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setLogsExpanded(true)}>
                      <Maximize2 className="h-3.5 w-3.5" />
                      Expand
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void loadStack(selected.name)}>
                      Reload logs
                    </Button>
                  </div>
                </div>
                <pre
                  ref={logsPreRef}
                  className="max-h-96 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-muted-foreground"
                >
                  {combinedLogs || 'Click Reload logs to fetch native Docker logs.'}
                </pre>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      <ReleaseNotesDialog open={releaseNotesOpen} onOpenChange={setReleaseNotesOpen} data={releaseNotesData} />
      <LogsDialog
        open={logsExpanded}
        onOpenChange={setLogsExpanded}
        stackName={selected.name}
        combinedLogs={combinedLogs}
        onReload={() => void loadStack(selected.name)}
      />
      <SkipDialog stackName={selected.name} pending={skipping} onClose={() => setSkipping(null)} busy={busy} setBusy={setBusy} setStatusMsg={setStatusMsg} onRefresh={onRefresh} />
      <PurgeDialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        stack={selected}
        busy={busy}
        setBusy={setBusy}
        setStatusMsg={setStatusMsg}
        onRefresh={onRefresh}
        onPurged={() => loadStack(selected.name)}
      />
    </>
  );
}
