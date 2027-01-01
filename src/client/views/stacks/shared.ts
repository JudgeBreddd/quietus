import { confirmAction } from '@/lib/confirm';
import { runningUpdate } from '@shared/failed-update';
import { formatRelative } from '@/lib/utils';
import type { ApiAccessTier, BackupSchedule, LabelRule, PendingUpdate, StackRecord, UpdateTier } from '@shared/types';

// Constants and pure helpers the Stacks screen's list, detail and dialogs share (moved out of StacksView.tsx, X11).

export const BACKUP_SCHEDULES: Array<{ id: BackupSchedule; label: string }> = [
  { id: 'off', label: 'Off' },
  { id: 'every-12h', label: 'Every 12h' },
  { id: 'daily-03', label: 'Daily 03:00' },
  { id: 'weekly-sun-03', label: 'Weekly Sun 03:00' },
];

/**
 * 0.2.2: what the owner can do with a waiting update. `agent`: the policy sends it to the agent. `now`: Quietus can install
 * it on a click; never a new major of a database, whose data has to move. `move`: Quietus moves that data itself (0.3.0).
 */
export function updateChoices(stack: StackRecord, p: Pick<PendingUpdate, 'semverDiff' | 'databaseHold' | 'move'>): { agent: boolean; now: boolean; routed: boolean; move: boolean } {
  if (p.move) return { agent: false, now: false, routed: false, move: true };
  const routed =
    stack.tier === 'agent-only' ||
    (p.semverDiff === 'major' && stack.tier !== 'auto-all') ||
    (p.databaseHold === 'major' && stack.tier !== 'unassigned' && stack.tier !== 'pinned');
  return { agent: routed && !isProtected(stack), now: p.databaseHold !== 'major', routed, move: false };
}

export const TIERS: UpdateTier[] = ['unassigned', 'auto-all', 'auto-minor', 'agent-only', 'pinned'];
export const API_TIERS: ApiAccessTier[] = ['L0', 'L1', 'L2', 'L3'];
export const isProtected = (stack: StackRecord) => stack.tags.includes('protected');

export const COMMON_TAGS = ['blue-green', 'protected', 'shadow-dry-run', 'window:02-05', 'http-probe', 'no-auto-heal'];

export const TIER_FEEDBACK: Record<UpdateTier, string> = {
  unassigned: 'Moved to Unassigned: Quietus will watch health only and never touch this stack.',
  'auto-all': 'Saved as auto-all: Quietus will automatically update any new version (patch, minor, or major). A new major version of a database is moved on a copy first.',
  'auto-minor': 'Saved as auto-minor: Quietus will auto-update patches/minors (with backup + rollback) and queue an agent for majors and for updates it cannot classify (a tag such as latest, which names no version). A protected stack gets the small ones too; the rest wait for you.',
  'agent-only': 'Saved as agent-only: Every update will be handled by a sandboxed agent with release notes and backup.',
  pinned: 'Saved as pinned: Quietus will ignore update alerts for this stack.',
};

export type DrawerTab = 'policy' | 'files' | 'images-logs';

/**
 * r01b: the server refused because the stack would use another project's volumes. Asks the operator; returns exactly
 * the names the server listed (it refuses again if its list changed meanwhile), or null when declined. Rethrows any
 * other error.
 */
export async function askForeignVolumes(err: unknown, question: string): Promise<string[] | null> {
  const e = err as { code?: string; volumes?: string[] };
  if (e.code !== 'foreign-volumes' || !e.volumes?.length) throw err;
  const yes = await confirmAction({ title: 'Use data that belongs to another project?', description: (err as Error).message, details: [question], confirmLabel: 'Use it anyway' });
  return yes ? e.volumes : null;
}

export function detectStackStatefulness(stack: StackRecord): { label: string; suggestedTier: string; variant: 'warning' | 'secondary' | 'outline' } {
  for (const c of stack.containers) {
    if (/postgres|pgvector|vectorchord/i.test(c.image)) {
      return { label: 'Postgres DB', suggestedTier: 'Suggested: auto-minor or agent-only', variant: 'warning' };
    }
    if (/mysql|mariadb/i.test(c.image)) {
      return { label: 'MySQL/MariaDB', suggestedTier: 'Suggested: auto-minor or agent-only', variant: 'warning' };
    }
  }
  for (const c of stack.containers) {
    if (c.mounts.some((m) => m.destination.includes('data') || m.destination.includes('config'))) {
      return { label: 'Stateful Volume', suggestedTier: 'Suggested: auto-minor (backs up volume first)', variant: 'secondary' };
    }
  }
  return { label: 'Stateless', suggestedTier: 'Suggested: auto-minor or auto-all (+ blue-green)', variant: 'outline' };
}

/** X10: the one tier the inbox suggests: a database waits for an agent, anything else updates on its own for minor versions. */
export function suggestedTierId(stack: StackRecord): UpdateTier {
  return stack.containers.some((c) => /postgres|pgvector|vectorchord|mysql|mariadb/i.test(c.image)) ? 'agent-only' : 'auto-minor';
}

export function detectStackLabels(stack: StackRecord, rules: LabelRule[]): string[] {
  const matched = new Set<string>();
  for (const c of stack.containers) {
    const labels = c.labels ?? {};
    for (const rule of rules) {
      if (!(rule.labelKey in labels)) continue;
      if (!rule.matchValue || String(labels[rule.labelKey]).toLowerCase() === rule.matchValue.toLowerCase()) {
        matched.add(rule.badge);
      }
    }
  }
  return Array.from(matched).sort();
}

/** 'loose' = a container that is not part of a compose stack; Quietus does not manage it, so it is never counted as a stack needing attention. */
export type StackStatus = 'ok' | 'issue' | 'down' | 'loose';

/** 0.2.2: down because Quietus itself stopped it for the backup of an update that runs now. */
export const stoppedForBackup = (s: StackRecord, c: { name: string; state: string }) => c.state !== 'running' && Boolean(s.activity?.stopped?.includes(c.name));

/** 0.2.2: what the operations that hold a stack are called on screen; one not listed is a short lifecycle action. */
const OPERATIONS: Record<string, string> = {
  update: 'Updating',
  'auto-update': 'Updating',
  'scheduled-update': 'Updating',
  backup: 'Backing up',
  restore: 'Restoring a backup',
  'start-after-backup': 'Starting containers that a backup had stopped',
  purge: 'Removing this stack',
};

/** 0.2.2: what Quietus is doing on this stack right now, as one plain line. */
export function activityLine(s: StackRecord): string {
  const a = s.activity;
  if (!a) return '';
  const update = runningUpdate(s);
  const what = update ? `Updating ${update.serviceName} to ${update.tag}` : (OPERATIONS[a.op] ?? `Working on it (${a.op.replace(/-/g, ' ')})`);
  return `${what}${a.step ? `: ${a.step}` : ''}. Started ${formatRelative(a.startedAt)}.`;
}

/** The containers of a stack that are not running cleanly: not stopped by the owner, not by Quietus for a backup, not asleep, not a clean exit, not a healthy runner. */
export const issueContainers = (s: StackRecord) =>
  s.containers.filter(
    (c) =>
      !s.operatorStopped?.[c.name] &&
      !stoppedForBackup(s, c) &&
      c.health !== 'sleeping' &&
      !(c.state === 'exited' && c.exitCode === 0) &&
      !(c.state === 'running' && c.health !== 'unhealthy'),
  );

export const getStackStatus = (s: StackRecord): StackStatus => {
  // R05: a held stack is never "ok", even with every container cleanly stopped. The row's "on hold" badge says so for a
  // loose container too, so it is counted as an issue and not as loose (p17 carry a).
  if (s.hold) return 'issue';
  if (s.composeFile === null) return 'loose';
  // R11: a container the owner stopped is not an issue; every container stopped by the owner is down.
  if (s.containers.length === 0 || s.containers.every((c) => s.operatorStopped?.[c.name])) return 'down';
  return issueContainers(s).length === 0 ? 'ok' : 'issue';
};

/** X02: auto-all lets major versions install unasked, so on a stack that keeps data it asks first. True to go ahead. */
export async function confirmTier(stack: StackRecord, tier: UpdateTier): Promise<boolean> {
  if (tier !== 'auto-all' || stack.tier === 'auto-all') return true;
  const hint = detectStackStatefulness(stack);
  if (hint.label === 'Stateless') return true;
  return confirmAction({
    title: `Set tier to auto-all on ${stack.name}?`,
    description: `${stack.name} looks stateful (${hint.label}).`,
    details: ['Major versions will install without asking.', 'Quietus takes a backup first, but a major upgrade can change the data format. A new major version of a database is tried on a copy first, and undone if anything is missing.', hint.suggestedTier],
    confirmLabel: 'Set auto-all',
    tone: 'warn',
  });
}

/** X02: a higher agent level gives sandboxed agents more power on the stack, so raising it asks; lowering it does not. */
export async function confirmAgentLevel(stack: StackRecord, level: ApiAccessTier): Promise<boolean> {
  if (API_TIERS.indexOf(level) <= API_TIERS.indexOf(stack.apiTier)) return true;
  return confirmAction({
    title: `Raise agent level of ${stack.name} to ${level}?`,
    description: `Now ${stack.apiTier}. Sandboxed agents working on this stack get what ${level} allows (see Agents & API).`,
    confirmLabel: `Raise to ${level}`,
    tone: 'warn',
  });
}

/** X05: what the pressed lifecycle button reads while its operation runs. */
export const LIFECYCLE_BUSY = {
  up: 'Starting…',
  recreate: 'Rebuilding…',
  stop: 'Stopping…',
  down: 'Removing…',
  restart: 'Restarting…',
  pull: 'Downloading…',
  'clean-orphans': 'Cleaning…',
} as const;

/** What the main button reads while it works. */
export const MAIN_BUSY = { 'clear-hold': 'Starting it again…', start: LIFECYCLE_BUSY.up, wake: LIFECYCLE_BUSY.up, restart: LIFECYCLE_BUSY.restart, update: 'Updating…', backup: 'Backing up…' } as const;

export const OP_NAME = { up: 'Start', recreate: 'Rebuild', stop: 'Stop', down: 'Remove', restart: 'Restart', pull: 'Download', 'clean-orphans': 'Remove leftovers' } as const;
export const OP_DONE = { up: 'Started', recreate: 'Rebuilt', stop: 'Stopped', down: 'Removed, with its data kept:', restart: 'Restarted', pull: 'Downloaded the newest build for', 'clean-orphans': 'Removed the leftovers of' } as const;

/** X05: what the screen says about the last action. `stack` is the stack it belongs to (null: the whole list), so a late answer never shows on another stack. */
export interface Status {
  kind: 'ok' | 'working' | 'error';
  text: string;
  /** The raw reason with the tags stripped, behind "Show details". */
  details?: string;
  stack: string | null;
}

/** X05: a failure as one plain sentence with a next step; the raw reason (HTML pages, long or multi-line output, cleaned of tags) goes behind "Show details". */
export function describeFailure(err: unknown, prefix?: string): { text: string; details?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const hadTags = /<[^>]+>/.test(raw);
  const clean = raw.replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const lead = prefix ?? 'That did not work';
  if (hadTags || clean.includes('\n') || clean.length > 160) {
    return { text: `${lead}. Check the Queue & Work Log, then try again.`, details: clean };
  }
  return { text: `${prefix ? `${prefix}: ` : ''}${clean.replace(/[.!?]+$/, '')}. Try again, or check the Queue & Work Log.` };
}
