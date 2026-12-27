/**
 * Recipes (spec-phase-13 § a9): the steps a rehearsal proved, stored as versioned JSON in the `recipes` table, and
 * their replay on the live stack. Replay runs only against the exact digests and compose config it was proven on,
 * every `edit-config-line` is checked before any step runs, and a recipe with costs goes through the D5 gate.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { readJailedStackFile, writeJailedStackFile } from '../compose.js';

export type RecipeStep =
  | { type: 'set-image'; service: string; digest: string }
  | { type: 'set-env'; service: string; name: string; value: string }
  | { type: 'edit-config-line'; file: string; old: string; new: string }
  | { type: 'exec'; service: string; cmd: string[] }
  | { type: 'wait-healthy'; service: string; maxS: number };

export interface ProvenAgainst {
  /** The service the rehearsal updated: the recipe is only ever replayed on an update of this service. */
  service: string;
  oldDigest: string;
  newDigest: string;
  /** sha256 of the live `docker compose config` output (`composeHash`). */
  composeHash: string;
  /** C04: when the rehearsal passed (ISO). A live update needs one younger than `rehearsalMaxAgeH`; none = rehearse again. */
  provenAt?: string;
}

export interface Recipe {
  v: 1;
  stack: string;
  steps: RecipeStep[];
  /** What the update costs the owner (a reset password, revoked tokens); non-empty = the D5 policy applies. */
  costs: string[];
  /** Written by a rehearsal that passed with these steps (runner.ts); null = a draft no rehearsal has proven yet. */
  provenAgainst: ProvenAgainst | null;
  /** Review P1-1: set by the server on a recipe an agent submitted; such a recipe never runs on live without the owner's approval. */
  source?: 'agent';
}

/** The cost line the server writes on an agent's recipe (always first; what the agent declared follows, marked as its words: it cannot grade itself). */
export const AGENT_COST = 'an agent wrote this recipe: read its steps before it runs on the live stack';

export type CostlyRecipePolicy = 'wait' | 'warn';

const SHA = /^sha256:[a-f0-9]{64}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_WAIT_S = 3600;
/** Steps that run once the service is up; every other step comes before them. */
const AFTER_UP = new Set<RecipeStep['type']>(['exec', 'wait-healthy']);

function str(o: Record<string, unknown>, k: string, where: string, re?: RegExp): string {
  const v = o[k];
  if (typeof v !== 'string' || v === '' || (re && !re.test(v))) throw new Error(`recipe: ${where}.${k} is missing or not valid`);
  return v;
}

function step(raw: unknown, i: number): RecipeStep {
  const where = `steps[${i}]`;
  if (!raw || typeof raw !== 'object') throw new Error(`recipe: ${where} is not an object`);
  const o = raw as Record<string, unknown>;
  switch (o.type) {
    case 'set-image':
      return { type: 'set-image', service: str(o, 'service', where, SERVICE), digest: str(o, 'digest', where, SHA) };
    case 'set-env': {
      if (typeof o.value !== 'string') throw new Error(`recipe: ${where}.value is missing or not valid`);
      return { type: 'set-env', service: str(o, 'service', where, SERVICE), name: str(o, 'name', where, ENV_NAME), value: o.value };
    }
    case 'edit-config-line': {
      const old = str(o, 'old', where);
      if (typeof o.new !== 'string' || /[\r\n]/.test(old) || /[\r\n]/.test(o.new)) throw new Error(`recipe: ${where} old and new are one line each`);
      const file = str(o, 'file', where);
      // A path inside the stack folder: never absolute, never up a level (the copy and the live jail check again).
      if (file.startsWith('/') || file.split(/[\\/]/).includes('..')) throw new Error(`recipe: ${where}.file must be a path inside the stack folder`);
      return { type: 'edit-config-line', file, old, new: o.new };
    }
    case 'exec': {
      const cmd = o.cmd;
      if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((c) => typeof c === 'string')) throw new Error(`recipe: ${where}.cmd is a non-empty list of strings`);
      return { type: 'exec', service: str(o, 'service', where, SERVICE), cmd: [...cmd] as string[] };
    }
    case 'wait-healthy': {
      const maxS = o.maxS;
      if (typeof maxS !== 'number' || !Number.isInteger(maxS) || maxS < 1 || maxS > MAX_WAIT_S) throw new Error(`recipe: ${where}.maxS is 1 to ${MAX_WAIT_S} seconds`);
      return { type: 'wait-healthy', service: str(o, 'service', where, SERVICE), maxS };
    }
    default:
      throw new Error(`recipe: ${where}.type ${JSON.stringify(o.type)} is not a known step`);
  }
}

/** Validates a recipe body; throws with the first field that is wrong. */
export function parseRecipe(body: unknown): Recipe {
  if (!body || typeof body !== 'object') throw new Error('recipe: not an object');
  const o = body as Record<string, unknown>;
  if (o.v !== 1) throw new Error(`recipe: version ${JSON.stringify(o.v)} is not supported (v 1)`);
  const stack = str(o, 'stack', 'recipe');
  if (!Array.isArray(o.steps)) throw new Error('recipe: steps is not a list');
  const steps = o.steps.map(step);
  // Images, env and files change before the service starts; exec and wait-healthy run once it is up.
  const firstRun = steps.findIndex((s) => AFTER_UP.has(s.type));
  const late = firstRun < 0 ? -1 : steps.findIndex((s, i) => i > firstRun && !AFTER_UP.has(s.type));
  if (late >= 0) throw new Error(`recipe: steps[${late}] (${steps[late]?.type}) must come before exec and wait-healthy steps`);
  const costs = o.costs ?? [];
  if (!Array.isArray(costs) || !costs.every((c) => typeof c === 'string' && c.trim() !== '')) throw new Error('recipe: costs is a list of plain sentences');
  const p = (o.provenAgainst ?? null) as Record<string, unknown> | null;
  if (p !== null && typeof p !== 'object') throw new Error('recipe: provenAgainst is not an object');
  const provenAgainst = p && {
    service: str(p, 'service', 'provenAgainst', SERVICE),
    oldDigest: str(p, 'oldDigest', 'provenAgainst', SHA),
    newDigest: str(p, 'newDigest', 'provenAgainst', SHA),
    composeHash: str(p, 'composeHash', 'provenAgainst', SHA),
    ...(p && p.provenAt !== undefined ? { provenAt: provenAtOf(p.provenAt) } : {}),
  };
  if (o.source !== undefined && o.source !== 'agent') throw new Error(`recipe: source ${JSON.stringify(o.source)} is not valid`);
  return { v: 1, stack, steps, costs: costs as string[], provenAgainst, ...(o.source ? { source: 'agent' as const } : {}) };
}

function provenAtOf(v: unknown): string {
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw new Error('recipe: provenAgainst.provenAt is not a date');
  return v;
}

/** `sha256:<hex>` of the live `docker compose config` output, as recorded in `provenAgainst.composeHash`. */
export function composeHash(configOutput: string): string {
  return `sha256:${createHash('sha256').update(configOutput).digest('hex')}`;
}

export const bare = (d: string): string => d.slice(d.lastIndexOf('@') + 1);

/**
 * null when the recipe was proven against exactly this live stack, else why it is stale. With `age` (a live update,
 * C04 step 1) the rehearsal must also be younger than `maxAgeH` hours; a proof with no time recorded is too old.
 */
export function staleReason(r: Recipe, live: Omit<ProvenAgainst, 'service' | 'provenAt'>, age?: { now: Date; maxAgeH: number }): string | null {
  if (!r.provenAgainst) return 'recipe is stale, rehearse again (not proven by a rehearsal yet)';
  const off: string[] = [];
  if (bare(live.oldDigest) !== r.provenAgainst.oldDigest) off.push('the live old digest changed');
  if (bare(live.newDigest) !== r.provenAgainst.newDigest) off.push('the target new digest is not the one rehearsed');
  if (live.composeHash !== r.provenAgainst.composeHash) off.push('the live compose config changed');
  if (age) {
    const at = r.provenAgainst.provenAt ? Date.parse(r.provenAgainst.provenAt) : NaN;
    const h = (age.now.getTime() - at) / 3_600_000;
    if (Number.isNaN(at)) off.push('the rehearsal has no time recorded');
    else if (h >= age.maxAgeH) off.push(`the rehearsal is ${Math.floor(h)} h old, the limit is ${age.maxAgeH} h`);
  }
  return off.length ? `recipe is stale, rehearse again (${off.join('; ')})` : null;
}

/** Replaces the one line equal to `old` (its line ending kept); throws unless exactly one line matches. */
export function editConfigLine(text: string, file: string, old: string, neu: string): string {
  const lines = text.split('\n');
  const hits = lines.flatMap((l, i) => (l.replace(/\r$/, '') === old ? [i] : []));
  if (hits.length !== 1) throw new Error(`edit-config-line: ${JSON.stringify(old)} found ${hits.length} times in ${file}, expected once`);
  const i = hits[0] as number;
  lines[i] = neu + ((lines[i] as string).endsWith('\r') ? '\r' : '');
  return lines.join('\n');
}

export type Gate = { go: true; notice: string | null } | { go: false; reason: string };

/**
 * D5 (spec § a9, § c): a recipe with costs waits for an owner click under `wait`; under `warn` it runs and the notice
 * lists the costs. A protected stack always waits: `autoUpdate` is `guardStack(stack, 'auto-update', 'scheduler')`,
 * so the protected rule lives in the guard alone. An owner click (`clicked`) releases the wait. Review P1-1: a recipe
 * an agent wrote waits under both policies, with or without a cost line.
 */
export function replayGate(r: Recipe, opts: { policy: CostlyRecipePolicy; autoUpdate: { ok: boolean }; clicked?: boolean }): Gate {
  const agent = r.source === 'agent';
  if (r.costs.length === 0 && !agent) return { go: true, notice: null };
  const costs = r.costs.join('; ') || AGENT_COST;
  if (opts.clicked) return { go: true, notice: `the owner accepted these costs: ${costs}` };
  if (agent) return { go: false, reason: `waits for an owner click (written by an agent, costs: ${costs})` };
  if (!opts.autoUpdate.ok) return { go: false, reason: `waits for an owner click (protected stack, costs: ${costs})` };
  if (opts.policy !== 'warn') return { go: false, reason: `waits for an owner click (costs: ${costs})` };
  return { go: true, notice: `this update costs: ${costs}` };
}

/** What replay does to the live stack; the updater supplies these. */
export interface ReplayDeps {
  setImage(service: string, digest: string): Promise<void>;
  setEnv(service: string, name: string, value: string): Promise<void>;
  readFile(relPath: string): string | Promise<string>;
  writeFile(relPath: string, content: string): void | Promise<void>;
  exec(service: string, cmd: string[]): Promise<{ exitCode: number; output: string }>;
  waitHealthy(service: string, maxS: number): Promise<boolean>;
}

/** File access for replay through the stack-file jail (compose.ts): nothing outside the stack dir, a .bak kept. */
export function jailedFiles(stackDir: string): { readFile(relPath: string): string; writeFile(relPath: string, content: string): void } {
  return { readFile: (rel) => readJailedStackFile(stackDir, rel), writeFile: (rel, content) => void writeJailedStackFile(stackDir, rel, content) };
}

/** Which steps a replay call runs: those before the service starts, those after, or all in order. */
export type ReplayPhase = 'before-up' | 'after-up' | 'all';

/**
 * Replays a recipe. On live (`live` given) a stale recipe is refused; on a rehearsal copy (`live` null) the steps
 * are what is being proven, so there is nothing to be stale against. Every `edit-config-line` of the phase is
 * checked before any step runs, so a line found 0 or 2 times changes nothing. Stops at the first failing step; step
 * numbers are the recipe's own, whatever the phase.
 */
export async function replay(
  r: Recipe,
  live: Omit<ProvenAgainst, 'service'> | null,
  deps: ReplayDeps,
  say: (line: string) => void = () => undefined,
  phase: ReplayPhase = 'all',
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (live) {
    const stale = staleReason(r, live);
    if (stale) return { ok: false, reason: stale };
  }
  const steps = [...r.steps.entries()].filter(([, s]) => phase === 'all' || (phase === 'after-up') === AFTER_UP.has(s.type));
  for (const [i, s] of steps) {
    if (s.type !== 'edit-config-line') continue;
    try {
      editConfigLine(await deps.readFile(s.file), s.file, s.old, s.new);
    } catch (e) {
      return { ok: false, reason: `step ${i + 1} edit-config-line: ${(e as Error).message.replace(/^edit-config-line: /, '')}` };
    }
  }
  for (const [i, s] of steps) {
    const at = `step ${i + 1} ${s.type}`;
    try {
      if (s.type === 'set-image') await deps.setImage(s.service, s.digest);
      else if (s.type === 'set-env') await deps.setEnv(s.service, s.name, s.value);
      else if (s.type === 'edit-config-line') await deps.writeFile(s.file, editConfigLine(await deps.readFile(s.file), s.file, s.old, s.new));
      else if (s.type === 'exec') {
        const x = await deps.exec(s.service, s.cmd);
        // By index and service, never the command line: it can hold a password (-pHunter2).
        if (x.exitCode !== 0) return { ok: false, reason: `${at} on ${s.service}: exited ${x.exitCode}` };
      } else if (!(await deps.waitHealthy(s.service, s.maxS))) return { ok: false, reason: `${at}: ${s.service} not healthy within ${s.maxS} s` };
      say(`${at}: done`);
    } catch (e) {
      return { ok: false, reason: `${at}: ${(e as Error).message}` };
    }
  }
  return { ok: true };
}

/**
 * R31: the env names a recipe asks to change on `service`: its set-env steps, and the variable an edit-config-line
 * names in its old or new line when `composeReads` its file (the stack's `.env`, an env_file of the service). The
 * redeploy drift check leaves these names out.
 */
export function recipeEnvNames(r: Recipe, service: string, composeReads: (file: string) => boolean): Set<string> {
  const names = new Set<string>();
  for (const s of r.steps) {
    if (s.type === 'set-env' && s.service === service) names.add(s.name);
    if (s.type === 'edit-config-line' && composeReads(s.file)) for (const l of [s.old, s.new]) names.add(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(l)?.[1] ?? '');
  }
  return names;
}

/**
 * Why this recipe cannot be replayed on the live stack by the updater, or null. The live update changes one
 * service's image (the compose tag edit); a set-image of any other service, or a set-env, has no live writer yet,
 * so such a recipe holds the auto-update for the owner instead of being half applied.
 */
export function liveUnsupported(r: Recipe, service: string, targetDigest: string): string | null {
  for (const [i, s] of r.steps.entries()) {
    // R31: the live update recreates the updated service only, so another service would never get its variable.
    if (s.type === 'set-env' && s.service !== service) return `step ${i + 1} set-env: only the updated service's environment can be set on the live stack`;
    if (s.type === 'set-image' && (s.service !== service || s.digest !== bare(targetDigest))) {
      return `step ${i + 1} set-image: only the updated service's own new digest can be set on the live stack`;
    }
  }
  return null;
}

/** The services a recipe's steps name (edit-config-line names none: it edits a file). */
export function namedServices(r: Recipe): string[] {
  return [...new Set(r.steps.flatMap((s) => ('service' in s ? [s.service] : [])))];
}

/**
 * C01 round 3 (P2-2, P2-3): whether a recipe is about this service. A proven one is about the service it was proven
 * on. A draft is about the services its steps name; a draft that names none (only edit-config-line) is about every
 * service, because an edited line can change any of them (fail closed until it is proven or deleted).
 */
export function appliesTo(r: Recipe, service: string): boolean {
  if (r.provenAgainst) return r.provenAgainst.service === service;
  const named = namedServices(r);
  return named.length === 0 || named.includes(service);
}

/** Values a recipe writes (set-env) that every line about it masks, with the stack's own secrets (as runner.ts does). */
export function recipeSecrets(r: Recipe): string[] {
  return r.steps.flatMap((s) => (s.type === 'set-env' && s.value ? [s.value] : []));
}

/** The `recipes` table (spec § a10). */
export class RecipeStore {
  constructor(private readonly db: DatabaseSync) {}

  save(r: Recipe): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO recipes (id, stack, version, body_json, created_at) VALUES (?, ?, ?, ?, ?)').run(id, r.stack, r.v, JSON.stringify(r), new Date().toISOString());
    return id;
  }

  /** The recipe, re-validated on the way out; null when missing or no longer valid. */
  get(id: string): Recipe | null {
    const row = this.db.prepare('SELECT body_json FROM recipes WHERE id = ?').get(id) as { body_json: string } | undefined;
    if (!row) return null;
    try {
      return parseRecipe(JSON.parse(row.body_json));
    } catch {
      return null;
    }
  }

  /** Records what a passing rehearsal proved this recipe against (runner.ts); the steps are not changed. */
  prove(id: string, p: ProvenAgainst): void {
    const r = this.get(id);
    if (!r) throw new Error(`recipe ${id} not found or no longer valid`);
    this.db.prepare('UPDATE recipes SET body_json = ? WHERE id = ?').run(JSON.stringify({ ...r, provenAgainst: p }), id);
  }

  /** Every version for a stack, newest first; a body that no longer parses is listed with recipe null. */
  list(stack: string): { id: string; createdAt: string; recipe: Recipe | null }[] {
    const rows = this.db.prepare('SELECT id, created_at FROM recipes WHERE stack = ? ORDER BY created_at DESC, rowid DESC').all(stack) as { id: string; created_at: string }[];
    return rows.map((x) => ({ id: x.id, createdAt: x.created_at, recipe: this.get(x.id) }));
  }

  /** Deletes one version of this stack's recipe; false when there is no such row. */
  delete(stack: string, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM recipes WHERE id = ? AND stack = ?').run(id, stack).changes) > 0;
  }

  /** Whether the stack has any recipe row: the choke point's cheap first question (no Docker call). */
  has(stack: string): boolean {
    return this.db.prepare('SELECT 1 FROM recipes WHERE stack = ? LIMIT 1').get(stack) !== undefined;
  }

  /**
   * C01 round 3 (P2-3): the newest version about this service (appliesTo), so a newer recipe for B never hides A's.
   * A version that no longer parses could be about any service: it counts for every one (the updater holds on it).
   */
  forService(stack: string, service: string): { id: string; recipe: Recipe | null } | null {
    const hit = this.list(stack).find((x) => !x.recipe || appliesTo(x.recipe, service));
    return hit ? { id: hit.id, recipe: hit.recipe } : null;
  }

  /** The newest version; recipe null when its body no longer parses (the updater holds on that, never skips it). */
  latest(stack: string): { id: string; recipe: Recipe | null } | null {
    const row = this.db.prepare('SELECT id FROM recipes WHERE stack = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(stack) as { id: string } | undefined;
    return row ? { id: row.id, recipe: this.get(row.id) } : null;
  }
}
