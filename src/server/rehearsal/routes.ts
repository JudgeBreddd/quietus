/** Rehearsal and recipe routes (spec-phase-13 § a9, § a10), mounted on the admin-session API in createApp. */
import { type Context, Hono } from 'hono';
import type { StackRecord } from '../../shared/types.js';
import type { AgentSessions } from '../agent-session.js';
import type { OperationLockManager } from '../locks.js';
import type { NetworkMode } from './networks.js';
import { parseRecipe, type RecipeStore } from './recipe.js';
import { LOCK_KEY, type RehearsalRunner } from './runner.js';
import type { RehearsalStore } from './store.js';

const MODES: readonly NetworkMode[] = ['sealed', 'downloads', 'open'];
const DIGEST = /^(?:[^@\s]+@)?sha256:[a-f0-9]{64}$/;

/** What a mutating route asks the stack-write guard for (C02 GuardAction names). */
export type RehearsalGuardAction = 'rehearse' | 'file-write';

/**
 * The stack-write choke point for these routes: every mutating route calls it first, and a Response it returns is
 * the answer. createApp passes C02's adminGuard (enforceGuard for the signed-in admin: a protected stack needs the typed name for file-write).
 */
export type RehearsalGuard = (c: Context, stack: StackRecord, action: RehearsalGuardAction) => Response | null | Promise<Response | null>;

/**
 * Every mutating route of this router, as rows for C02's route table (test/protected-routes.test.ts TABLE): spread
 * them in as `coveredBy` rows. test/rehearsal-recipe-row4.test.ts reads the router and fails on a mutating route
 * missing here, and checks each one calls the guard with this action. None of them touches the live stack.
 */
export const REHEARSAL_ROUTE_ROWS: Record<string, { coveredBy: string; action: RehearsalGuardAction }> = {
  'POST /api/stacks/:name/rehearse': { action: 'rehearse', coveredBy: 'rehearsal-recipe-row4.test.ts: guard asked for rehearse; runs on a copy only' },
  'POST /api/stacks/:name/rehearsals/:id/cancel': { action: 'rehearse', coveredBy: 'rehearsal-recipe-row4.test.ts: guard asked for rehearse; ends a copy' },
  'POST /api/stacks/:name/rehearsals/:id/agent': { action: 'rehearse', coveredBy: 'agent-session-route.test.ts: guard asked for rehearse; an agent on a new copy, nothing on live' },
  'POST /api/stacks/:name/recipes': { action: 'file-write', coveredBy: 'rehearsal-recipe-row4.test.ts: guard asked for file-write; saves a draft recipe, never proven' },
  'DELETE /api/stacks/:name/recipes/:id': { action: 'file-write', coveredBy: 'rehearsal-recipe-row4.test.ts: guard asked for file-write; deletes one recipe version' },
  'POST /api/stacks/:name/recipes/:id/rehearse': { action: 'rehearse', coveredBy: 'rehearsal-recipe-row4.test.ts: guard asked for rehearse; replays the recipe on a copy only' },
};

export function createRehearsalRoutes(deps: {
  runner: RehearsalRunner;
  store: RehearsalStore;
  locks: OperationLockManager;
  getStack: (name: string) => StackRecord | undefined;
  onError?: (id: string, err: unknown) => void;
  recipes?: RecipeStore;
  /** Required: every mutating route asks it first (no default, so no caller forgets it). */
  guard: RehearsalGuard;
  /** C05: agent sessions on a copy (agent-session.ts). */
  agents?: Pick<AgentSessions, 'enabled' | 'start'>;
}): Hono {
  const r = new Hono();
  const { guard } = deps;

  /** Looks up the stack and asks the guard; the stack, or the Response to send. */
  const guarded = async (c: Context, action: RehearsalGuardAction): Promise<StackRecord | Response> => {
    const stack = deps.getStack(c.req.param('name') ?? '');
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    return (await guard(c, stack, action)) ?? stack;
  };

  /** Starts a rehearsal on a copy (never live); with a recipe, its steps are replayed on the copy. */
  const start = async (c: Context, stack: StackRecord, body: { service?: unknown; newDigest?: unknown; network?: unknown }, recipeId?: string): Promise<Response> => {
    if (typeof body.service !== 'string' || !stack.containers.some((x) => x.serviceName === body.service)) {
      return c.json({ error: 'service-not-in-stack' }, 400);
    }
    if (body.newDigest !== undefined && (typeof body.newDigest !== 'string' || !DIGEST.test(body.newDigest))) {
      return c.json({ error: 'newDigest-must-be-sha256' }, 400);
    }
    if (body.network !== undefined && !MODES.includes(body.network as NetworkMode)) return c.json({ error: 'network-must-be-sealed-downloads-or-open' }, 400);
    const busy = deps.locks.isGlobalLocked(LOCK_KEY);
    if (busy) return c.json({ error: 'rehearsal-running', running: busy }, 409);
    const { id, done } = deps.runner.start({
      stack: stack.name,
      service: body.service,
      ...(typeof body.newDigest === 'string' ? { newDigest: body.newDigest } : {}),
      ...(body.network ? { network: body.network as NetworkMode } : {}),
      ...(recipeId ? { recipeId } : {}),
    });
    done.catch((e: unknown) => {
      deps.onError?.(id, e);
      deps.store.finish(id, 'not rehearsed', [`not rehearsed: ${(e as Error).message ?? String(e)}`], null);
    });
    return c.json({ id }, 202);
  };

  r.post('/stacks/:name/rehearse', async (c) => {
    const stack = await guarded(c, 'rehearse');
    if (stack instanceof Response) return stack;
    return start(c, stack, (await c.req.json().catch(() => ({}))) as Record<string, unknown>);
  });

  r.get('/stacks/:name/rehearsals', (c) => {
    const page = Number(c.req.query('page') ?? 0);
    return c.json({ rehearsals: deps.store.list(c.req.param('name'), Number.isInteger(page) && page >= 0 ? page : 0) });
  });

  // The report's log lines were redacted by the runner before they were stored.
  r.get('/stacks/:name/rehearsals/:id', (c) => {
    const row = deps.store.get(c.req.param('name'), c.req.param('id'));
    return row ? c.json(row) : c.json({ error: 'rehearsal-not-found' }, 404);
  });

  // Ends a running rehearsal at its next step or poll, through the same cleanup as any other end.
  r.post('/stacks/:name/rehearsals/:id/cancel', async (c) => {
    const stack = await guarded(c, 'rehearse');
    if (stack instanceof Response) return stack;
    const id = c.req.param('id');
    if (!deps.store.get(stack.name, id)) return c.json({ error: 'rehearsal-not-found' }, 404);
    return deps.runner.cancel(id) ? c.json({ id, cancelling: true }, 202) : c.json({ error: 'rehearsal-not-running' }, 409);
  });

  // C05 step 5: the owner sends an agent at a failed rehearsal. The agent works on a new copy of the same service and
  // digest; a recipe it finds is stored proven and is used by the next update, never applied from here.
  r.post('/stacks/:name/rehearsals/:id/agent', async (c) => {
    const stack = await guarded(c, 'rehearse');
    if (stack instanceof Response) return stack;
    const row = deps.store.get(stack.name, c.req.param('id'));
    if (!row) return c.json({ error: 'rehearsal-not-found' }, 404);
    if (row.result !== 'failed') return c.json({ error: 'rehearsal-not-failed', result: row.result }, 409);
    // Review P3: with no new digest a replay proves nothing (a dry run), so no recipe could ever be stored.
    if (!row.newDigest) return c.json({ error: 'rehearsal-no-digest', why: 'this rehearsal had no new image to prove a recipe against' }, 409);
    if (!deps.agents?.enabled()) return c.json({ error: 'no-agent-provider', why: 'no agent provider is enabled with its credential' }, 409);
    const busy = deps.locks.isGlobalLocked(LOCK_KEY);
    if (busy) return c.json({ error: 'rehearsal-running', running: busy }, 409);
    // Review P1-3: never the failed rehearsal's network; the runner seals every agent copy.
    const { id, done } = deps.agents.start({ stack: stack.name, service: row.service, newDigest: row.newDigest });
    done.catch((e: unknown) => deps.onError?.(id, e));
    return c.json({ id, jobId: `agent-${id}` }, 202);
  });

  // Recipes (§ a9). Each save is a new version; provenAgainst is written only by a passing rehearsal, never here.
  const recipes = deps.recipes;
  if (!recipes) return r;

  r.get('/stacks/:name/recipes', (c) => c.json({ recipes: recipes.list(c.req.param('name')) }));

  r.get('/stacks/:name/recipes/:id', (c) => {
    const rec = recipes.get(c.req.param('id'));
    return rec && rec.stack === c.req.param('name') ? c.json({ id: c.req.param('id'), recipe: rec }) : c.json({ error: 'recipe-not-found' }, 404);
  });

  r.post('/stacks/:name/recipes', async (c) => {
    const stack = await guarded(c, 'file-write');
    if (stack instanceof Response) return stack;
    let rec: ReturnType<typeof parseRecipe>;
    try {
      // The typed stack name travels with the request (C02 confirm), never into the recipe.
      const raw = { ...((await c.req.json().catch(() => null)) as object) } as Record<string, unknown>;
      delete raw.confirmName;
      rec = parseRecipe({ ...raw, stack: stack.name, provenAgainst: null });
    } catch (e) {
      return c.json({ error: 'recipe-invalid', message: (e as Error).message }, 400);
    }
    return c.json({ id: recipes.save(rec) }, 201);
  });

  r.delete('/stacks/:name/recipes/:id', async (c) => {
    const stack = await guarded(c, 'file-write');
    if (stack instanceof Response) return stack;
    return recipes.delete(stack.name, c.req.param('id')) ? c.json({ deleted: true }) : c.json({ error: 'recipe-not-found' }, 404);
  });

  // Replays the recipe on a copy. With no newDigest, the recipe's own set-image for the service is the target.
  r.post('/stacks/:name/recipes/:id/rehearse', async (c) => {
    const stack = await guarded(c, 'rehearse');
    if (stack instanceof Response) return stack;
    const id = c.req.param('id');
    const rec = recipes.get(id);
    if (!rec || rec.stack !== stack.name) return c.json({ error: 'recipe-not-found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const own = rec.steps.find((s) => s.type === 'set-image' && s.service === body.service);
    const newDigest = body.newDigest ?? (own?.type === 'set-image' ? own.digest : undefined);
    return start(c, stack, { ...body, ...(newDigest === undefined ? {} : { newDigest }) }, id);
  });

  return r;
}
