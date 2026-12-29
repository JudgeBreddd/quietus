/**
 * 0.3.0: the three messages about moves: it is done, it was undone, an update has waited too long for the owner. Problems go to
 * every channel (escalate); a finished move only to phones and browsers. Everything else is in the work log, unsaid.
 */
import type { PendingUpdate, StackRecord, UpdateWait } from '../../shared/types.js';
import type { PushWord } from '../push.js';
import type { StackUpdater } from '../updater.js';
import type { MoveRow } from './store.js';

export function moveMessages(d: { updater: Pick<StackUpdater, 'escalate' | 'push'>; getStack: (name: string) => StackRecord | undefined; uiUrl: string }) {
  const tell = (name: string, word: PushWord, reason: string): void => {
    const s = d.getStack(name);
    if (s) void d.updater.escalate({ stackName: s.name, tier: s.tier, apiTier: s.apiTier, reason, uiUrl: d.uiUrl }, word).catch(() => undefined);
  };
  const what = (r: MoveRow): string => `The move of ${r.service} to ${r.toImage.split('@')[0]}`;
  const undone = (r: MoveRow): void =>
    r.back ? tell(r.stack, 'move-undone', `${what(r)} was undone and the old version runs again: ${r.note ?? ''}`) : tell(r.stack, 'rollback-failed', `${what(r)} failed, and the old version did not come back: ${r.note ?? ''}`);
  return {
    moved: (r: MoveRow): void => void d.updater.push?.raise('moved', r.stack),
    undone,
    /** Cut off by a stop of Quietus and undone at start-up: the same message. */
    recovered: undone,
    checkFailed: (r: MoveRow): void => tell(r.stack, 'update-failed', `${what(r)}: the check a day later found a problem: ${r.note ?? ''}. Nothing was undone; the undo copy is kept.`),
    longWait: (s: StackRecord, p: PendingUpdate, w: UpdateWait): void => tell(s.name, 'long-wait', `${p.serviceName} ${p.currentTag} -> ${p.newTag} has waited since ${w.since.slice(0, 10)}. ${w.why} ${w.ends}`),
  };
}
