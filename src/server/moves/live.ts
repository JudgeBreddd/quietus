/**
 * 0.3.0: a move on the real app. The old data folder is never written, so until the app is open again an undo is: the old
 * compose file and `.env` back, the old version started, the folders this move made removed. Once it is open again Quietus
 * never undoes by itself: that would lose what was added since.
 */
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REHEARSAL_LABEL } from '../rehearsal/copy-def.js';
import { type DockerRun, helperArgs } from '../rehearsal/helper.js';
import { comparePg, lossKind } from './compare.js';
import type { Fault, MoveDeps, MoveReport, PassedStage, StageDatabase } from './engine.js';
import { pgEmpty, pgSnapshot, psqlArgs, type Sql } from './snapshot.js';
import type { MoveRow, MoveStore } from './store.js';

const HOUR = 3_600_000;
export const PROOF_MAX_H = 48;
export const CHECK_AFTER_H = 20;
export const UNDO_KEEP_DAYS = 30;

export interface LiveStack {
  stackDir: string;
  composeFile: string;
  /** `-p <project> -f <file> --project-directory <dir>`. */
  composeArgs: string[];
  /** service -> container, whether it runs or not. */
  containers: Record<string, string>;
  /** The containers that run now. */
  running: string[];
  /** The containers Sablier put to sleep. */
  asleep: string[];
}

export interface LiveDeps {
  run: DockerRun;
  image: () => Promise<string>;
  owner: string;
  store: MoveStore;
  rehearsalDir: () => string;
  look: (stack: string) => Promise<LiveStack>;
  settle: MoveDeps['settle'];
  settleMaxS: () => number;
  /** The phase 2 engine on the stopped data, in a scratch folder that is gone afterwards. */
  tryOn: (row: MoveRow, hooks: Pick<MoveDeps, 'fault' | 'passed'>) => Promise<MoveReport>;
  /** What else reads the app's data now: a hit is a reason not to start. */
  outside: (row: MoveRow) => Promise<string | null>;
  /** Who still names an undo folder of this move, or null. */
  mentioned: (row: MoveRow) => Promise<string | null>;
  log: (row: MoveRow, outcome: 'info' | 'resolved' | 'rolled-back' | 'error', summary: string, details: string) => void;
  /** The check a day later found a problem. */
  checkFailed?: (row: MoveRow) => void;
  /** A move that a stop of Quietus cut off was undone at start-up. */
  recovered?: (row: MoveRow) => void;
  say?: (line: string) => void;
  now?: () => number;
  fault?: (step: Fault) => void;
}

/** Runs one row's work; the server's own takes the stack's lock around it. */
export type Around = (stack: string, fn: () => Promise<unknown>) => Promise<unknown>;
const bare: Around = (_stack, fn) => fn();

export const proofOf = (composeText: string, envText: string): string => createHash('sha256').update(composeText).update('\0').update(envText).digest('hex');
const readText = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0]?.replace(/^Command failed: .*/, 'a docker command failed').slice(0, 300) ?? '';

/** Whole or not at all, with the owner and mode the file had. */
export function replaceFile(file: string, text: string): void {
  const st = existsSync(file) ? statSync(file) : null;
  const tmp = `${file}.quietus-new`;
  writeFileSync(tmp, text, { mode: 0o600, flush: true });
  if (st) {
    chmodSync(tmp, st.mode & 0o7777);
    chownSync(tmp, st.uid, st.gid);
  }
  renameSync(tmp, file);
}

export class LiveMoves {
  constructor(private readonly deps: LiveDeps) {}
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
  private async sh(row: MoveRow, binds: { source: string; target: string; readonly?: boolean }[], script: string, ...args: string[]): Promise<string> {
    return this.deps.run(helperArgs(row.id, await this.deps.image(), binds, ['sh', '-c', script, 'sh', ...args], this.deps.owner), 3_600_000);
  }
  private up(live: LiveStack, ...only: string[]): Promise<string> {
    return this.deps.run(['compose', ...live.composeArgs, 'up', '-d', ...(only.length ? only : ['--remove-orphans'])], 1_200_000);
  }
  private sql(container: string, user: string): Sql {
    return (db, q) => this.deps.run(psqlArgs(container, user, db, q), 1_800_000);
  }
  private async healthy(live: LiveStack): Promise<string | null> {
    const services = Object.keys(live.containers);
    if (!services.length) return 'the app has no containers';
    const up = await this.deps.settle(services.map((s) => live.containers[s] ?? ''), services, this.deps.settleMaxS());
    const down = up.filter((s) => !s.settled).map((s) => s.service);
    return down.length ? `${down.join(', ')} did not come up` : null;
  }

  /** An app that was asleep or stopped before the move goes back to that. */
  private async asleep(before: LiveStack, now: LiveStack): Promise<void> {
    if (!before.running.length) await this.deps.run(['stop', '-t', '60', ...Object.values(now.containers)], 300_000);
  }

  /** Why this move may not start now, or null. Nothing has been stopped when this answers. */
  async refusal(row: MoveRow, live: LiveStack): Promise<string | null> {
    if (row.state !== 'proven') return `the move is already ${row.state}`;
    const h = (this.now() - Date.parse(row.createdAt)) / HOUR;
    if (h > PROOF_MAX_H) return `it was tried ${Math.floor(h)} hours ago; it is tried again first`;
    if (proofOf(readText(live.composeFile), readText(path.join(live.stackDir, '.env'))) !== row.proof) return 'the compose file or .env changed since it was tried; it is tried again first';
    const hit = await this.deps.outside(row);
    if (hit) return hit;
    for (const f of row.report.folders) {
      const [dir, name] = [path.dirname(f.to), path.basename(f.to)];
      if ((await this.sh(row, [{ source: dir, target: '/p', readonly: true }], '[ -e "/p/$1" ] && echo there || true', name)).trim()) return `${f.to} already exists, and Quietus did not make it`;
    }
    // Stage copy, second copy and the new folder: three times the data, on each disk it touches.
    const kb = async (dir: string, cmd: string): Promise<number> => Number((await this.sh(row, [{ source: dir, target: '/p', readonly: true }], cmd)).trim());
    let size = 0;
    for (const s of row.report.sources) size += await kb(s, 'du -sk /p | cut -f1');
    for (const dir of new Set([this.deps.rehearsalDir(), ...row.report.folders.map((f) => path.dirname(f.to)), ...row.report.sources.map((s) => path.dirname(s))])) {
      const free = await kb(dir, "df -Pk /p | awk 'NR==2 {print $4}'");
      if (!(free > size * 3 + 512 * 1024)) return `not enough free space beside ${dir}: ${Math.floor(free / 1024)} MB free, ${Math.ceil((size * 3) / 1024) + 512} MB needed`;
    }
    return null;
  }

  /** The caller holds the stack's lock. Returns the row in its new state, or the refusal. */
  async apply(row0: MoveRow): Promise<{ row: MoveRow } | { refused: string }> {
    const { store } = this.deps;
    const live = await this.deps.look(row0.stack);
    const no = await this.refusal(row0, live).catch((e: unknown) => `it could not be checked: ${why(e)}`);
    if (no) return { refused: no };
    let row = store.save({ ...row0, state: 'stopped' });
    let held: StageDatabase[] = [];
    try {
      for (const c of live.running) await this.deps.run(['stop', '-t', '60', c], 300_000);
      const report = await this.deps.tryOn(row, {
        ...(this.deps.fault ? { fault: this.deps.fault } : {}),
        passed: async (stage) => {
          ({ row, held } = await this.swap(row, live, stage));
        },
      });
      if (report.result !== 'passed') throw new Error(report.reason ?? report.result);
      row = store.save({ ...row, report });
      this.deps.fault?.('start');
      // The databases first and alone: what they hold is compared while the app cannot write to them yet.
      if (held.length) {
        await this.up(live, '--no-deps', ...held.map((h) => h.service));
        const alone = await this.deps.look(row.stack);
        const names = held.map((h) => alone.containers[h.service] ?? '');
        const up = await this.deps.settle(names, held.map((h) => h.service), this.deps.settleMaxS());
        const off = up.filter((s) => !s.settled).map((s) => s.service);
        if (off.length) throw new Error(`${off.join(', ')} did not come up`);
        for (const [n, h] of held.entries()) {
          const v = comparePg(h.snapshot, await pgSnapshot(this.sql(names[n] ?? '', h.user)));
          if (v.refuse[0]) throw new Error(`the data in place is not the data that was tried: ${v.refuse[0]}`);
        }
      }
      await this.up(live);
      const now = await this.deps.look(row.stack);
      const down = await this.healthy(now);
      if (down) throw new Error(down);
      await this.asleep(live, now);
      row = store.save({ ...row, state: 'reopened', reopenedAt: new Date(this.now()).toISOString() });
    } catch (e) {
      const undone = await this.undo(store.get(row.id) ?? row, why(e));
      await this.asleep(live, live).catch(() => undefined);
      return { row: undone };
    }
    this.deps.log(row, 'resolved', `Moved ${row.service} to ${row.toImage.split('@')[0]}`, this.threeLines(row));
    return { row };
  }

  /** Undo copies, the new folders, then the two files. Runs while the stage stands and the app is stopped. */
  private async swap(row0: MoveRow, live: LiveStack, stage: PassedStage): Promise<{ row: MoveRow; held: StageDatabase[] }> {
    const { store } = this.deps;
    this.deps.fault?.('backup');
    const parents = [...new Set([...stage.folders.map((f) => path.dirname(f.from ?? f.to)), ...stage.kept.map((k) => path.dirname(k))])];
    const undoDirs = parents.map((p) => path.join(p, `.quietus-undo-${row0.id}`));
    // Written down before they exist, so a kill in between leaves nothing nobody knows of.
    let row = store.save({ ...row0, undoDirs, made: stage.folders.map((f) => f.to), retired: stage.folders.flatMap((f) => (f.from ? [f.from] : [])) });
    const name = `.quietus-undo-${row.id}`;
    const manifest = JSON.stringify({ quietus: 'undo copy of a move', id: row.id, stack: row.stack });
    for (const p of parents) await this.sh(row, [{ source: p, target: '/p' }], 'umask 077; mkdir "/p/$1" && printf "%s" "$2" > "/p/$1/manifest.json"', name, manifest);
    await this.sh(row, [{ source: live.stackDir, target: '/s', readonly: true }, { source: parents[0] ?? '', target: '/p' }], 'cp -a "/s/$2" "/p/$1/compose.yml" && if [ -f /s/.env ]; then cp -a /s/.env "/p/$1/env"; fi', name, path.relative(live.stackDir, live.composeFile));
    for (const k of stage.kept) await this.sh(row, [{ source: path.dirname(k), target: '/p' }], 'cp -a "/p/$2" "/p/$1/$2"', name, path.basename(k));

    const held = await stage.stop();
    row = store.save({
      ...row,
      filled: held.map((h) => ({ service: h.service, user: h.user, tables: Object.entries(h.snapshot.tables).filter(([t, x]) => x.rows > 0 && !lossKind(t.split('.').pop() ?? '')).map(([t]) => t) })),
    });
    this.deps.fault?.('copy');
    for (const f of stage.folders) await this.sh(row, [{ source: f.stage, target: '/s', readonly: true }, { source: path.dirname(f.to), target: '/p' }], '[ ! -e "/p/$1" ] && cp -a /s "/p/$1" && sync', path.basename(f.to));

    row = store.save({ ...row, state: 'switched' });
    const env = path.join(live.stackDir, '.env');
    if (stage.envLines.length) replaceFile(env, `${readText(env).replace(/([^\n])$/, '$1\n')}${stage.envLines.join('\n')}\n`);
    replaceFile(live.composeFile, stage.composeText);
    return { row, held };
  }

  /** Only before the app was open again. Leaves the old version running and nothing of the move behind. */
  async undo(row: MoveRow, reason: string): Promise<MoveRow> {
    const problems: string[] = [];
    // A kill ends Quietus, not a helper it was waiting for: one may still be copying into the folders removed below.
    const mine = (await this.deps.run(['ps', '-aq', '--filter', `label=${REHEARSAL_LABEL}=${row.id}`, '--filter', `label=${REHEARSAL_LABEL}.owner=${this.deps.owner}`], 60_000)).split('\n').filter(Boolean);
    if (mine.length) await this.deps.run(['rm', '-f', ...mine], 120_000);
    const live = await this.deps.look(row.stack);
    const step = async (what: string, fn: () => Promise<unknown>): Promise<void> => void (await fn().catch((e: unknown) => problems.push(`${what}: ${why(e)}`)));
    if (row.state === 'switched') {
      await step('stopping the new version', () => this.deps.run(['compose', ...live.composeArgs, 'down', '--remove-orphans'], 600_000));
      const at = path.dirname(row.undoDirs[0] ?? '');
      await step('putting the old files back', () =>
        this.sh(row, [{ source: at, target: '/p', readonly: true }, { source: live.stackDir, target: '/s' }],
          'u="/p/$1"; cp -a "$u/compose.yml" "/s/$2.quietus-old" && mv "/s/$2.quietus-old" "/s/$2" && if [ -f "$u/env" ]; then cp -a "$u/env" /s/.env.quietus-old && mv /s/.env.quietus-old /s/.env; else rm -f /s/.env; fi',
          `.quietus-undo-${row.id}`, path.relative(live.stackDir, live.composeFile)));
    }
    await step('starting the old version', () => this.up(live));
    const down = await this.healthy(await this.deps.look(row.stack)).catch((e: unknown) => why(e));
    if (down) problems.push(down);
    // The folders of the failed move go only once the old version stands: until then they are evidence.
    if (!problems.length) {
      for (const m of row.made) await step(`removing ${m}`, () => this.remove(row, m, row.undoDirs));
      for (const u of row.undoDirs) await step(`removing ${u}`, () => this.remove(row, u, row.undoDirs));
    }
    const done = this.deps.store.save({ ...row, state: 'undone', back: !problems.length, note: [reason, ...problems].join('; ') });
    this.deps.log(done, problems.length ? 'error' : 'rolled-back', problems.length ? `The move of ${row.service} failed, and putting the old version back needs a look` : `The move of ${row.service} failed; the old version is back, nothing lost`, done.note ?? '');
    return done;
  }

  /**
   * Deletes one folder of this move, or throws. An undo folder must carry the id in its name and in its manifest; a new
   * data folder must be one the row says this move made, beside an undo folder of the same move.
   */
  private async remove(row: MoveRow, dir: string, undoDirs: readonly string[]): Promise<void> {
    const [p, name] = [path.dirname(dir), path.basename(dir)];
    const undo = undoDirs.includes(dir);
    if (undo ? name !== `.quietus-undo-${row.id}` : !row.made.includes(dir)) throw new Error('Quietus did not make this folder');
    const proof = `.quietus-undo-${row.id}`;
    const at = undo ? p : path.dirname(undoDirs[0] ?? '');
    const out = await this.sh(row, [{ source: p, target: '/p' }, { source: at, target: '/u', readonly: true }],
      '[ -e "/p/$1" ] || { echo gone; exit 0; }; [ ! -L "/p/$1" ] && grep -q "\\"id\\":\\"$3\\"" "/u/$2/manifest.json" || { echo refused; exit 0; }; find "/p/$1" -xdev -depth ! -name manifest.json -delete; find "/p/$1" -xdev -depth -delete; echo done',
      name, proof, row.id).catch(() => 'done');
    if (out.trim() === 'refused') throw new Error('its manifest is missing or names another move');
    if ((await this.sh(row, [{ source: p, target: '/p', readonly: true }], '[ -e "/p/$1" ] && echo there || true', name)).trim()) throw new Error('it could not be deleted completely');
  }

  /** At start-up, before anything else may touch these stacks. */
  async recover(around: Around = bare): Promise<number> {
    const cut = this.deps.store.inState('stopped', 'switched');
    await Promise.all(cut.map((row) => around(row.stack, async () => {
      // On its own line: as the argument of an optional call the undo would be skipped when nobody listens.
      const undone = await this.undo(row, 'Quietus was stopped in the middle of the move');
      this.deps.recovered?.(undone);
    })));
    return cut.length;
  }

  /** The second look: about a day after the app was open again. */
  async nextDay(around: Around = bare): Promise<void> {
    for (const row of this.deps.store.inState('reopened')) {
      if (this.now() - Date.parse(row.reopenedAt ?? '') < CHECK_AFTER_H * HOUR) continue;
      await around(row.stack, () => this.checkOne(row));
    }
  }

  private async checkOne(row: MoveRow): Promise<void> {
    const live = await this.deps.look(row.stack);
    // Asleep, also when only a part of it is, or stopped by its owner: looked at once it runs. A crashing app counts as running.
    if (!live.running.length || live.asleep.length) return;
    const bad = (await this.healthy(live).catch((e: unknown) => why(e))) ?? (await this.restarted(live, row).catch((e: unknown) => why(e))) ?? (await this.emptied(live, row).catch((e: unknown) => `the database does not answer: ${why(e)}`));
    if (bad) {
      const r = this.deps.store.save({ ...row, state: 'check-failed', note: bad });
      this.deps.log(r, 'error', `${row.stack}: the check a day after the move found a problem`, `${bad}. Nothing was undone, because that would lose what was added since. The undo copy is kept.`);
      this.deps.checkFailed?.(r);
      return;
    }
    // From now on everything Quietus may delete sits in a folder it made.
    const problems: string[] = [];
    for (const old of row.retired) {
      await this.sh(row, [{ source: path.dirname(old), target: '/p' }], '[ -d "/p/$1" ] && [ -f "/p/$2/manifest.json" ] && [ ! -e "/p/$2/$1" ] && mv "/p/$1" "/p/$2/$1"', path.basename(old), `.quietus-undo-${row.id}`).catch((e: unknown) => problems.push(`${old} stays where it is: ${why(e)}`));
    }
    const r = this.deps.store.save({ ...row, state: 'checked', checkedAt: new Date(this.now()).toISOString(), note: problems.join('; ') || null });
    this.deps.log(r, 'info', `${row.stack}: still fine a day after the move`, [`The undo copy is deleted after ${UNDO_KEEP_DAYS} good days.`, ...problems].join(' '));
  }

  private async emptied(live: LiveStack, row: MoveRow): Promise<string | null> {
    for (const f of row.filled) {
      const bad = await pgEmpty(this.sql(live.containers[f.service] ?? '', f.user), f.tables);
      if (bad.length) return `${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''} had rows at the move and ${bad.length > 1 ? 'have' : 'has'} none now`;
    }
    return null;
  }

  private async restarted(live: LiveStack, row: MoveRow): Promise<string | null> {
    const names = Object.values(live.containers);
    const list = JSON.parse(await this.deps.run(['inspect', '--type', 'container', ...names], 60_000)) as { Name: string; RestartCount: number }[];
    const again = list.filter((c) => c.RestartCount > 0).map((c) => `${c.Name.slice(1)} restarted ${c.RestartCount} times since the move of ${row.service}`);
    return again.join('; ') || null;
  }

  /** Undo copies past their time. Anything that does not fit is kept, and the row says why. */
  async clean(around: Around = bare): Promise<void> {
    for (const row of this.deps.store.inState('checked')) {
      if (this.now() - Date.parse(row.checkedAt ?? '') < UNDO_KEEP_DAYS * 24 * HOUR) continue;
      await around(row.stack, () => this.cleanOne(row));
    }
  }

  private async cleanOne(row: MoveRow): Promise<void> {
    const live = await this.deps.look(row.stack).catch(() => null);
    const bad = live ? await this.healthy(live).catch((e: unknown) => why(e)) : 'the app is not there any more';
    if (bad) return; // not a good day: asked again at the next look
    const used = (await this.deps.run(['ps', '-aq'], 60_000)).split('\n').filter(Boolean);
    const mounts = used.length ? await this.deps.run(['inspect', '--type', 'container', '--format', '{{range .Mounts}}{{.Source}}\n{{end}}', ...used], 120_000) : '';
    const inUse = row.undoDirs.find((u) => mounts.split('\n').some((m) => m === u || m.startsWith(`${u}/`)));
    const named = inUse ? null : await this.deps.mentioned(row).catch((e: unknown) => why(e));
    const problems: string[] = inUse ? [`a container uses ${inUse}`] : named ? [`${named} still names it`] : [];
    if (!problems.length) for (const u of row.undoDirs) await this.remove(row, u, row.undoDirs).catch((e: unknown) => problems.push(`${u} was kept: ${why(e)}`));
    const r = this.deps.store.save({ ...row, state: 'closed', note: problems.join('; ') || null });
    this.deps.log(r, problems.length ? 'error' : 'info', problems.length ? `${row.stack}: an undo copy could not be deleted` : `${row.stack}: the undo copy of the move is deleted`, problems.join('; '));
  }

  /** What it did, why, what was lost. */
  threeLines(row: MoveRow): string {
    const f = row.report.folders.map((x) => x.to).join(', ');
    return [
      `Did: moved ${row.service} to ${row.toImage.split('@')[0]}${f ? `, its data now in ${f}` : ''}. ${row.report.same.length} tables and folders compared, all equal.`,
      `Why: this update cannot read the old data as it is; ${row.by === 'quietus' ? 'Quietus wrote the steps' : 'an agent wrote the steps and Quietus tried them on a copy first'}.`,
      `Lost: ${row.report.lost.length ? row.report.lost.map((l) => l.what).join('; ') : 'nothing'}.`,
    ].join('\n');
  }
}
