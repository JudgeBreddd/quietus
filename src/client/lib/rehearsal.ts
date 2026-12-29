/**
 * Rehearsals in the Stacks view (spec-phase-13 § a10, C01 branch 6): what the badge says and what a Rehearse click
 * sends. Pure, so the node tests cover it; the server's report shape is mirrored loosely (the drawer shows what it gets).
 */

import { holdSentence } from '@shared/recipe-hold';
import { redactSecrets } from '@shared/redact';
import type { PendingUpdate } from '@shared/types';

export type RehearsalResult = 'passed' | 'passed with notes' | 'advisory' | 'failed' | 'not rehearsed';

export interface RehearsalServiceView {
  service: string;
  settleS: number | null;
  restarts: number;
  newErrors: string[];
}

export interface RehearsalReportView {
  result: RehearsalResult;
  reasons: string[];
  summary?: string[];
  services?: RehearsalServiceView[];
  mounts?: { svc: string; target: string; cls: string }[];
  dropped?: string[];
  refusedHosts?: string[];
  data?: 'proven' | 'not proven';
  recipeId?: string | null;
  provenAgainst?: { oldDigest: string; newDigest: string; composeHash: string } | null;
  dryRun?: boolean;
  sameImage?: boolean;
  countsForAutoUpdate?: boolean;
  log?: string[];
}

export interface RehearsalRowView {
  id: string;
  stack: string;
  service: string;
  oldDigest: string | null;
  newDigest: string | null;
  network: string;
  result: string | null;
  reasons: string[];
  report: RehearsalReportView | null;
  startedAt: string;
  finishedAt: string | null;
}

export type BadgeVariant = 'success' | 'warning' | 'destructive' | 'secondary' | 'outline';

/** The badge for one rehearsal row: running until finishedAt is set; a dry run never reads as a plain pass. */
export function rehearsalBadge(row: RehearsalRowView): { label: string; variant: BadgeVariant } {
  if (!row.finishedAt) return { label: 'Rehearsing...', variant: 'outline' };
  const r = row.result ?? 'not rehearsed';
  const dry = row.report?.dryRun === true;
  // C01-ui final: a run that compared the image with itself proves nothing; neutral, never green (an older row without
  // the report field is caught by its digests).
  const same = !dry && (row.report?.sameImage === true || imageLines(row.oldDigest, row.newDigest).same !== null);
  if ((r === 'passed' || r === 'passed with notes') && same) return { label: `Rehearsal ${r} · same image`, variant: 'secondary' };
  if (r === 'passed') return dry ? { label: 'Dry run passed', variant: 'secondary' } : { label: 'Rehearsal passed', variant: 'success' };
  if (r === 'passed with notes') return { label: dry ? 'Dry run passed with notes' : 'Rehearsal passed with notes', variant: dry ? 'secondary' : 'success' };
  if (r === 'advisory') return { label: 'Rehearsal advisory', variant: 'warning' };
  if (r === 'failed') return { label: 'Rehearsal failed', variant: 'destructive' };
  return { label: 'Not rehearsed', variant: 'secondary' };
}

/** Why the newest try did not run, for the update row: without it a click that ends at once looks like nothing happened. */
export function notRehearsedWhy(row: RehearsalRowView | null): string | null {
  if (!row?.finishedAt || (row.result !== null && row.result !== 'not rehearsed')) return null;
  const [first, ...more] = row.reasons;
  return first ? `Last try did not run: ${first.replace(/^not rehearsed: /, '')}${more.length ? ` (and ${more.length} more, in the report)` : ''}` : null;
}

/**
 * C01-ui P3-8: under a recipe hold the newest rehearsal is an earlier run (a hold means no run proved the recipe now in
 * force), so its badge says what that run was for and is never green: "Rehearsal passed · no recipe", "· recipe <id>",
 * plus "· other digest" when it rehearsed a different digest than the pending one.
 */
export function heldBadge(row: RehearsalRowView, pendingDigest: string | undefined): { label: string; variant: BadgeVariant } {
  const base = rehearsalBadge(row);
  if (!row.finishedAt) return base;
  const hash = (v: string) => v.slice(v.indexOf('@') + 1);
  const recipe = row.report?.recipeId ? `recipe ${row.report.recipeId.slice(0, 8)}` : 'no recipe';
  const other = row.newDigest && pendingDigest && hash(row.newDigest) !== hash(pendingDigest) ? ' · other digest' : '';
  return { label: `${base.label} · ${recipe}${other}`, variant: base.variant === 'success' ? 'secondary' : base.variant };
}

/** The newest rehearsal of `service` (the list comes newest first, but a running one may sort anywhere). */
export function latestFor(rows: readonly RehearsalRowView[], service: string): RehearsalRowView | null {
  let best: RehearsalRowView | null = null;
  for (const r of rows) if (r.service === service && (!best || r.startedAt > best.startedAt)) best = r;
  return best;
}

/** A recipe hold on the pending update, as one line: why it waits and what releases it, said once (C01 round 3, C01-ui P3-6). */
export function recipeHoldText(hold: PendingUpdate['recipeHold']): string | null {
  return hold ? `Held: ${holdSentence(hold.reason, hold.wayOut)}` : null;
}

/**
 * The hold line on a pending update row: a recipe hold (reason and way out), or a registry pending update's
 * `heldReason` (C03: a registry update with no digest; nothing applies it, the owner's click included). Null when not held.
 */
export function pendingHoldText(p: Pick<PendingUpdate, 'recipeHold' | 'heldReason'>): string | null {
  return recipeHoldText(p.recipeHold) ?? (p.heldReason ? `Held: ${p.heldReason}` : null);
}

/** The note after a tier change: an automatic tier says when the pending update runs, or why it does not (C03). */
export function tierNote(p: Pick<PendingUpdate, 'newTag' | 'heldReason' | 'databaseHold' | 'move'> | null, tier: string, base: string): string {
  if (!p || (tier !== 'auto-all' && tier !== 'auto-minor')) return base;
  if (p.heldReason) return `${base} Pending update (${p.newTag}) does not run: ${p.heldReason}`;
  if (p.move && tier === 'auto-all') return `${base} Pending update (${p.newTag}): Quietus tries moving the data on a copy first, then moves it.`;
  if (p.databaseHold) return `${base} Pending update (${p.newTag}) waits for you: it ${p.databaseHold === 'major' ? 'is' : 'may be'} a new major version of a database.`;
  return `${base} Pending update (${p.newTag}) will run on the next 15m check, or press Update now.`;
}

/**
 * The drawer's Images lines (C01-ui P3-2), old and new in one format: "(registry digest) repo@sha256:…", or for a bare
 * value "(image id) sha256:…" on the old side (an inspect's image id) and "(registry digest) sha256:…" on the new side
 * (the watcher's digest). A bare new digest takes the old side's repo (C01-ui final: one format, repo@digest, when
 * either side names the repo). `same` says in words when both name the same registry digest.
 */
export function imageLines(oldV: string | null, newV: string | null): { old: string; new: string; same: string | null } {
  const hash = (v: string) => v.slice(v.indexOf('@') + 1);
  const fmt = (v: string, bare: string) => (v.includes('@') ? `(registry digest) ${v}` : `(${bare}) ${v}`);
  const oldIsDigest = !!oldV?.includes('@');
  if (oldV && oldIsDigest && newV && !newV.includes('@')) newV = `${oldV.slice(0, oldV.indexOf('@'))}@${newV}`;
  const same = oldV && newV && oldIsDigest && hash(oldV) === hash(newV) ? `Old and new are the same image (${hash(newV)}): this run compared the image with itself.` : null;
  return {
    old: `old ${oldV ? fmt(oldV, 'image id') : '-'}`,
    new: `new ${newV ? fmt(newV, 'registry digest') : '- (dry run)'}`,
    same,
  };
}

/** A recipe step as the server stores it (src/server/rehearsal/recipe.ts RecipeStep), mirrored for the screens. */
export type RecipeStepView =
  | { type: 'set-image'; service: string; digest: string }
  | { type: 'set-env'; service: string; name: string; value: string }
  | { type: 'edit-config-line'; file: string; old: string; new: string }
  | { type: 'exec'; service: string; cmd: string[] }
  | { type: 'wait-healthy'; service: string; maxS: number };

export interface RecipeView {
  steps: RecipeStepView[];
  costs: string[];
  provenAgainst: { service: string; newDigest: string; provenAt?: string } | null;
}

/** C04 step 7: one recipe step in plain words. A set-env value is never shown (every server line about it masks it too). */
export function stepText(s: RecipeStepView): string {
  switch (s.type) {
    case 'set-image':
      return `Run ${s.service} on image ${s.digest.slice(s.digest.indexOf('@') + 1).slice(0, 19)}`;
    case 'set-env':
      return `Set ${s.name} on ${s.service} (value hidden)`;
    case 'edit-config-line':
      // C04 UI review P2-2: a config line can hold a secret (db_pass = ...): masked by the server's own pass.
      return `In ${s.file}, change "${redactSecrets(s.old)}" to "${redactSecrets(s.new)}"`;
    case 'exec':
      // The server never prints an exec's command line (it can hold -pHunter2); counted, not quoted.
      return `Run a command in ${s.service} (${s.cmd.length} words)`;
    case 'wait-healthy':
      return `Wait up to ${s.maxS} s for ${s.service} to be healthy`;
    default:
      return `Unknown step: ${JSON.stringify(s)}`;
  }
}

/** C04 UI review P3: the newest rehearsal that wrote this recipe (the approval screen's badge), or null. */
export function rowForRecipe(rows: readonly RehearsalRowView[], recipeId: string): RehearsalRowView | null {
  let best: RehearsalRowView | null = null;
  for (const r of rows) if (r.report?.recipeId === recipeId && (!best || r.startedAt > best.startedAt)) best = r;
  return best;
}

/** C04 step 6: the pending update waits for the owner because its recipe costs something (D5 "wait", or a protected stack). */
export function waitsForApproval(p: Pick<PendingUpdate, 'recipeHold' | 'recipeCosts'>): boolean {
  return !!p.recipeCosts || !!p.recipeHold?.wayOut.includes('click');
}

/**
 * The ladder's stop patterns as typed in Settings (one per line): trimmed, blanks and repeats dropped (as the server
 * stores them), and the ones that do not compile as a case-insensitive pattern (the ladder skips those, apply.ts).
 */
export function parseStopPatterns(text: string): { patterns: string[]; bad: string[] } {
  const patterns = [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];
  const bad = patterns.filter((p) => {
    try {
      new RegExp(p, 'i');
      return false;
    } catch {
      return true;
    }
  });
  return { patterns, bad };
}

/** Poll failures in a row before the row stops saying Rehearsing... (C01-ui P3-5). */
export const POLL_TRIES = 3;

/**
 * One poll of a running rehearsal: err null = it answered (the count resets). The POLL_TRIES-th failure in a row says
 * it lost track (the run may go on server-side; the row stops claiming to know, and the button comes back).
 */
export function pollStep(fails: number, err: unknown): { fails: number; lost: string | null } {
  if (err === null) return { fails: 0, lost: null };
  const n = fails + 1;
  if (n < POLL_TRIES) return { fails: n, lost: null };
  return { fails: n, lost: `lost track of the running rehearsal (${err instanceof Error ? err.message : String(err)}); it may still be running. Reload to see it.` };
}

const DIGEST = /^(?:[^@\s]+@)?sha256:[a-f0-9]{64}$/;

/**
 * What a Rehearse click on a pending update sends. With the watcher's digest the candidate is the new image; without
 * one the run can only be a dry run of the current image (it never counts toward an auto-update), and says so.
 */
export function rehearseRequest(p: { serviceName: string; digest?: string }): { body: { service: string; newDigest?: string }; dryRun: boolean } {
  const d = p.digest?.trim();
  return d && DIGEST.test(d) ? { body: { service: p.serviceName, newDigest: d }, dryRun: false } : { body: { service: p.serviceName }, dryRun: true };
}
