import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { DEFAULT_API_TIERS } from '../src/server/db.js';
import { REHEARSAL_ROUTE_ROWS } from '../src/server/rehearsal/routes.js';
import { protectedRig } from './helpers/protected-rig.js';

// C02 fix round, ROOT C: every mutating route of the UI, operator and agent routers, read from the Hono app itself,
// has a row here. A new mutating route without a row fails the first test; a row whose guard is deleted fails its own.

type Expect =
  /** Admin: no name 409, wrong name 409, right name not refused. */
  | 'name'
  /** Refused with 403 for this caller, with or without a typed name. */
  | 'forbidden'
  /** The protected tag does not refuse it (backup, restart, pull, a read): the route answers 2xx (or `status`). */
  | 'allowed'
  /** R22 round 1: an image the protected stack uses is kept (409 image-in-use) before any name is asked, typed or not. */
  | 'kept';
/** `text`: for an 'allowed' row that expects a 4xx, the body it must say, so a refusal for another reason fails (c02 review P3-3). */
type Case = { as: 'admin' | 'operator' | 'agent'; method: string; url: string; body?: unknown; expect: Expect; status?: number; text?: RegExp };
type Row = { cases: Case[] } | { notAStackChange: string } | { coveredBy: string };

const admin = (method: string, url: string, expect: Expect, body?: unknown, status?: number): Case => ({
  as: 'admin', method, url, expect, ...(body === undefined ? {} : { body }), ...(status === undefined ? {} : { status }),
});
const operator = (method: string, url: string, expect: Expect, body?: unknown): Case => ({ as: 'operator', method, url, expect, ...(body === undefined ? {} : { body }) });

/** What the guard calls each agent action (src/server/agent-api.ts AGENT_GUARD): read and backup pass, the rest refuse. */
const AGENT_ALLOWED = new Set(['context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check', 'health.probe', 'stack.backup']);
const AGENT_ACTIONS = [...new Set(DEFAULT_API_TIERS.flatMap((t) => t.allowedActions))];

const TABLE: Record<string, Row> = {
  'POST /api/auth/setup': { notAStackChange: 'first admin account' },
  'POST /api/auth/login': { notAStackChange: 'session' },
  'POST /api/auth/logout': { notAStackChange: 'session' },
  'POST /api/webhooks/watcher/:kind': { coveredBy: 'guard.test.ts: a watcher webhook update on a protected auto-all stack is held pending' },
  'POST /api/stats/refresh': { notAStackChange: 'reads stats' },
  'POST /api/stacks/sync': { notAStackChange: 'discovery; a protected row is never pruned (protected-fix.test.ts)' },
  'PATCH /api/stacks/:name': {
    cases: [
      admin('PATCH', '/api/stacks/vault', 'name', { tags: ['blue-green'] }),
      admin('PATCH', '/api/stacks/vault', 'name', { customBackupCmd: 'sh -c id' }),
      admin('PATCH', '/api/stacks/vault', 'name', { customRestoreCmd: 'sh -c id' }),
      admin('PATCH', '/api/stacks/vault', 'name', { backupDriver: 'custom' }),
      admin('PATCH', '/api/stacks/vault', 'name', { composeOverride: 'vault/compose.yaml' }),
    ],
  },
  // The rig's vault has no data mount: the route runs createBackup, which finds nothing to copy (400, not the guard).
  'POST /api/stacks/:name/backup': {
    cases: [{ ...admin('POST', '/api/stacks/vault/backup', 'allowed', undefined, 400), text: /Nothing to back up: this stack has no database and no writable folder mount/ }],
  },
  'POST /api/stacks/:name/backups/:id/restore': { cases: [admin('POST', '/api/stacks/vault/backups/bk1/restore', 'name')] },
  'POST /api/stacks/:name/backups/:id/forget-retry': {
    notAStackChange: 'retries the restic forget retention already chose (as a backup does); the live stack is untouched',
  },
  'POST /api/stacks/:name/probe/test': { notAStackChange: 'sends one HTTP request to the probe URL' },
  'POST /api/stacks/:name/probe/detect': { notAStackChange: 'sends HTTP requests to find a probe URL' },
  'POST /api/stacks/bulk-policy': { coveredBy: 'guard.test.ts: bulk-policy cannot remove protected' },
  'POST /api/stacks/:name/update': { cases: [admin('POST', '/api/stacks/vault/update', 'name', { serviceName: 'web', newTag: '1.25.1' })] },
  'POST /api/stacks/:name/version-tag': { cases: [admin('POST', '/api/stacks/vault/version-tag', 'name', { serviceName: 'web', tag: '1.25.1' })] },
  'POST /api/stacks/:name/briefing': { notAStackChange: 'an agent reads release notes; it has no access to the stack' },
  'POST /api/stacks/:name/skip': { notAStackChange: 'hides a waiting update in Quietus; the live stack is untouched' },
  'POST /api/stacks/:name/skip/end': { notAStackChange: 'offers a skipped update again; nothing is installed' },
  'POST /api/stacks': { coveredBy: 'protected-fix.test.ts: create cannot mount a protected stack volume or folder' },
  'POST /api/stacks/:name/lifecycle/:op': {
    cases: [
      admin('POST', '/api/stacks/vault/lifecycle/up', 'name'),
      admin('POST', '/api/stacks/vault/lifecycle/recreate', 'name'),
      admin('POST', '/api/stacks/vault/lifecycle/stop', 'name'),
      admin('POST', '/api/stacks/vault/lifecycle/down', 'name'),
      admin('POST', '/api/stacks/vault/lifecycle/clean-orphans', 'name'),
      admin('POST', '/api/stacks/vault/lifecycle/restart', 'allowed'),
      admin('POST', '/api/stacks/vault/lifecycle/pull', 'allowed'),
    ],
  },
  'POST /api/stacks/:name/containers/:containerName/exec': {
    cases: [admin('POST', '/api/stacks/vault/containers/vault-web/exec', 'forbidden', { command: 'id' })],
  },
  'POST /api/stacks/:name/containers/:containerName/:op': {
    cases: [
      admin('POST', '/api/stacks/vault/containers/vault-web/stop', 'name'),
      admin('POST', '/api/stacks/vault/containers/vault-web/restart', 'allowed'),
      admin('POST', '/api/stacks/vault/containers/vault-web/start', 'allowed'),
    ],
  },
  // R05: clearing a hold lets the stack start again, so it is a start on a protected stack (typed name, with or without start).
  'POST /api/stacks/:name/hold/clear': {
    cases: [admin('POST', '/api/stacks/vault/hold/clear', 'name'), admin('POST', '/api/stacks/vault/hold/clear', 'name', { start: true })],
  },
  'POST /api/stacks/:name/purge': { cases: [admin('POST', '/api/stacks/vault/purge', 'name', { removeVolumes: true })] },
  'POST /api/stacks/:name/file/restore': {
    cases: [admin('POST', '/api/stacks/vault/file/restore', 'name', { path: 'docker-compose.yml', backupRelPath: 'docker-compose.yml.bak' })],
  },
  'PUT /api/stacks/:name/file': { cases: [admin('PUT', '/api/stacks/vault/file', 'name', { path: 'docker-compose.yml', content: 'services: {}\n' })] },
  'DELETE /api/stacks/:name/images/:ref': {
    // An image no one uses still needs the URL stack's name; vault's own image is kept before any name is asked.
    cases: [admin('DELETE', '/api/stacks/vault/images/redis%3A7.2', 'name'), admin('DELETE', '/api/stacks/plain/images/nginx%3A1.25.0', 'kept')],
  },
  'POST /api/images/pin': { notAStackChange: 'the pinned-image list' },
  'POST /api/images/prune-dangling': { notAStackChange: 'untagged layers only; an image a container uses is never dangling' },
  'POST /api/volumes/orphans/remove': { notAStackChange: 'anonymous volumes no container uses; a named volume is refused' },
  // No typed-name case here: an image a protected stack uses is refused as in use before any name is asked, and the
  // host route has no stack of its own, so a typed name can never be the thing that lets a delete through.
  'DELETE /api/images/:ref': { cases: [admin('DELETE', '/api/images/nginx%3A1.25.0', 'kept'), admin('DELETE', '/api/images/5a1ed0c0ffee', 'kept')] },
  'POST /api/label-macros': { notAStackChange: 'saves a macro definition' },
  'DELETE /api/label-macros/:id': { notAStackChange: 'deletes a macro definition' },
  'POST /api/label-macros/run': { coveredBy: 'protected-fix.test.ts: a label macro run skips a protected stack' },
  'POST /api/templates/generate': { notAStackChange: 'returns generated YAML' },
  'POST /api/templates': { notAStackChange: 'saves a template' },
  'DELETE /api/templates/:id': { notAStackChange: 'deletes a template' },
  'POST /api/watchers/wud/sync': { coveredBy: 'protected-fix.test.ts: a WUD sync holds a protected auto-all update' },
  'POST /api/updates/check-floating': { coveredBy: 'registry.test.ts: the floating check stores a pending update and changes nothing on the host; c03-registry-hold.test.ts: nothing applies it' },
  'POST /api/operator-keys': { notAStackChange: 'API keys' },
  'POST /api/operator-keys/:id/revoke': { notAStackChange: 'API keys' },
  'POST /api/queue': { cases: [admin('POST', '/api/queue', 'forbidden', { stackName: 'vault', summary: 'look at it' })] },
  'POST /api/queue/:id/cancel': { notAStackChange: 'cancelling a job only stops work' },
  'POST /api/queue/:id/dismiss': { notAStackChange: 'dismissing an escalated job only closes its card' },
  'POST /api/queue/dismiss-escalated': { notAStackChange: 'dismissing escalated jobs only closes their cards' },
  'POST /api/queue/:id/retry': { coveredBy: 'p17-queue-actions.test.ts: Retry on a stack that is now protected is refused and the old job stays escalated' },
  'PATCH /api/settings': { notAStackChange: 'global settings' },
  'POST /api/notifications/test': { notAStackChange: 'sends a test message' },
  'POST /api/push/state': { notAStackChange: 'reads the alerts of this browser' },
  'POST /api/push/save': { notAStackChange: 'signs this browser up for alerts, or changes which it gets' },
  'POST /api/push/off': { notAStackChange: 'turns the alerts of this browser off' },
  'POST /api/push/test': { notAStackChange: 'sends this browser a test alert' },
  'POST /api/push/look': { notAStackChange: 'says which stack a person is looking at' },
  // c01: every rehearsal and recipe route (src/server/rehearsal/routes.ts REHEARSAL_ROUTE_ROWS), then real cases for
  // them. A rehearsal works on a copy and never touches the live stack, so the guard lets 'rehearse' through; saving or
  // deleting a recipe is a file-write: on a protected stack the admin types its name. The operator and agent APIs have
  // no rehearsal or recipe route (the first test reads all three routers), so there is no operator case to run.
  ...REHEARSAL_ROUTE_ROWS,
  'POST /api/stacks/:name/rehearse': { cases: [admin('POST', '/api/stacks/vault/rehearse', 'allowed', { service: 'web' })] },
  'POST /api/stacks/:name/rehearsals/:id/cancel': { notAStackChange: 'stops a rehearsal of a copy; the live stack is untouched' },
  'POST /api/stacks/:name/recipes': {
    cases: [admin('POST', '/api/stacks/vault/recipes', 'name', { v: 1, costs: [], steps: [{ type: 'exec', service: 'web', cmd: ['true'] }] })],
  },
  'DELETE /api/stacks/:name/recipes/:id': { cases: [admin('DELETE', '/api/stacks/vault/recipes/no-such-recipe', 'name')] },
  'POST /api/stacks/:name/recipes/:id/rehearse': {
    cases: [admin('POST', '/api/stacks/vault/recipes/no-such-recipe/rehearse', 'allowed', { service: 'web' }, 404)],
  },
  'POST /api/config/import/preview': { notAStackChange: 'dry run of a config import: reads, compares and writes nothing' },
  'POST /api/config/import': { coveredBy: 'guard.test.ts: config import keeps protected; protected-fix.test.ts: import keeps guarded fields' },
  'PATCH /api/v1/stacks/:name': {
    cases: [
      operator('PATCH', '/api/v1/stacks/vault', 'forbidden', { tags: [] }),
      operator('PATCH', '/api/v1/stacks/vault', 'forbidden', { customBackupCmd: 'sh -c id' }),
      operator('PATCH', '/api/v1/stacks/vault', 'forbidden', { backupDriver: 'custom' }),
    ],
  },
  'PUT /api/v1/stacks/:name/file': { cases: [operator('PUT', '/api/v1/stacks/vault/file', 'forbidden', { path: 'docker-compose.yml', content: 'x' })] },
  'POST /api/v1/stacks': { coveredBy: 'protected-fix.test.ts: create cannot mount a protected stack volume or folder' },
  'POST /api/v1/stacks/:name/hold/clear': { cases: [operator('POST', '/api/v1/stacks/vault/hold/clear', 'forbidden')] },
  'POST /api/v1/stacks/:name/:op': {
    cases: [
      operator('POST', '/api/v1/stacks/vault/up', 'forbidden'),
      operator('POST', '/api/v1/stacks/vault/down', 'forbidden'),
      operator('POST', '/api/v1/stacks/vault/clean-orphans', 'forbidden'),
      operator('POST', '/api/v1/stacks/vault/restart', 'allowed'),
      operator('POST', '/api/v1/stacks/vault/pull', 'allowed'),
    ],
  },
  'POST /api/agent/action': {
    cases: AGENT_ACTIONS.map((action) => ({
      as: 'agent' as const,
      method: 'POST',
      url: '/api/agent/action',
      body: { stack: 'vault', action, params: { backupId: 'bk1', command: 'occ upgrade', newTag: '1.25.1' } },
      expect: AGENT_ALLOWED.has(action) ? ('allowed' as const) : ('forbidden' as const),
      // context.* reads are GET routes (/api/agent/context/*): the action endpoint answers unsupported-action, not the guard.
      ...(action.startsWith('context.') ? { status: 400, text: /"error":"unsupported-action"/ } : {}),
    })),
  },
  'POST /api/agent/worklog': { notAStackChange: 'writes a work-log line' },
  // C05: the rehearsal token reaches only its own copy containers (qreh-<id>-*), never the live stack.
  'POST /api/agent-rehearsal/exec': { coveredBy: "agent-rehearsal-api.test.ts: rehearsal A's token cannot reach B's copy, the live container, a lookalike, or the copy's proxy" },
  'POST /api/agent-rehearsal/restart': { coveredBy: "agent-rehearsal-api.test.ts: rehearsal A's token cannot reach B's copy, the live container, a lookalike, or the copy's proxy" },
  ...Object.fromEntries(['set-env', 'set-image', 'edit-config', 'reset', 'submit-recipe'].map((p) => [
    `POST /api/agent-rehearsal/${p}`,
    { coveredBy: 'agent-rehearsal-api.test.ts: a token with no agent session on its copy gets 409; the step goes to its own session copy only' },
  ])),
  // 0.3.0: the same kind of token, for the two containers of its own bench.
  ...Object.fromEntries(['exec', 'try-move'].map((p) => [
    `POST /api/agent-move/${p}`,
    { coveredBy: 'moves-session.test.ts: only its own two containers, a move of its own stack only, nothing once the session is over' },
  ])),
};

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The JSON body's refusal code, or null (a 500 from a fake Docker call is "not refused"). */
async function code(res: Response): Promise<string | null> {
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === 'string' ? body.code : null;
}

async function runCase(t: TestContext, k: Case): Promise<void> {
  const r = await protectedRig(t);
  const send = (headers?: Record<string, string>) =>
    k.as === 'admin' ? r.ui(k.method, k.url, k.body, headers) : k.as === 'operator' ? r.operator(k.method, k.url, k.body) : r.agent(k.body);
  const label = `${k.as} ${k.method} ${k.url} ${JSON.stringify(k.body ?? null)}`;
  const before = r.files();
  const refusedCleanly = (what: string) => {
    assert.deepEqual(r.sideEffects(), [], `${label}: ${what} ran Docker`);
    assert.equal(r.files(), before, `${label}: ${what} changed a file`);
    assert.ok(r.db.getStack('vault')?.tags.includes('protected'), `${label}: ${what} left vault unprotected`);
  };
  r.resetCalls();
  if (k.expect === 'allowed') {
    const res = await send();
    // C02 round 3: 'allowed' means the route did its work, not merely that the guard let it through (a 500 fails).
    const ok = k.status === undefined ? res.status >= 200 && res.status < 300 : res.status === k.status;
    const text = await res.text();
    assert.ok(ok, `${label}: expected ${k.status ?? '2xx'}, got ${res.status} ${text}`);
    if (k.text) assert.match(text, k.text, `${label}: the ${res.status} is for another reason`);
    return;
  }
  if (k.expect === 'forbidden') {
    const bare = await send();
    assert.equal(bare.status, 403, `${label}: status`);
    assert.equal(await code(bare), 'protected', `${label}: code`);
    refusedCleanly('a 403');
    if (k.as === 'admin') {
      const typed = await send({ 'X-Confirm-Name': 'vault' });
      assert.equal(typed.status, 403, `${label}: a typed name does not lift the 403`);
      refusedCleanly('a 403 with the name');
    }
    return;
  }
  if (k.expect === 'kept') {
    for (const headers of [undefined, { 'X-Confirm-Name': 'vault' }]) {
      const res = await send(headers);
      assert.equal(res.status, 409, `${label}: status`);
      assert.equal(await code(res), 'image-in-use', `${label}: code`);
      refusedCleanly(headers ? 'a keep refusal with the name' : 'a keep refusal');
    }
    return;
  }
  const bare = await send();
  assert.equal(bare.status, 409, `${label}: no name`);
  assert.equal(await code(bare), 'confirm-name', `${label}: no name`);
  refusedCleanly('a refusal without the name');
  const wrong = await send({ 'X-Confirm-Name': 'Vault' });
  assert.equal(wrong.status, 409, `${label}: wrong name`);
  refusedCleanly('a refusal with the wrong name');
  const right = await send({ 'X-Confirm-Name': 'vault' });
  assert.ok(!['protected', 'confirm-name'].includes(String(await code(right))), `${label}: refused with the right name (${right.status})`);
}

describe('every mutating route against a protected stack (C02 ROOT C)', () => {
  it('every mutating route of the UI, operator and agent routers has a row, and every row is a route', async (t) => {
    const r = await protectedRig(t);
    const mutating = [...new Set(r.built.routes().filter((x) => MUTATING.has(x.method)).map((x) => `${x.method} ${x.path}`))];
    const missing = mutating.filter((k) => !(k in TABLE));
    assert.deepEqual(missing, [], 'routes with no row: add one (cases, notAStackChange or coveredBy)');
    assert.deepEqual(Object.keys(TABLE).filter((k) => !mutating.includes(k)), [], 'rows for routes that no longer exist');
    assert.ok(mutating.some((k) => k.startsWith('POST /api/v1/')) && mutating.some((k) => k.startsWith('POST /api/agent/')), 'all three routers enumerated');
  });

  for (const [route, row] of Object.entries(TABLE)) {
    if (!('cases' in row)) continue;
    for (const k of row.cases) {
      const what = k.as === 'agent' ? String((k.body as { action: string }).action) : `${k.url} ${k.body === undefined ? '' : JSON.stringify(k.body)}`;
      it(`${route}: ${k.as} ${what} -> ${k.expect}`, (t) => runCase(t, k));
    }
  }

  it('the confirm name is read from the X-Confirm-Name header or the JSON body, never the query string', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('POST', '/api/stacks/vault/lifecycle/down?confirmName=vault')).status, 400, 'a query string name is refused (C02 round 3)');
    assert.equal((await r.ui('POST', '/api/stacks/vault/lifecycle/down', { confirmName: 'vault' })).status, 200, 'the JSON body name counts');
  });
});
