import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { heldMessage } from '../shared/failed-update.js';
import { redactSecrets } from '../shared/redact.js';
import type { BackupManager } from './backups.js';
import { ComposeNotStartedError, type ComposeTarget, stackComposeTarget } from './compose-args.js';
import { discardComposeEdit, editServiceImageTagChecked, ImageTagNotEditableError, readComposeFile, resolveStackComposePath } from './compose.js';
import { databaseHold } from './database-guard.js';
import { pendingFor, type QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import { redactJsonResponses, stackRedactor } from './known-secrets.js';
import { OperationConflictError, type OperationLockManager } from './locks.js';
import { enforceGuard, type GuardAction } from './guard.js';
import { requestScope } from './request-scope.js';
import type { EventHub } from './sse.js';
import type { StackUpdater } from './updater.js';
import { fetchReleaseNotesPreview } from './watchers.js';
import type { WorkQueueWorker } from './queue.js';

const actionSchema = z.object({
  stack: z.string().min(1),
  action: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const worklogSchema = z.object({
  queueId: z.string().nullable().optional(),
  stackName: z.string().min(1),
  outcome: z.enum(['info', 'updated', 'fixed', 'rolled-back', 'escalated', 'error']),
  summary: z.string().min(1).max(500),
  details: z.string().max(4000).nullable().optional(),
});

/** `agentStack` / `agentQueueId`: the stack and queue item the request's token was issued for. */
type AgentEnv = { Variables: { agentStack: string; agentQueueId: string } };

const SECRET_KEY_RE = /PASS(WORD)?|SECRET|TOKEN|KEY|AUTH|WEBHOOK|COOKIE|PRIVATE|CREDENTIAL/i;

/**
 * Scrubs inline credentials from connection URIs such as
 * `postgres://user:secret@host:5432/db` -> `postgres://user:<REDACTED>@host:5432/db`
 * while preserving `${VAR}` variable placeholders untouched.
 */
function scrubUriCredentials(line: string): string {
  return line.replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s'"]+:)([^@\s'"]+)(@)/gi, (full, prefix: string, pass: string, at: string) => {
    if (/^\$\{[^}]+\}$/.test(pass)) return full;
    return `${prefix}<REDACTED>${at}`;
  });
}

export function redactEnvSecrets(raw: string): string {
  return raw
    .split('\n')
    .map((line) => {
      if (/^\s*#/.test(line) || !line.includes('=')) return line;
      const idx = line.indexOf('=');
      const key = line.slice(0, idx);
      if (SECRET_KEY_RE.test(key)) {
        return `${key}=<REDACTED>`;
      }
      return scrubUriCredentials(line);
    })
    .join('\n');
}

/**
 * Redacts inline secret values inside docker-compose.yml (both `KEY: value` map entries
 * and `- KEY=value` sequence entries) and scrubs credentials embedded in connection URIs,
 * while preserving `${VAR}` variable references untouched.
 */
export function redactComposeYamlSecrets(raw: string): string {
  return raw
    .split('\n')
    .map((line) => {
      if (/^\s*#/.test(line)) return line;

      // Sequence style: `- FOUNDRY_PASSWORD=supersecret` or `- "API_KEY=xyz"`
      const seqMatch = line.match(/^(\s*-\s*['"]?)([A-Za-z0-9_.-]+)(=)(.*)$/);
      if (seqMatch && seqMatch[1] !== undefined && seqMatch[2] !== undefined && seqMatch[3] !== undefined && seqMatch[4] !== undefined) {
        const prefix = seqMatch[1];
        const key = seqMatch[2];
        const eq = seqMatch[3];
        const rest = seqMatch[4];
        const val = rest.replace(/['"]\s*(#.*)?$/, '').trim();
        if (SECRET_KEY_RE.test(key) && val.length > 0 && !/^\$\{[^}]+\}$/.test(val)) {
          const quote = prefix.endsWith('"') ? '"' : prefix.endsWith("'") ? "'" : '';
          return `${prefix}${key}${eq}<REDACTED>${quote}`;
        }
        return scrubUriCredentials(line);
      }

      // Map style: `FOUNDRY_ADMIN_KEY: supersecret` or `POSTGRES_PASSWORD: "secret"`
      const mapMatch = line.match(/^(\s*['"]?)([A-Za-z0-9_.-]+)(['"]?:\s+)(.+)$/);
      if (mapMatch && mapMatch[1] !== undefined && mapMatch[2] !== undefined && mapMatch[3] !== undefined && mapMatch[4] !== undefined) {
        const prefix = mapMatch[1];
        const key = mapMatch[2];
        const sep = mapMatch[3];
        const rest = mapMatch[4];
        const trimmed = rest.replace(/\s+#.*$/, '').trim();
        const unquoted = trimmed.replace(/^['"]|['"]$/g, '');
        // Skip structural YAML keys, booleans, numbers, or ${VAR} references
        if (
          SECRET_KEY_RE.test(key) &&
          unquoted.length > 0 &&
          !/^\$\{[^}]+\}$/.test(unquoted) &&
          !/^(true|false|null|~|\||>)$/i.test(unquoted)
        ) {
          return `${prefix}${key}${sep}<REDACTED>`;
        }
      }
      return scrubUriCredentials(line);
    })
    .join('\n');
}

export function createAgentApiRouter(deps: {
  db: QuietusDB;
  docker: DockerApi;
  backups: BackupManager;
  updater: StackUpdater;
  worker: WorkQueueWorker;
  events: EventHub;
  stacksDir: string;
  locks: OperationLockManager;
}): Hono<AgentEnv> {
  const app = new Hono<AgentEnv>();

  app.use('*', async (c, next) => {
    const auth = c.req.header('Authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const valid = deps.worker.validateAgentToken(token);
    if (!valid) {
      return c.json({ error: 'invalid-agent-token' }, 401);
    }
    // C05: a rehearsal token reaches its copy's containers only (agent-rehearsal-api.ts), never a live route.
    if (valid.mode !== 'live') return c.json({ error: 'rehearsal-token-on-live-route' }, 403);
    // R06: the token is for one stack; every route below refuses any other.
    c.set('agentStack', valid.stackName);
    c.set('agentQueueId', valid.queueId);
    await next();
  });
  // C05: every response below (exec output, logs, context) is masked with the known secret values of the token's
  // stack, on top of each route's own name-based redaction.
  const redactorFor = (stackName: string) => stackRedactor(deps, stackName);
  app.use('*', redactJsonResponses<AgentEnv>((c) => redactorFor(c.get('agentStack'))));

  /** A 403 response when `name` is not the token's own stack, else null. Checked before any lookup, so an unknown name says nothing. */
  const otherStack = (c: Context<AgentEnv>, name: string) =>
    name === c.get('agentStack') ? null : c.json({ error: 'other-stack-forbidden', stack: name }, 403);

  const checkContextPermission = (stackName: string, action: string): { ok: true } | { ok: false; apiTier: string } => {
    const stack = deps.db.getStack(stackName);
    if (!stack) return { ok: true };
    const settings = deps.db.getSettings();
    const policy = settings.apiTiers.find((t) => t.tier === stack.apiTier);
    if (!policy || !policy.allowedActions.includes(action)) {
      return { ok: false, apiTier: stack.apiTier };
    }
    return { ok: true };
  };

  // Lazy-load context endpoints (L0)
  // Only the token's own stack and its own active queue items (R06): no fleet-wide names or counts.
  app.get('/context/overview', (c) => {
    const own = c.get('agentStack');
    const stack = deps.db.getStack(own);
    return c.json({
      stack: stack ? { name: stack.name, tier: stack.tier, apiTier: stack.apiTier, containers: stack.containers.length } : null,
      activeQueue: deps.db.listActiveQueueForStack(own),
    });
  });

  app.get('/context/stack/:name', (c) => {
    const denied = otherStack(c, c.req.param('name'));
    if (denied) return denied;
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const perm = checkContextPermission(stack.name, 'context.stack');
    if (!perm.ok) return c.json({ error: 'action-forbidden', apiTier: perm.apiTier, action: 'context.stack' }, 403);
    return c.json({ stack, backups: deps.db.listBackups(stack.name) });
  });

  app.get('/context/logs/:name', async (c) => {
    const denied = otherStack(c, c.req.param('name'));
    if (denied) return denied;
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const perm = checkContextPermission(stack.name, 'context.logs');
    if (!perm.ok) return c.json({ error: 'action-forbidden', apiTier: perm.apiTier, action: 'context.logs' }, 403);
    const tail = Number(c.req.query('tail') || 150);
    const logs: Record<string, string> = {};
    for (const ctn of stack.containers) {
      logs[ctn.name] = await deps.docker.getContainerLogs(ctn.name, tail).catch((e) => `Error: ${String(e)}`);
    }
    return c.json({ stack: stack.name, logs });
  });

  app.get('/context/compose/:name', (c) => {
    const denied = otherStack(c, c.req.param('name'));
    if (denied) return denied;
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const perm = checkContextPermission(stack.name, 'context.compose');
    if (!perm.ok) return c.json({ error: 'action-forbidden', apiTier: perm.apiTier, action: 'context.compose' }, 403);
    const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const { yaml, env } = readComposeFile(composePath);
    return c.json({
      composePath,
      yaml: redactComposeYamlSecrets(yaml),
      env: env ? redactEnvSecrets(env) : null,
    });
  });

  app.get('/context/runbook/:name', (c) => {
    const denied = otherStack(c, c.req.param('name'));
    if (denied) return denied;
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const perm = checkContextPermission(stack.name, 'context.runbook');
    if (!perm.ok) return c.json({ error: 'action-forbidden', apiTier: perm.apiTier, action: 'context.runbook' }, 403);
    return c.json({ stack: stack.name, runbook: stack.runbook });
  });

  app.get('/context/release-notes/:name', async (c) => {
    const denied = otherStack(c, c.req.param('name'));
    if (denied) return denied;
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const perm = checkContextPermission(stack.name, 'context.stack');
    if (!perm.ok) return c.json({ error: 'action-forbidden', apiTier: perm.apiTier, action: 'context.stack' }, 403);
    const requestedTarget = c.req.query('container') || c.req.query('service');
    const requestedCtn = requestedTarget
      ? stack.containers.find((x) => x.name === requestedTarget || x.serviceName === requestedTarget)
      : undefined;
    // Review r1: the pending update of the service asked about (R14 keeps one per service).
    const pending = requestedCtn ? pendingFor(stack, requestedCtn.serviceName) : stack.pendingUpdate;
    const targetCtn =
      requestedCtn ??
      (pending ? stack.containers.find((x) => x.name === pending.containerName) : null) ??
      stack.containers[0];
    if (!targetCtn) return c.json({ error: 'no-containers' }, 400);
    const preview = await fetchReleaseNotesPreview(
      targetCtn.image,
      c.req.query('tag') || pending?.newTag || targetCtn.currentTag,
      targetCtn.labels?.['org.opencontainers.image.source'],
    );
    return c.json({ stack: stack.name, preview });
  });

  // C02: what each agent action does to a stack; anything not listed counts as exec, which a protected stack refuses.
  const AGENT_GUARD: Record<string, GuardAction> = {
    'health.check': 'read',
    'health.probe': 'read',
    'stack.restart': 'restart',
    'stack.backup': 'backup',
    'stack.restore': 'restore',
    'compose.edit': 'file-write',
    'compose.up': 'compose-up',
    'stack.update': 'update',
    'stack.start': 'compose-up',
    'stack.stop': 'stop',
    'stack.remove': 'down',
    'compose.pull': 'compose-up',
    'compose.recreate': 'compose-up',
    'compose.clean-orphans': 'down',
    'context.overview': 'read',
    'context.stack': 'read',
    'context.logs': 'read',
    'context.compose': 'read',
    'context.runbook': 'read',
  };

  /** Actions that start something: refused on a held stack and, unless the owner asked for the job, on what the owner stopped. */
  const STARTS = new Set(['compose.up', 'stack.restart', 'stack.update', 'stack.start', 'compose.recreate', 'compose.clean-orphans']);
  /** These would take Quietus itself away in the middle of the work. */
  const NOT_ON_SELF = new Set(['stack.stop', 'stack.remove', 'compose.recreate', 'stack.update']);
  /** The compose commands an agent may be given, by action. */
  const COMPOSE_OPS: Record<string, (target: ComposeTarget, service?: string) => Promise<string>> = {
    'compose.up': (t, s) => deps.docker.composeUp(t, s),
    'compose.recreate': (t, s) => deps.docker.composeUp(t, s, { recreate: true }),
    'compose.pull': (t) => deps.docker.composePull(t),
    'compose.clean-orphans': (t) => deps.docker.composeCleanOrphans(t),
    'stack.remove': (t) => deps.docker.composeDown(t),
  };

  // Tier-enforced action endpoint (L0–L3)
  app.post('/action', async (c) => {
    const parsed = actionSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body', details: parsed.error.flatten() }, 400);

    const { stack: stackName, action, params = {} } = parsed.data;
    const denied = otherStack(c, stackName);
    if (denied) return denied;
    const stack = deps.db.getStack(stackName);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);

    const settings = deps.db.getSettings();
    const policy = settings.apiTiers.find((t) => t.tier === stack.apiTier);
    if (!policy || !policy.allowedActions.includes(action)) {
      return c.json({ error: 'action-forbidden', apiTier: stack.apiTier, action }, 403);
    }
    const guarded = enforceGuard(deps.db, stack, AGENT_GUARD[action] ?? 'exec', 'agent');
    if (guarded) return c.json(guarded.body, guarded.status);
    if (NOT_ON_SELF.has(action) && (stack.name === 'quietus' || stack.containers.some((ct) => ct.name === 'quietus'))) {
      return c.json({ error: 'self-protection', message: `Quietus runs in this stack, so an agent cannot run ${action} on it.` }, 409);
    }

    // The same per-stack lock the UI routes take, so an agent action never runs beside an update or restore (R06).
    const run = async () => {
      // R05: a stack held after a failed rollback is not started by an agent; an operator clears the hold first.
      const hold = deps.db.getStack(stack.name)?.hold;
      if (hold && STARTS.has(action)) {
        return c.json({ error: 'stack-on-hold', message: heldMessage(stack.name, hold) }, 409);
      }
      // R11: an agent never starts a container the owner stopped (a whole-stack up, that service's up, its restart),
      // unless the owner asked for this job (a manual task, an admin click).
      const marks = deps.db.getStack(stack.name)?.operatorStopped;
      const job = deps.db.listActiveQueueForStack(stack.name).find((q) => q.id === c.get('agentQueueId'));
      const ownersJob = job?.kind === 'manual-task' || job?.actor === 'admin';
      const jobService = typeof job?.payload?.serviceName === 'string' ? job.payload.serviceName : undefined;
      const waiting = deps.db.getStack(stack.name)?.pendingUpdates ?? [];
      const service = params.service ? String(params.service) : action === 'stack.update' ? (jobService ?? (waiting.length === 1 ? waiting[0]!.serviceName : undefined)) : undefined;
      const startsMarked =
        marks &&
        !ownersJob &&
        STARTS.has(action) &&
        (action === 'stack.restart' || action === 'stack.start'
          ? !!marks[String(params.container ?? stack.containers[0]?.name ?? '')]
          : !service || action === 'compose.clean-orphans' || stack.containers.some((ct) => ct.serviceName === service && marks[ct.name]));
      if (startsMarked) {
        return c.json({ error: 'stopped-by-owner', message: `The owner stopped ${Object.keys(marks).join(', ')}; Quietus does not start it. Work on the other services by name.` }, 409);
      }
      if (action === 'health.check' || action === 'health.probe') {
        const check = await deps.updater.checkStackHealth(stack);
        return c.json({ ok: true, ...check });
      }

      if (action === 'stack.restart') {
        const target = String(params.container ?? stack.containers[0]?.name ?? '');
        if (!target || !stack.containers.some((ct) => ct.name === target)) {
          return c.json({ error: 'container-not-in-stack' }, 400);
        }
        await deps.docker.restartContainer(target);
        return c.json({ ok: true, restarted: target });
      }

      if (action === 'stack.start' || (action === 'stack.stop' && params.container)) {
        const target = String(params.container ?? stack.containers[0]?.name ?? '');
        if (!target || !stack.containers.some((ct) => ct.name === target)) return c.json({ error: 'container-not-in-stack' }, 400);
        // Not marked as the owner's stop: one the agent leaves stopped is still watched.
        await deps.docker.containerLifecycle(target, action === 'stack.start' ? 'start' : 'stop');
        return c.json({ ok: true, container: target });
      }

      if (action === 'stack.update') {
        const pending = service ? pendingFor(deps.db.getStack(stack.name), service) : null;
        if (!pending) {
          return c.json({ error: 'no-pending-update', message: service ? `No update is waiting for ${service}.` : 'Name the service in params.service.', waiting: waiting.map((p) => ({ service: p.serviceName, newTag: p.newTag })) }, 409);
        }
        if (params.newTag && params.newTag !== pending.newTag) return c.json({ error: 'only-the-pending-tag', message: `Only the waiting update to ${pending.newTag} can be installed this way.` }, 409);
        // U04: a new major of a database cannot read the old one's files, so it is not a plain update for anyone.
        const dbHold = databaseHold(stack, pending);
        if (dbHold === 'major' || (dbHold && !ownersJob)) {
          return c.json({ error: 'database-major', message: `${pending.currentTag} to ${pending.newTag} can move a database to a new major version, which cannot read the old files. It needs an export and import: escalate with the steps.` }, 409);
        }
        // As the owner's click: the service's stop marks go first (the health wait skips marked ones), back when nothing ran.
        const unmark = Object.keys(marks ?? {}).filter((n) => stack.containers.some((ct) => ct.name === n && ct.serviceName === pending.serviceName));
        deps.db.clearOperatorStopped(stack.name, unmark);
        const res = await deps.updater.executeUpdate(stack, pending.serviceName, pending.newTag, pending.digest);
        if (res.held || res.needsApproval) for (const n of unmark) deps.db.markOperatorStopped(stack.name, [n], marks?.[n]);
        deps.events.broadcast('state', { at: Date.now() });
        if (res.held || res.needsApproval) return c.json({ error: 'update-held', message: res.message }, 409);
        if (!res.ok) return c.json({ error: 'update-failed', message: res.message, rolledBack: res.rolledBack }, 409);
        return c.json({ ok: true, message: res.message, backupId: res.backupId });
      }

      if (action === 'stack.backup') {
        const fromTag = stack.containers[0]?.currentTag ?? 'unknown';
        const backup = await deps.backups.createBackup(stack, fromTag);
        return c.json({ ok: true, backup });
      }

      if (action === 'stack.restore') {
        const backupId = String(params.backupId ?? '');
        if (!backupId) return c.json({ error: 'backupId-required' }, 400);
        await deps.backups.restoreBackup(stack, backupId);
        return c.json({ ok: true, restored: backupId });
      }

      if (action === 'compose.edit') {
        const serviceName = String(params.service ?? stack.containers[0]?.serviceName ?? '');
        const newTag = String(params.newTag ?? '');
        if (!serviceName || !newTag) return c.json({ error: 'service-and-newTag-required' }, 400);
        // C03 review: a tag only (Docker's tag grammar, optionally @sha256:<digest>). A '/' or ':' would turn the image's
        // own name into a registry host and port (`redis:80/x`), so an agent could point lookups and pulls elsewhere.
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(@sha256:[a-f0-9]{64})?$/.test(newTag)) {
          return c.json({ error: 'newTag must be a plain image tag (letters, digits, _ . -), optionally @sha256:<digest>' }, 400);
        }
        const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
        if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
        // Spec a9: an image change on a service with a recipe goes through executeUpdate (the recipe gate), never here.
        const recipeBlock = await deps.updater.recipeBlocksOutsideUpdate(stack, serviceName);
        if (recipeBlock) return c.json({ error: recipeBlock }, 409);
        // R04: the same checked edit as an update (Compose resolves the images before and after); kept, so no .bak stays.
        try {
          const res = await editServiceImageTagChecked(composePath, serviceName, newTag, () => deps.docker.composeServiceImages(stackComposeTarget(deps.stacksDir, stack, composePath)));
          discardComposeEdit(res);
          return c.json({ ok: true, previousImage: res.previousImage, newImage: res.newImage, gitCommitted: res.gitCommitted });
        } catch (err) {
          if (err instanceof ImageTagNotEditableError || err instanceof ComposeNotStartedError) return c.json({ error: err.message }, 409);
          throw err;
        }
      }

      const composeOp = action === 'stack.stop' ? (t: ComposeTarget) => deps.docker.composeStop(t) : COMPOSE_OPS[action];
      if (composeOp) {
        const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
        if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
        // r01b: never a confirmation from an agent; a refusal (e.g. another project's volume) comes back as its text.
        try {
          const out = await composeOp(stackComposeTarget(deps.stacksDir, stack, composePath), service);
          deps.events.broadcast('state', { at: Date.now() });
          return c.json({ ok: true, output: out });
        } catch (err) {
          if (err instanceof ComposeNotStartedError) return c.json({ error: err.message }, 409);
          throw err;
        }
      }

      if (action === 'container.exec' || action === 'custom.exec') {
        const container = String(params.container ?? stack.containers[0]?.name ?? '');
        const command = String(params.command ?? '').trim();
        if (!container || !stack.containers.some((ct) => ct.name === container)) {
          return c.json({ error: 'container-not-in-stack' }, 400);
        }
        if (!policy.allowlistedCommands.includes(command)) {
          return c.json({ error: 'command-not-allowlisted', allowlisted: policy.allowlistedCommands }, 403);
        }
        const { stdout, stderr } = await deps.docker.execInContainer(container, command.split(/\s+/));
        return c.json({ ok: true, stdout, stderr });
      }

      return c.json({ error: 'unsupported-action', action }, 400);
    };
    try {
      const res = await deps.locks.withStackLock(stack.name, `agent-${action}`, run);
      // U05: what the agent changed, unless the action wrote its own row (backup, restore) or only looked. No queueId:
      // queue.ts reads an agent row with the job's id as the agent's closing report.
      if (res.status < 300 && !action.startsWith('health.') && !requestScope.getStore()?.logged) {
        const on = params.newTag ? `${params.service ?? 'the first service'} to ${params.newTag}` : (params.command ?? params.service ?? params.container);
        const known = await redactorFor(stack.name);
        deps.db.addWorkLog({
          queueId: null,
          stackName: stack.name,
          actor: 'agent',
          provider: null,
          outcome: 'info',
          summary: known(deps.worker.scrubRunText(`Ran ${action}${on ? `: ${on}` : ''}`)),
          details: null,
        });
      }
      return res;
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      // Docker's own words are what an agent needs to fix it; the router masks the stack's secrets in every answer.
      return c.json({ error: 'action-failed', message: redactSecrets(deps.worker.scrubRunText(err instanceof Error ? err.message : String(err))).slice(0, 4000) }, 500);
    }
  });

  // Agent work-log submission
  app.post('/worklog', async (c) => {
    const parsed = worklogSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const denied = otherStack(c, parsed.data.stackName);
    if (denied) return denied;
    // Filed under the token's own job: another item's id is refused, a missing one is filled in.
    const queueId = c.get('agentQueueId');
    if (parsed.data.queueId && parsed.data.queueId !== queueId) {
      return c.json({ error: 'other-queue-item-forbidden', queueId: parsed.data.queueId }, 403);
    }
    const known = await redactorFor(parsed.data.stackName);
    const entry = deps.db.addWorkLog({
      queueId,
      stackName: parsed.data.stackName,
      actor: 'agent',
      provider: null,
      outcome: parsed.data.outcome,
      // The run's secrets (key, job token, login token values, in every form) never reach the work log or the alert.
      summary: known(deps.worker.scrubRunText(parsed.data.summary)),
      details: parsed.data.details ? known(deps.worker.scrubRunText(parsed.data.details)) : null,
    });
    deps.events.broadcast('worklog', entry);
    return c.json({ ok: true, entry });
  });

  return app;
}
