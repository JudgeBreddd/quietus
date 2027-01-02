/**
 * 0.3.0: which pending updates are moves, and when one runs. An update is a move when a Postgres gets a new major
 * version, when an earlier try or its briefing said something has to be moved first. One search per version: what it
 * found is kept, and a search that found nothing waits with its reason.
 */
import { manualMoveFor } from '../../shared/manual-move.js';
import type { PendingUpdate, ProviderEntry, QuietusSettings, StackRecord, UpdateMark, UpdateWait } from '../../shared/types.js';
import { type MoveFacts, isLongWait, moveAgainAt, waitOf } from '../../shared/waits.js';
import { installsByItself } from '../by-itself.js';
import { databaseHold, postgresMove } from '../database-guard.js';
import { isProtected } from '../guard.js';
import { OperationConflictError } from '../locks.js';
import { parseImageRef } from '../registry.js';
import { briefedAsMove, decideUpdateAction, isWithinUpdateWindow, stepSize } from '../watchers.js';
import type { MoveManager } from './manager.js';
import type { MoveRow, MoveStore } from './store.js';

/** The database an agent may add when an app stops keeping its own file. */
const HELPER = 'postgres:18-alpine';

export function wantsMove(stack: StackRecord, p: PendingUpdate): boolean {
  if (postgresMove(stack, p) || manualMoveFor(stack, p.serviceName, p.newTag)) return true;
  return briefedAsMove(stack, p);
}

export interface MoveSchedulerDeps {
  manager: Pick<MoveManager, 'prove' | 'again' | 'apply' | 'wait'>;
  store: MoveStore;
  getStack: (name: string) => StackRecord | undefined;
  listStacks: () => StackRecord[];
  settings: () => QuietusSettings;
  /** False on a helper: agents run on the main Quietus only. */
  agents: boolean;
  /** The agents a search may use; none when the owner did not switch them on for failed updates. */
  providers: (clicked: boolean) => ProviderEntry[];
  digest: (image: string) => Promise<{ digest: string } | { error: string }>;
  /** After the app runs on the new version: the pending update goes, and the way back to the old image with it. */
  /** Why a protected app may not move yet: no backup of it was restored in a copy lately. Null: it may. */
  backupNot: (stack: string) => string | null;
  /** The release page of this update, or null. */
  link: (stack: StackRecord, p: PendingUpdate) => string | null;
  /** One wait the owner has to end has lasted too long; said once per version. */
  longWait: (stack: StackRecord, p: PendingUpdate, wait: UpdateWait) => void;
  moved: (row: MoveRow) => void;
  undone: (row: MoveRow) => void;
  changed: () => void;
}

export class MoveScheduler {
  private ticking = false;
  private readonly busy = new Set<string>();
  constructor(private readonly deps: MoveSchedulerDeps) {}

  /** The stack whose move is being looked for or done now. */
  running(stack: string): boolean {
    return this.busy.has(stack);
  }

  /** Why no move can be tried here at all, or null. */
  off(): string | null {
    return this.deps.settings().rehearsalDir ? null : 'moves are off: no rehearsal folder is set (Settings, Rehearsed updates)';
  }

  /** One round over every stack, one move at a time. Returns how many apps it moved. */
  async tick(now: () => Date = () => new Date()): Promise<number> {
    if (this.ticking || this.off() || this.deps.settings().watchOnly) return 0;
    this.ticking = true;
    let n = 0;
    try {
      for (const { name } of this.deps.listStacks()) {
        for (const { serviceName } of this.deps.getStack(name)?.pendingUpdates ?? []) {
          // Read again each time: the last move may have taken an hour.
          const s = this.deps.getStack(name);
          const p = s?.pendingUpdates?.find((x) => x.serviceName === serviceName);
          if (!s || !p || !this.mayByItself(s, now()) || !wantsMove(s, p) || this.deps.settings().watchOnly) continue;
          const r = await this.one(s, p, false, now).catch((e: unknown) => {
            if (!(e instanceof OperationConflictError)) console.error(`[quietus] move of ${name}/${serviceName}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
            return null;
          });
          if (r?.state === 'reopened') n += 1;
        }
      }
    } finally {
      this.ticking = false;
    }
    return n;
  }

  private mayByItself(s: StackRecord, at: Date): boolean {
    return this.movesByItself(s) && isWithinUpdateWindow(s.tags, at).allowed;
  }

  /** mayByItself, the window apart. */
  private movesByItself(s: StackRecord): boolean {
    return s.tier === 'auto-all' && !s.hold && !s.operatorStopped && !this.guarded(s);
  }

  private guarded(s: StackRecord): string | null {
    return isProtected(s) ? this.deps.backupNot(s.name) : null;
  }

  private facts(s: StackRecord, p: PendingUpdate): MoveFacts | null {
    const { row, undone } = s.containers.some((c) => c.serviceName === p.serviceName && c.image) ? this.deps.store.version(s.name, p.serviceName, this.image(s, p)) : { row: null, undone: 0 };
    return row && { state: row.state, note: row.note, createdAt: row.createdAt, by: row.by, found: row.move.steps.length > 0, undone };
  }

  /** Why this update waits, for the page; null when it runs at the next check. `open`: as if its window were open. */
  wait(s: StackRecord, p: PendingUpdate, now = new Date(), open = false): UpdateWait | null {
    const win = isWithinUpdateWindow(s.tags, now);
    return waitOf(s, p, {
      now: now.getTime(), watchOnly: this.deps.settings().watchOnly, isMove: wantsMove(s, p), movesOff: this.off(), moving: this.busy.has(s.name), move: this.facts(s, p),
      decision: decideUpdateAction(s, { ...p, image: '' }), closedWindow: open || win.allowed ? null : (win.windowTag?.replace(/^window:/i, '') ?? null), backupNot: this.guarded(s), link: this.deps.link(s, p), agents: this.deps.agents,
    });
  }

  /**
   * 0.3.1: the label in the lists. By itself only when the code that installs (or moves) says so and nothing else holds it;
   * a download or a move that Quietus tries again on its own counts. `recipeWaits`: its recipe waits for a click.
   */
  mark(s: StackRecord, p: PendingUpdate, recipeWaits: boolean, now = new Date()): UpdateMark {
    const move = wantsMove(s, p);
    const wait = this.wait(s, p, now, true);
    const at = Math.max(now.getTime(), wait?.next ? Date.parse(wait.next) : 0);
    const rule = move ? this.movesByItself(s) && !this.off() : installsByItself(s, p, at) && !recipeWaits;
    const byItself = rule && !this.deps.settings().watchOnly && (!wait || !!wait.next);
    const window = isWithinUpdateWindow(s.tags, now).windowTag?.replace(/^window:/i, '');
    const major = move || stepSize(s, p) === 'major' || databaseHold(s, p) === 'major';
    return { kind: major ? 'major' : byItself ? 'itself' : 'choice', byItself, ...(window ? { window } : {}) };
  }

  /** One message for each wait that only the owner can end and that has lasted too long. */
  longWaits(now = new Date()): number {
    let n = 0;
    for (const s of this.deps.listStacks()) {
      for (const p of s.pendingUpdates ?? []) {
        const w = this.wait(s, p, now);
        if (!w || !isLongWait(w, now.getTime()) || !this.deps.store.sayOnce(s.name, p.serviceName, p.newTag)) continue;
        this.deps.longWait(s, p, w);
        n += 1;
      }
    }
    return n;
  }

  /** The owner's click: at once, whatever the hour, and again after a wait or an undo. Null: it has started. */
  start(stack: StackRecord, p: PendingUpdate): string | null {
    const no = this.off() ?? this.guarded(stack) ?? (this.busy.has(stack.name) ? `a move of ${stack.name} is already running` : null);
    if (no) return no;
    if (!stack.containers.some((c) => c.serviceName === p.serviceName && c.image)) return `${p.serviceName} has no container, so its image is not known`;
    void this.one(stack, p, true).catch((e: unknown) => {
      const why = e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e);
      this.deps.manager.wait({ stack: stack.name, service: p.serviceName, to: this.image(stack, p) }, why);
      this.deps.changed();
    });
    return null;
  }

  private image(stack: StackRecord, p: PendingUpdate): string {
    const image = stack.containers.find((c) => c.serviceName === p.serviceName)?.image ?? '';
    if (!image) throw new Error(`${p.serviceName} has no container, so its image is not known`);
    const bare = image.split('@')[0] ?? '';
    const tag = parseImageRef(bare).tag;
    return `${tag && bare.endsWith(`:${tag}`) ? bare.slice(0, -tag.length - 1) : bare}:${p.newTag}`;
  }

  private async one(stack: StackRecord, p: PendingUpdate, clicked: boolean, now: () => Date = () => new Date()): Promise<MoveRow | null> {
    if (this.busy.has(stack.name)) return null;
    this.busy.add(stack.name);
    try {
      const { manager, store } = this.deps;
      const image = this.image(stack, p);
      const { row: known } = store.version(stack.name, p.serviceName, image);
      const facts = this.facts(stack, p);
      const again = facts && moveAgainAt(facts);
      if (known && known.state !== 'proven' && !clicked && !(again && again <= now().getTime())) return null;
      this.deps.changed();
      let row = known && (known.state === 'proven' || known.state === 'waits' || known.state === 'undone') && known.move.steps.length ? known : null;
      if (row && (row.state !== 'proven' || manager.again.stale(row))) row = await manager.again.run(row);
      else if (!row) {
        const to = await this.deps.digest(image);
        // The registry did not answer: no verdict, the next round asks again.
        if ('error' in to) throw new Error(`${image}: ${to.error}`);
        const helper = await this.deps.digest(HELPER);
        row = await manager.prove({ stack: stack.name, service: p.serviceName, to: `${image}@${to.digest}`, helperImage: 'digest' in helper ? `${HELPER}@${helper.digest}` : '', providers: this.deps.providers(clicked) });
      }
      if (row.state !== 'proven') return row;
      // A search can outlast the window, and the owner may have changed the rules meanwhile: then the next night.
      const s = this.deps.getStack(stack.name);
      if (!s || s.hold || this.guarded(s) || (!clicked && (this.deps.settings().watchOnly || !this.mayByItself(s, now())))) return row;
      const r = await manager.apply(row);
      if ('refused' in r) return manager.wait(row, r.refused);
      if (r.row.state === 'reopened') this.deps.moved(r.row);
      else this.deps.undone(r.row);
      return r.row;
    } finally {
      this.busy.delete(stack.name);
      this.deps.changed();
    }
  }
}
