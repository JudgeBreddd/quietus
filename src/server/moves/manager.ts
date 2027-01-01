/** 0.3.0: finding, proving and doing a move, joined to the stacks Quietus knows. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ProviderEntry, StackRecord } from '../../shared/types.js';
import { OperationConflictError, type OperationLockManager } from '../locks.js';
import { LOCK_KEY, newRehearsalId, stackComposeArgs } from '../rehearsal/runner.js';
import { type LiveDeps, LiveMoves, type LiveStack, PROOF_MAX_H, proofOf } from './live.js';
import type { MoveReport } from './engine.js';
import { outsideLook } from './outside.js';
import { MoveSessions, ownMove, type MoveSessionDeps } from './session.js';
import type { MoveRow, MoveStore } from './store.js';

export interface MoveManagerDeps extends Omit<MoveSessionDeps, 'locate' | 'locks'> {
  locks: OperationLockManager;
  store: MoveStore;
  stacksDir: string;
  getStack: (name: string) => StackRecord | undefined;
  listStacks: () => StackRecord[];
  log: LiveDeps['log'];
  checkFailed?: LiveDeps['checkFailed'];
  recovered?: LiveDeps['recovered'];
  now?: () => number;
  fault?: LiveDeps['fault'];
}

export class MoveManager {
  readonly sessions: MoveSessions;
  readonly live: LiveMoves;

  constructor(private readonly deps: MoveManagerDeps) {
    this.sessions = new MoveSessions({ ...deps, locate: (s) => this.locate(s) });
    this.live = new LiveMoves({
      run: deps.run, image: deps.selfImage, owner: deps.owner, store: deps.store, settle: deps.settle, log: deps.log,
      rehearsalDir: () => deps.settings().rehearsalDir ?? '', settleMaxS: () => deps.settings().rehearsalSettleMaxS ?? 300,
      look: (name) => this.look(name), outside: (row) => this.outside(row), mentioned: (row) => this.mentioned(row),
      tryOn: (row, hooks) => this.sessions.tryOn(this.stack(row.stack), row.move, () => undefined, undefined, hooks),
      ...(deps.checkFailed ? { checkFailed: deps.checkFailed } : {}), ...(deps.recovered ? { recovered: deps.recovered } : {}),
      ...(deps.now ? { now: deps.now } : {}), ...(deps.fault ? { fault: deps.fault } : {}),
    });
  }

  private stack(name: string): StackRecord {
    const s = this.deps.getStack(name);
    if (!s) throw new Error(`stack ${name} not found`);
    return s;
  }

  private locate(stack: StackRecord): { composeFile: string; stackDir: string; composeArgs: string[] } {
    const args = stackComposeArgs(this.deps.stacksDir, stack);
    const files = args.filter((_, i) => args[i - 1] === '-f');
    const composeFile = files[0];
    // ponytail: one compose file. With an override file the edit would have to know which of them sets what.
    if (!composeFile || files.length !== 1) throw new Error(`${stack.name} uses ${files.length} compose files; a move needs exactly one`);
    const i = args.indexOf('--project-directory');
    return { composeFile, stackDir: i >= 0 ? (args[i + 1] ?? '') : path.dirname(composeFile), composeArgs: args };
  }

  private async look(name: string): Promise<LiveStack> {
    const stack = this.stack(name);
    const at = this.locate(stack);
    const out = await this.deps.run(['compose', ...at.composeArgs, 'ps', '-a', '--format', 'json'], 60_000);
    // One object per line, or one list, by Compose version.
    const list = out.trim().startsWith('[') ? (JSON.parse(out) as { Service: string; Name: string; State: string }[]) : out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { Service: string; Name: string; State: string });
    const running = list.filter((c) => c.State === 'running' || c.State === 'restarting').map((c) => c.Name);
    const asleep = stack.containers.filter((c) => c.health === 'sleeping' && !running.includes(c.name)).map((c) => c.name);
    return { ...at, containers: Object.fromEntries(list.map((c) => [c.Service, c.Name])), running, asleep };
  }

  /** Why someone else's use of the data holds this move, or null. */
  private async outside(row: MoveRow): Promise<string | null> {
    const s = this.stack(row.stack);
    const dropped = row.move.steps.flatMap((x) => (x.type === 'drop-mount' ? (s.containers.find((c) => c.serviceName === x.service)?.mounts ?? []).filter((m) => m.destination === x.target).map((m) => m.source) : []));
    const folders = [...new Set([...row.report.folders.flatMap((f) => (f.from ? [f.from] : [])), ...dropped])];
    const dirs = this.deps.settings().moveScanDirs ?? [];
    const look = await outsideLook({ stack: s.name, folders, files: row.report.oldFiles, containers: [], stacks: this.deps.listStacks(), scanDirs: [this.deps.stacksDir, ...dirs], ownDir: this.locate(s).stackDir });
    const ok = new Set(this.deps.settings().moveOutsideOk ?? []);
    const hits = look.hits.filter((h) => !ok.has(`${s.name} ${h.where}`));
    if (hits.length) return `something else reads this app's data: ${hits.slice(0, 3).map((h) => h.where).join(', ')}${hits.length > 3 ? ` and ${hits.length - 3} more` : ''}`;
    const blind = dirs.filter((d) => look.unread.includes(path.resolve(d)));
    return blind.length ? `Quietus cannot look in ${blind.join(', ')} for scripts that read this app's data` : null;
  }

  /** Who still names an undo folder: any container, compose file or script, the app's own included. */
  private async mentioned(row: MoveRow): Promise<string | null> {
    const look = await outsideLook({ stack: '', folders: row.undoDirs, files: [], containers: [], stacks: this.deps.listStacks(), scanDirs: [this.deps.stacksDir, ...(this.deps.settings().moveScanDirs ?? [])], ownDir: '' });
    return look.hits[0]?.where ?? null;
  }

  private save(o: Pick<MoveRow, 'stack' | 'service' | 'toImage' | 'by' | 'state' | 'move' | 'report' | 'proof' | 'note'>): MoveRow {
    return this.deps.store.save({ ...o, id: newRehearsalId(), made: [], undoDirs: [], retired: [], filled: [], createdAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(), reopenedAt: null, checkedAt: null });
  }

  /** Read before a try: an edit made while it runs makes the proof stale, as it should. */
  private proof(stack: StackRecord): string {
    const at = this.locate(stack);
    const env = path.join(at.stackDir, '.env');
    return proofOf(readFileSync(at.composeFile, 'utf8'), existsSync(env) ? readFileSync(env, 'utf8') : '');
  }

  /** Finds a move for this update and keeps it: `proven`, or `waits` with the reason. A busy host throws and keeps nothing. */
  async prove(o: { stack: string; service: string; to: string; helperImage: string; providers: ProviderEntry[] }): Promise<MoveRow> {
    try {
      const stack = this.stack(o.stack);
      const proof = this.proof(stack);
      const f = await this.sessions.find({ ...o, stack });
      if ('none' in f) return this.wait(o, f.none, f.last);
      return this.save({ stack: o.stack, service: o.service, toImage: o.to, by: f.by, state: 'proven', move: f.move, report: f.report, proof, note: null });
    } catch (e) {
      if (e instanceof OperationConflictError) throw e;
      return this.wait(o, e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e));
    }
  }

  /** A move that was found earlier is tried once more on today's data; no agent is asked again. */
  readonly again = {
    stale: (row: MoveRow): boolean => (this.deps.now?.() ?? Date.now()) - Date.parse(row.createdAt) > PROOF_MAX_H * 3_600_000 || this.proof(this.stack(row.stack)) !== row.proof,
    run: async (row: MoveRow): Promise<MoveRow> => {
      const stack = this.stack(row.stack);
      const proof = this.proof(stack);
      const report = await this.sessions.rehearse(stack, row.move);
      return report.result === 'passed' ? this.save({ ...row, state: 'proven', report, proof, note: null }) : this.wait(row, report.reason ?? 'the move did not pass', report);
    },
  };

  /** Kept with its reason, so nobody looks for it twice and the owner can read why. A move that was found stays with it. */
  wait(o: MoveRow | { stack: string; service: string; to: string }, why: string, last: MoveReport | null = null): MoveRow {
    const none: MoveReport = { result: 'failed', reason: why, same: [], lost: [], refuse: [], folders: [], seconds: 0, sources: [], oldFiles: [], output: [] };
    const row = 'move' in o
      ? this.deps.store.save({ ...o, state: 'waits', note: why, report: last ?? o.report, createdAt: new Date(this.deps.now?.() ?? Date.now()).toISOString() })
      : this.save({ stack: o.stack, service: o.service, toImage: o.to, by: ownMove(o.stack, o.service, this.deps.getStack(o.stack)?.containers.find((c) => c.serviceName === o.service)?.image ?? '', o.to) ? 'quietus' : 'agent', state: 'waits', move: { v: 1, stack: o.stack, service: o.service, steps: [], losses: [] }, report: last ?? none, proof: '', note: why });
    this.deps.log(row, 'info', `The move of ${row.service} to ${row.toImage.split('@')[0]} waits`, why);
    return row;
  }

  /** The real move. Both locks are held before the app is stopped, so nothing can make it wait half-way. */
  apply(row: MoveRow): Promise<{ row: MoveRow } | { refused: string }> {
    const { locks } = this.deps;
    return locks.withStackLock(row.stack, 'move', () => locks.withGlobalLock(LOCK_KEY, `move of ${row.stack}`, () => this.live.apply(row)));
  }

  /** One row's work under its stack's lock; a busy stack is left for the next round. */
  private readonly lock = (stack: string, fn: () => Promise<unknown>): Promise<unknown> =>
    this.deps.locks.withStackLock(stack, 'move', fn).catch((e: unknown) => {
      if (!(e instanceof OperationConflictError)) console.error(`[quietus] move of ${stack}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    });

  /** At start-up. The locks are taken before this returns, so nothing else gets at a stack that was cut off half-way. */
  recover(): Promise<number> {
    return this.live.recover(this.lock);
  }

  /** The check a day later, and undo copies past their time. */
  async daily(): Promise<void> {
    await this.live.nextDay(this.lock);
    await this.live.clean(this.lock);
  }
}
