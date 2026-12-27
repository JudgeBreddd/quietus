import { Hono } from 'hono';
import { z } from 'zod';
import type { AgentSessions } from './agent-session.js';
import { pendingFor, type QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import type { WorkQueueWorker } from './queue.js';
import { REHEARSAL_LABEL, REHEARSAL_PREFIX } from './rehearsal/copy-def.js';
import { parseRecipe, type RecipeStep } from './rehearsal/recipe.js';
import { HelperFailed } from './rehearsal/recipe-copy.js';
import { redactJsonResponses, type Redactor, stackRedactor } from './known-secrets.js';
import { fetchReleaseNotesPreview } from './watchers.js';

/**
 * C05: what an agent holding a rehearsal token may do, one route each. Every route acts on this token's copy only:
 * a container through resolveCopyContainer (its rehearsal label), a definition change through the agent session the
 * runner keeps on that copy (agent-session.ts), found by the token's rehearsal id. No route here names a live object.
 */
export const REHEARSAL_ROUTES = {
  'context.read': 'GET /context',
  'release-notes.read': 'GET /release-notes',
  'logs.read': 'GET /logs/:container',
  'container.exec': 'POST /exec',
  'container.restart': 'POST /restart',
  'env.set': 'POST /set-env',
  'image.set': 'POST /set-image',
  'config.read': 'GET /read-config',
  'config.edit': 'POST /edit-config',
  'copy.reset': 'POST /reset',
  'recipe.submit': 'POST /submit-recipe',
} as const;

type Env = { Variables: { stackName: string; rehearsalId: string } };

const containerBody = z.object({ container: z.string().min(1) });
const execBody = containerBody.extend({ command: z.array(z.string()).min(1).max(256) });

/**
 * The Docker id of `name` when it is a service container of this rehearsal's copy, else null. The label is a
 * required argument: there is no lookup here that can return a live container. Quietus's own containers in the
 * copy (`quietus-proxy`, `quietus-sock`: their way out and their Docker socket) are not the agent's.
 */
export async function resolveCopyContainer(docker: DockerApi, rehearsalId: string, name: string): Promise<string | null> {
  const info = await docker.inspectContainer(name).catch(() => null);
  if (!info || info.Name.replace(/^\//, '') !== name) return null; // inspect also takes an id or id prefix: names only
  const labels = info.Config?.Labels ?? {};
  const service = labels[`${REHEARSAL_LABEL}.service`];
  // ponytail: a user service named quietus-* is unreachable for the agent too; fails closed, never open.
  if (labels[REHEARSAL_LABEL] !== rehearsalId || !service || service.startsWith('quietus-')) return null;
  return info.Id;
}

/** The agent API for a rehearsal token, mounted apart from the live one (`/api/agent-rehearsal`). */
export function createAgentRehearsalRouter(deps: {
  db: QuietusDB;
  docker: DockerApi;
  worker: WorkQueueWorker;
  stacksDir: string;
  /** C05 part 2: the running agent sessions (createApp builds them after this router, hence a getter). */
  sessions?: () => Pick<AgentSessions, 'get' | 'submit'> | undefined;
}): Hono<Env> {
  const app = new Hono<Env>();

  /**
   * This rehearsal's copy containers, one per service of the live stack (`qreh-<id>-<service>`), each admitted only
   * by resolveCopyContainer (its rehearsal label): another rehearsal's copy, or the live stack, is never read.
   */
  const copyRedactor = async (stackName: string, rehearsalId: string): Promise<Redactor> => {
    const services = [...new Set((deps.db.getStack(stackName)?.containers ?? []).map((c) => c.serviceName))];
    const ids = await Promise.all(services.map((s) => resolveCopyContainer(deps.docker, rehearsalId, `${REHEARSAL_PREFIX}${rehearsalId}-${s}`)));
    return stackRedactor(deps, stackName, ids.filter((id): id is string => id !== null));
  };

  app.use('*', async (c, next) => {
    const auth = c.req.header('Authorization') ?? '';
    const scope = deps.worker.validateAgentToken(auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
    if (!scope) return c.json({ error: 'invalid-agent-token' }, 401);
    if (scope.mode !== 'rehearsal') return c.json({ error: 'live-token-on-rehearsal-route' }, 403);
    c.set('stackName', scope.stackName);
    c.set('rehearsalId', scope.rehearsalId);
    await next();
  });
  // Every response below (exec, logs, context, release notes, errors) is masked with this copy's known secret values.
  app.use('*', redactJsonResponses<Env>((c) => copyRedactor(c.get('stackName'), c.get('rehearsalId'))));

  const notInCopy = (name: string) => ({ error: 'container-not-in-this-copy', container: name }) as const;

  app.get('/actions', (c) => c.json({ actions: REHEARSAL_ROUTES }));

  // C05 part 2: the agent session the runner keeps on this token's copy (agent-session.ts), or null.
  const session = (rehearsalId: string) => deps.sessions?.()?.get(rehearsalId) ?? null;
  const noSession = { error: 'no-agent-session', why: 'no agent session runs on this copy' } as const;

  /**
   * p14: the update is the rehearsal's own (the session's service and digests). It was the stack's `pendingUpdate`,
   * which is one per stack and was another service's on the real run (garage rehearsed, `server` named). `copy` is
   * per service the image and the bind mounts, as container path and stack file: paths only, no env.
   */
  app.get('/context', (c) => {
    const stack = deps.db.getStack(c.get('stackName'));
    const copy = session(c.get('rehearsalId'));
    const u = copy?.update;
    return c.json({
      rehearsalId: c.get('rehearsalId'),
      update: u ? { ...u, setImageDigest: u.newDigest ? u.newDigest.slice(u.newDigest.indexOf('@') + 1) : null } : null,
      copy: copy?.layout() ?? null,
      stack: {
        name: c.get('stackName'),
        runbook: stack?.runbook ?? '',
        services: (stack?.containers ?? []).map((ct) => ({ service: ct.serviceName, image: ct.image, tag: ct.currentTag })),
      },
    });
  });

  app.get('/release-notes', async (c) => {
    const stack = deps.db.getStack(c.get('stackName'));
    // p14: the notes of the service this copy rehearses; the stack's pending update only when it is that service's.
    const service = session(c.get('rehearsalId'))?.update.service;
    const pending = service ? pendingFor(stack, service) : (stack?.pendingUpdate ?? null);
    const target = stack?.containers.find((x) => (service ? x.serviceName === service : x.name === pending?.containerName)) ?? stack?.containers[0];
    if (!target) return c.json({ error: 'no-containers' }, 400);
    // Review P3-4: with no new tag recorded there is nothing to look up; the running version's notes are never
    // returned in the candidate's place.
    if (!pending) {
      return c.json({ preview: null, why: `no new version is recorded for ${target.serviceName}, so there are no release notes to read for this update (running: ${target.currentTag})` });
    }
    const preview = await fetchReleaseNotesPreview(target.image, pending.newTag, target.labels?.['org.opencontainers.image.source']);
    return c.json({ preview });
  });

  /**
   * p14: a stack file as the copy holds it, so the agent can quote the exact `old` line of an edit. The session reads
   * it by the rule of `edit-config-line` (stack-file jail, a copied or overlaid mount), from the copy, never from live.
   * Masked like every response here; a masked line cannot be quoted as `old`, which is the point of masking it.
   */
  app.get('/read-config', async (c) => {
    const copy = session(c.get('rehearsalId'));
    if (!copy) return c.json(noSession, 409);
    const file = c.req.query('file');
    if (!file) return c.json({ error: 'invalid-query', reason: 'file is the path relative to the stack folder' }, 400);
    try {
      const content = await copy.readFile(file);
      // ponytail: a config file, not a data file; past 200k characters the rest is cut and said so.
      return c.json({ file, content: content.slice(0, 200_000), truncated: content.length > 200_000 });
    } catch (e) {
      // Review P3-5: a refusal by the rule says why; a helper that failed says only that (its message is a docker
      // command with host paths).
      return c.json({ error: 'cannot-read', reason: e instanceof HelperFailed ? 'the file could not be read from the copy' : (e as Error).message }, 422);
    }
  });

  app.get('/logs/:container', async (c) => {
    const name = c.req.param('container');
    const id = await resolveCopyContainer(deps.docker, c.get('rehearsalId'), name);
    if (!id) return c.json(notInCopy(name), 403);
    return c.json({ container: name, logs: await deps.docker.getContainerLogs(id, Number(c.req.query('tail') || 150)) });
  });

  app.post('/exec', async (c) => {
    const body = execBody.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'invalid-body' }, 400);
    const id = await resolveCopyContainer(deps.docker, c.get('rehearsalId'), body.data.container);
    if (!id) return c.json(notInCopy(body.data.container), 403);
    // Argument list, no shell: the agent passes `sh -c ...` itself when it wants one. Any command: the copy is its to break.
    const res = await deps.docker.execInContainer(id, body.data.command).then(
      (r) => ({ ok: true, stdout: r.stdout, stderr: r.stderr }),
      (e: { stdout?: string; stderr?: string; message?: string }) => ({ ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? String(e) }),
    );
    return c.json(res);
  });

  app.post('/restart', async (c) => {
    const body = containerBody.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'invalid-body' }, 400);
    const id = await resolveCopyContainer(deps.docker, c.get('rehearsalId'), body.data.container);
    if (!id) return c.json(notInCopy(body.data.container), 403);
    await deps.docker.restartContainer(id);
    return c.json({ ok: true, restarted: body.data.container });
  });

  // C05 part 2: a definition change is one recipe step (recipe.ts validates it), run by the session on its copy.
  const stepRoute = (route: string, toStep: (b: Record<string, unknown>) => Record<string, unknown>) =>
    app.post(route, async (c) => {
      const copy = session(c.get('rehearsalId'));
      if (!copy) return c.json(noSession, 409);
      const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      let step: RecipeStep;
      try {
        [step] = parseRecipe({ v: 1, stack: c.get('stackName'), steps: [toStep(b && typeof b === 'object' ? b : {})] }).steps as [RecipeStep];
      } catch (e) {
        return c.json({ error: 'invalid-step', reason: (e as Error).message }, 400);
      }
      if ('service' in step && !copy.services.includes(step.service)) return c.json({ error: 'service-not-in-this-copy', service: step.service }, 403);
      const r = await copy.step(step);
      return r.ok ? c.json({ ok: true }) : c.json(r, 422);
    });
  stepRoute('/set-env', (b) => ({ type: 'set-env', service: b.service, name: b.name, value: b.value }));
  stepRoute('/set-image', (b) => ({ type: 'set-image', service: b.service, digest: b.digest }));
  stepRoute('/edit-config', (b) => ({ type: 'edit-config-line', file: b.file, old: b.old, new: b.new }));

  app.post('/reset', async (c) => {
    const copy = session(c.get('rehearsalId'));
    if (!copy) return c.json(noSession, 409);
    await copy.reset();
    return c.json({ ok: true });
  });

  // Quietus replays the recipe on a fresh copy from the baseline; only a clean replay is stored (agent-session.ts).
  app.post('/submit-recipe', async (c) => {
    const res = await deps.sessions?.()?.submit(c.get('rehearsalId'), await c.req.json().catch(() => null));
    if (!res) return c.json(noSession, 409);
    return c.json(res, res.ok ? 200 : 422);
  });

  return app;
}
