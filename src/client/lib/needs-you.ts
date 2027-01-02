import { configuredChannels } from '@shared/alert-channels';
import type { OverviewMetrics, PendingUpdate, QueueItem, QuietusSettings, StackRecord } from '@shared/types';
import { stackFace } from '@/lib/stack-face';
import { getStackStatus } from '@/views/stacks/shared';

/**
 * 0.3.0: everything on the home page that needs the owner, worst first: what is wrong, why, and one button that fixes it
 * or opens the place to fix it. An empty list shows nothing at all.
 */
export type NeedAct =
  | { do: 'start' | 'restart' | 'clear-hold'; stack: string }
  | { do: 'open'; stack: string }
  | { do: 'settings' }
  | { do: 'test-alerts'; channels: ReturnType<typeof configuredChannels>[number]['id'][] }
  | { do: 'suggest' };

export interface Need {
  id: string;
  kind: 'app' | 'alerts' | 'backups' | 'level' | 'update';
  tone: 'danger' | 'warn' | 'info';
  stack?: string;
  says: string;
  why?: string;
  button: string;
  act: NeedAct;
}

export function needsYou(d: { stacks: StackRecord[]; queue: QueueItem[]; metrics: Pick<OverviewMetrics, 'backupPileUp' | 'notifyFailing'>; settings: QuietusSettings | null; newApps: StackRecord[]; agents?: boolean }): Need[] {
  const out: Need[] = [];
  const agents = d.agents ?? true;
  /** An agent has it or will. Where none runs the job waits, and the owner is still the one to act. */
  const handed = (stack: string) => agents && d.queue.some((q) => q.stackName === stack && q.status !== 'escalated');
  for (const s of d.stacks) {
    if (s.activity || getStackStatus(s) !== 'issue') continue;
    const f = stackFace(s, agents);
    const act = f.main?.action;
    if (act !== 'start' && act !== 'restart' && act !== 'clear-hold') continue;
    const why = [f.more, handed(s.name) ? 'An agent is already on it.' : ''].filter(Boolean).join(' ');
    out.push({ id: `app/${s.name}`, kind: 'app', tone: 'danger', stack: s.name, says: f.says, ...(why ? { why } : {}), button: f.main!.label, act: { do: act, stack: s.name } });
  }
  if (d.metrics.notifyFailing.length && d.settings) {
    const settings = d.settings;
    out.push({
      id: 'alerts', kind: 'alerts', tone: 'danger', says: `Alerts are not reaching ${d.metrics.notifyFailing.join(' or ')}: the last one failed.`,
      why: 'If something breaks now, you do not hear about it there.', button: 'Send a test',
      act: { do: 'test-alerts', channels: configuredChannels(settings).filter((c) => settings[c.status]?.ok === false).map((c) => c.id) },
    });
  }
  for (const p of d.metrics.backupPileUp) {
    out.push({
      id: `backups/${p.stack}`, kind: 'backups', tone: 'warn', stack: p.stack, says: `Old backups are not being removed: ${p.records} are kept${p.snapshots === null ? '' : `, and ${p.snapshots} Restic snapshots`}.`,
      why: 'They keep using disk. The app\'s page shows them; the work log says why they stayed.', button: 'Open its backups', act: { do: 'open', stack: p.stack },
    });
  }
  if (d.newApps.length) {
    const n = d.newApps.length;
    out.push({
      id: 'level', kind: 'level', tone: 'warn', says: n === 1 ? `${d.newApps[0]!.name} is new and has no update level yet.` : `${n} apps have no update level yet.`,
      why: 'Quietus only watches until you pick one. You can pick per app below, and undo.', button: n === 1 ? 'Use the suggestion' : 'Use the suggestions', act: { do: 'suggest' },
    });
  }
  // Updates that only the owner can end; the ones Quietus or an agent handles are not news.
  const waits: { s: StackRecord; p: PendingUpdate }[] = d.stacks
    .filter((s) => s.tier !== 'unassigned' && !s.hold && !s.activity)
    .flatMap((s) => (s.pendingUpdates ?? []).filter((p) => p.wait?.owner && !handed(s.name)).map((p) => ({ s, p })));
  for (const { s, p } of waits.sort((a, b) => a.p.detectedAt.localeCompare(b.p.detectedAt))) {
    const part = p.serviceName === s.name ? '' : `${p.serviceName} `;
    const movesOff = p.databaseHold === 'major' && !p.move && d.settings?.rehearsalDir === '';
    out.push({
      id: `update/${s.name}/${p.serviceName}`, kind: 'update', tone: 'info', stack: s.name, says: p.newTag === p.currentTag ? `A new build of ${part}${p.newTag} waits for you.` : `${part}${p.currentTag} to ${p.newTag} waits for you.`,
      why: `${p.wait!.why} ${p.wait!.ends}`, ...(movesOff ? { button: 'Open Settings', act: { do: 'settings' } } : { button: 'Open it', act: { do: 'open', stack: s.name } }),
    });
  }
  return out;
}
