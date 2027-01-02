import fs from 'node:fs';
import path from 'node:path';
import { logActions } from './action-log.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { OperatorApiKeyRecord, OperatorApiScope, StackRecord } from '../shared/types.js';
import { redactComposeYamlSecrets, redactEnvSecrets } from './agent-api.js';
import { OPERATOR_STACK_FIELDS, refuseStackFields } from './body-schemas.js';
import { ComposeNotStartedError, StackBusyError, stackComposeTarget } from './compose-args.js';
import { createValidatedStack, ForeignVolumesError, listStackFiles, readJailedStackFile, resolveStackComposePath, saveStackFileChecked, StackExistsError } from './compose.js';
import type { QuietusDB } from './db.js';
import { clearHold } from './backups.js';
import type { DockerApi } from './docker.js';
import { enforceGuard, fileGuardNote, isProtected, LIFECYCLE_ACTION, skipTagSet, updateStackGuarded } from './guard.js';
import { OperationConflictError, type OperationLockManager } from './locks.js';
import type { EventHub } from './sse.js';

const SCOPE_RANK: Record<OperatorApiScope, number> = {
  read: 0,
  'tags-and-tiers': 1,
  'lifecycle-ops': 2,
  'full-access': 3,
};

function hasScope(key: OperatorApiKeyRecord, required: OperatorApiScope): boolean {
  return SCOPE_RANK[key.scope] >= SCOPE_RANK[required];
}

/** R19: a file whose path says env or secret is an env file: only a key with env access lists, reads or writes it. */
const isEnvLike = (relPath: string): boolean => /env|secret/i.test(relPath);

/**
 * R19: the same question for a file in a stack folder, asked of the path as sent and of where it really leads: a
 * plain-named link to .env is an env file. For a path not there yet, its nearest existing folder is followed (as
 * resolveJailedStackFile does) and the missing rest appended, so conf/new/x.txt through a linked conf still counts.
 * Round 1: a link on the way that leads nowhere (dangling) or in a circle (looping) counts as an env file, since
 * where it leads cannot be checked.
 */
function isEnvLikeIn(stackDir: string, relPath: string): boolean {
  if (isEnvLike(relPath)) return true;
  try {
    const full = path.resolve(stackDir, relPath);
    let existing = full;
    while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
      if (fs.lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
      existing = path.dirname(existing);
    }
    const real = path.join(fs.realpathSync(existing), path.relative(existing, full));
    return isEnvLike(path.relative(fs.realpathSync(stackDir), real));
  } catch (err) {
    // A path through a looping link (ELOOP) is one whose end cannot be checked; no stack folder: the read or save says so.
    return (err as NodeJS.ErrnoException).code === 'ELOOP';
  }
}

const SECRET_NAME_RE = /pass|secret|token|key|auth|webhook|cookie|private|credential/i;

/**
 * R19: a secret-named key whose value runs over several lines (a YAML block scalar, or a quote left open on the
 * key's line): every line after the first loses its text. The key's own line is left to the redactors.
 * ponytail: line-based, not a YAML parser. A quote counts as closed by the next line that holds the same quote
 * character (inside double quotes, not an escaped \"; inside single quotes, not YAML's '' escape), and a plain
 * (unquoted, no | or >) folded value is not followed.
 */
function blankSecretContinuations(content: string): string {
  let block = -1; // inside a block scalar: the indent of its key
  let quote = ''; // inside an open quote: its character
  /** `text` with its quote escapes taken out: \x inside double quotes, '' inside single quotes (YAML). */
  const unescaped = (text: string, q: string) => (q === '"' ? text.replace(/\\./g, '') : text.replace(/''/g, ''));
  return content
    .split('\n')
    .map((line) => {
      if (quote) {
        if (unescaped(line, quote).includes(quote)) quote = '';
        return '<REDACTED>';
      }
      const indent = line.length - line.trimStart().length;
      if (block >= 0) {
        if (!line.trim()) return line;
        if (indent > block) return `${line.slice(0, indent)}<REDACTED>`;
        block = -1;
      }
      // m[1]/m[3]: a quote before the key and right after it. "KEY"=v quotes the key only; - "KEY=v quotes the whole item.
      const m = line.match(/^\s*(?:-\s*)?(['"]?)([\w.-]+)(['"]?)\s*([:=])\s*(.*)$/);
      if (!m || !SECRET_NAME_RE.test(m[2] ?? '')) return line;
      const open = m[1] ?? '';
      const rest = m[5] ?? '';
      if (m[4] === ':' && /^[|>][+-]?\d*\s*(#.*)?$/.test(rest)) block = indent;
      else if (m[4] === '=' && open && !m[3] && !unescaped(rest, open).includes(open)) quote = open; // - "KEY=first line
      else if (/^['"]/.test(rest) && !unescaped(rest.slice(1), rest[0] ?? '').includes(rest[0] ?? '')) quote = rest[0] ?? '';
      return line;
    })
    .join('\n');
}

/**
 * R19: what a key below full-access gets of a file: the agent API's redaction of compose and env secrets, and in an
 * env file a value alone on its line (a Docker secret file) is taken out too.
 */
function redactForKey(envLike: boolean, content: string): string {
  const out = redactEnvSecrets(redactComposeYamlSecrets(blankSecretContinuations(content)));
  if (!envLike) return out;
  return out
    .split('\n')
    .map((line) => (!line.trim() || /^\s*#/.test(line) || /^\s*['"]?[\w.-]+['"]?\s*[=:]/.test(line) ? line : '<REDACTED>'))
    .join('\n');
}

/** R19: stack fields that can carry a credential (a command with a password, a probe address with a token, free notes). */
const SECRET_STACK_FIELDS = ['customBackupCmd', 'customRestoreCmd', 'httpProbeUrl', 'runbook'];
/** The probe address can also be set by this label. */
const hideSecretValues = (kv: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(kv).map(([k, v]) => [k, SECRET_NAME_RE.test(k) || k === 'quietus.probe' ? '<REDACTED>' : v]));

/**
 * A stack without what can hold a secret: the fields above are left out, and a container label or env hint whose name
 * says secret keeps its name and loses its value.
 */
export function withoutSecrets<T extends StackRecord>(stack: T): T {
  return {
    ...Object.fromEntries(Object.entries(stack).filter(([k]) => !SECRET_STACK_FIELDS.includes(k))),
    containers: stack.containers.map((ct) => ({ ...ct, labels: hideSecretValues(ct.labels), envHints: hideSecretValues(ct.envHints) })),
  } as T;
}

/** R19: the stack a key is shown. Every route that answers with a stack goes through here. */
const stackForKey = (key: OperatorApiKeyRecord, stack: StackRecord): StackRecord => (hasScope(key, 'full-access') ? stack : withoutSecrets(stack));

/**
 * External Operator API (/api/v1/*) for the user's normal agents, CLI tools, and scripts.
 * Separate from the sandboxed healer API (/api/agent/*).
 * Disabled by default via settings.operatorApiEnabled; requires a scoped SHA-256 API key.
 */
export function createOperatorApiRouter(deps: {
  db: QuietusDB;
  docker: DockerApi;
  events: EventHub;
  stacksDir: string;
  locks: OperationLockManager;
}): Hono<{ Variables: { apiKey: OperatorApiKeyRecord } }> {
  const app = new Hono<{ Variables: { apiKey: OperatorApiKeyRecord } }>();

  app.use('*', async (c, next) => {
    const settings = deps.db.getSettings();
    if (!settings.operatorApiEnabled) {
      return c.json({ error: 'operator-api-disabled' }, 403);
    }
    const auth = c.req.header('Authorization') ?? '';
    const rawKey = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!rawKey) return c.json({ error: 'missing-api-key' }, 401);

    const record = deps.db.verifyOperatorApiKey(rawKey);
    if (!record) return c.json({ error: 'invalid-or-revoked-api-key' }, 401);
    c.set('apiKey', record);
    await next();
  });
  app.use('*', logActions(deps.db, '/api/v1', (c) => `key:${(c.get('apiKey') as OperatorApiKeyRecord).name}`));

  app.get('/stacks', (c) => {
    const key = c.get('apiKey');
    return c.json({ stacks: deps.db.listStacks().map((s) => stackForKey(key, s)) });
  });

  app.get('/stacks/:name', (c) => {
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    return c.json({ stack: stackForKey(c.get('apiKey'), stack) });
  });

  app.patch('/stacks/:name', async (c) => {
    const key = c.get('apiKey');
    if (!hasScope(key, 'tags-and-tiers')) return c.json({ error: 'insufficient-scope', required: 'tags-and-tiers' }, 403);
    const name = c.req.param('name');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // R09: not an object, or a field no key may set (pendingUpdate, failedUpdates, hold, anything unknown): 400.
    const refused = refuseStackFields(body, OPERATOR_STACK_FIELDS['full-access']);
    if (refused) return c.json(refused, 400);
    // R07 P2-3: a backup:skip= tag decides which folders a backup leaves out, the same power as backupDriver. Tags are
    // in every writing scope's list, so this one is a scope refusal (403); a field outside the list is 400 below.
    const skipChange = Object.hasOwn(body, 'tags') && skipTagSet(body.tags) !== skipTagSet(deps.db.getStack(name)?.tags);
    if (!hasScope(key, 'full-access') && skipChange) {
      return c.json({ error: 'insufficient-scope', required: 'full-access' }, 403);
    }
    // C02 fix round, ROOT A: the shared wrapper; on a protected stack an operator key never changes a guarded field.
    // R09: the key's scope names the fields it may set; any other is 400 naming it.
    const res = updateStackGuarded(deps.db, deps.stacksDir, name, body, 'operator', undefined, OPERATOR_STACK_FIELDS[key.scope]);
    if (!res.ok) return c.json(res.body, res.status);
    const updated = res.stack;
    deps.db.addWorkLog({
      queueId: null,
      stackName: name,
      actor: 'user',
      provider: `api-key:${key.name}`,
      outcome: 'info',
      summary: `API key "${key.name}" updated stack settings for ${name}`,
      details: null,
    });
    deps.events.broadcast('state', { at: Date.now() });
    return c.json({ stack: stackForKey(key, updated) });
  });

  app.get('/stacks/:name/files', (c) => {
    const key = c.get('apiKey');
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ files: [] });
    const stackDir = composePath.replace(/\/[^/]+$/, '');
    const files = listStackFiles(stackDir).filter((f) => key.allowEnvAccess || !(f.isEnv || isEnvLikeIn(stackDir, f.relPath)));
    return c.json({ files });
  });

  app.get('/stacks/:name/file', (c) => {
    const key = c.get('apiKey');
    const relPath = c.req.query('path') ?? '';
    if (!relPath) return c.json({ error: 'path-required' }, 400);
    if (isEnvLike(relPath) && !key.allowEnvAccess) {
      return c.json({ error: 'env-access-disabled-for-key' }, 403);
    }
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const stackDir = composePath.replace(/\/[^/]+$/, '');
    const envLike = isEnvLikeIn(stackDir, relPath);
    if (envLike && !key.allowEnvAccess) return c.json({ error: 'env-access-disabled-for-key' }, 403);
    try {
      const content = readJailedStackFile(stackDir, relPath);
      // R19: only a full-access key reads a file as it is.
      return c.json({ path: relPath, content: hasScope(key, 'full-access') ? content : redactForKey(envLike, content) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.put('/stacks/:name/file', async (c) => {
    const key = c.get('apiKey');
    if (!hasScope(key, 'full-access')) return c.json({ error: 'insufficient-scope', required: 'full-access' }, 403);
    const schema = z.object({ path: z.string().min(1), content: z.string() });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    if (isEnvLike(parsed.data.path) && !key.allowEnvAccess) {
      return c.json({ error: 'env-access-disabled-for-key' }, 403);
    }
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const no = enforceGuard(deps.db, stack, 'file-write', 'operator');
    if (no) return c.json(no.body, no.status);
    const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const stackDir = composePath.replace(/\/[^/]+$/, '');
    if (!key.allowEnvAccess && isEnvLikeIn(stackDir, parsed.data.path)) return c.json({ error: 'env-access-disabled-for-key' }, 403);
    try {
      // R23: as the UI's save: under the stack's lock, and a compose file the check refuses is put back.
      const res = await deps.locks.withStackLock(stack.name, 'file-save', () =>
        saveStackFileChecked(stackDir, parsed.data.path, parsed.data.content, () =>
          deps.docker.composeConfigValidate(stackComposeTarget(deps.stacksDir, stack, composePath)),
        ),
      );
      return c.json({ ok: true, backupPath: res.backupPath });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/stacks', async (c) => {
    const key = c.get('apiKey');
    if (!hasScope(key, 'lifecycle-ops')) return c.json({ error: 'insufficient-scope', required: 'lifecycle-ops' }, 403);
    const schema = z.object({ name: z.string().min(1), composeYaml: z.string().min(1), envText: z.string().optional(), deploy: z.boolean().default(true), confirmVolumes: z.array(z.string().min(1)).optional() });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    if (parsed.data.envText && !key.allowEnvAccess) return c.json({ error: 'env-access-disabled-for-key' }, 403);
    try {
      const target = await createValidatedStack(deps.docker, deps.stacksDir, parsed.data.name, parsed.data.composeYaml, parsed.data.envText, {
        confirmVolumes: parsed.data.confirmVolumes ?? [],
        protectedStacks: deps.db.listStacks().filter(isProtected),
        declared: deps.db,
        note: fileGuardNote(deps.db),
        trustedWriters: deps.db.getSettings().trustedWriters,
      });
      deps.db.confirmForeignVolumes(parsed.data.name, target.confirmedVolumes ?? [], 'replace');
      const output = parsed.data.deploy
        ? await deps.docker.composeUp(target)
        : 'Created (not deployed)';
      return c.json({ ok: true, composePath: target.composeFile, output, warnings: target.warnings });
    } catch (err) {
      return c.json(
        {
          error: err instanceof Error ? err.message : String(err),
          // An API caller confirms by resending with confirmVolumes set to exactly these names.
          ...(err instanceof ForeignVolumesError ? { code: err.code, volumes: err.volumes, confirmWith: { confirmVolumes: err.volumes } } : {}),
        },
        err instanceof StackExistsError || err instanceof StackBusyError ? 409 : 400,
      );
    }
  });

  // R05: clears the hold a failed rollback set (the only way to clear it; PATCH refuses `hold`).
  app.post('/stacks/:name/hold/clear', async (c) => {
    const key = c.get('apiKey');
    if (!hasScope(key, 'lifecycle-ops')) return c.json({ error: 'insufficient-scope', required: 'lifecycle-ops' }, 403);
    const stack = deps.db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    // A cleared hold lets the stack start again: an API key never clears one on a protected stack.
    const no = enforceGuard(deps.db, stack, 'compose-up', 'operator');
    if (no) return c.json(no.body, no.status);
    let warning = '';
    // Under the stack lock: a restore running now shows a hold too, and that one is not an operator's to clear.
    try {
      await deps.locks.withStackLock(stack.name, 'hold-clear', async () => {
        const hold = deps.db.getStack(stack.name)?.hold;
        if (!hold) return;
        const failed = await clearHold(deps.db, deps.docker, stack.name);
        if (failed.length) warning = `Hold cleared, but these restart policies could not be given back (set them by hand): ${failed.join('; ')}`;
        deps.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'user', provider: `api-key:${key.name}`, outcome: 'info', summary: `Hold cleared by API key "${key.name}"`, details: [hold.reason, warning].filter(Boolean).join('\n') });
        deps.events.broadcast('state', { at: Date.now() });
      });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: `${err.activeOp} in progress for ${stack.name}; the hold is not cleared while it runs`, code: 'stack-busy' }, 409);
      throw err;
    }
    return c.json({ ok: true, ...(warning ? { warning } : {}) });
  });

  app.post('/stacks/:name/:op', async (c) => {
    const key = c.get('apiKey');
    if (!hasScope(key, 'lifecycle-ops')) return c.json({ error: 'insufficient-scope', required: 'lifecycle-ops' }, 403);
    const name = c.req.param('name');
    const op = c.req.param('op');
    const stack = deps.db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const isSelf = stack.name === 'quietus' || stack.containers.some((ct) => ct.name === 'quietus');
    if (isSelf && op === 'down') return c.json({ error: 'cannot-down-self-stack' }, 400);
    const action = LIFECYCLE_ACTION[op];
    const no = action ? enforceGuard(deps.db, stack, action, 'operator') : null;
    if (no) return c.json(no.body, no.status);
    const composePath = resolveStackComposePath(deps.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const target = stackComposeTarget(deps.stacksDir, stack, composePath);

    let output = '';
    try {
      if (op === 'up') output = await deps.docker.composeUp(target);
      else if (op === 'down') output = await deps.docker.composeDown(target);
      else if (op === 'restart') output = await deps.docker.composeRestart(target);
      else if (op === 'pull') output = await deps.docker.composePull(target);
      else if (op === 'clean-orphans') output = await deps.docker.composeCleanOrphans(target);
      else return c.json({ error: 'unknown-lifecycle-op' }, 400);
    } catch (err) {
      // A refused start (foreign volumes, missing bind source...) ran nothing: say why. API keys never confirm.
      if (err instanceof ComposeNotStartedError) return c.json({ error: err.message }, 409);
      throw err;
    }
    // R11: the operator's down is left alone by the monitor until a start.
    if (op === 'down') deps.db.markOperatorStopped(name, stack.containers.map((x) => x.name));
    else if (op !== 'pull') deps.db.clearOperatorStopped(name);

    deps.events.broadcast('state', { at: Date.now() });
    return c.json({ ok: true, op, output });
  });

  return app;
}
