import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter } from '../src/server/agent-api.js';
import { REHEARSAL_ROUTES, createAgentRehearsalRouter } from '../src/server/agent-rehearsal-api.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { DockerApi } from '../src/server/docker.js';
import type { SubmitResult } from '../src/server/agent-session.js';
import type { RecipeStep } from '../src/server/rehearsal/recipe.js';
import { HelperFailed } from '../src/server/rehearsal/recipe-copy.js';
import type { CopySession, RehearsalReport } from '../src/server/rehearsal/runner.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

type Inspected = Awaited<ReturnType<DockerApi['inspectContainer']>>;

/**
 * C05: stacks `blog` and `vault`. Rehearsal A copies blog, rehearsal B copies vault. Containers Docker knows:
 * - `blog-web`: blog's live container (compose project label `blog`, no rehearsal label)
 * - `qreh-a-web`: rehearsal A's copy of blog's `web` service
 * - `qreh-a-proxy`: rehearsal A's egress proxy (Quietus's own, `quietus-proxy` service)
 * - `qreh-b-web`: rehearsal B's copy of vault's `web` service
 * - `qreh-a-lookalike`: blog's compose project label but no `quietus.rehearsal` label
 */
function setup(t: TestContext) {
  const dir = tmpDir(t, 'quietus-c05-');
  const stacksDir = path.join(dir, 'stacks');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  for (const name of ['blog', 'vault']) createStackOnDisk(stacksDir, name, ['services:', '  web:', '    image: nginx:1.25'].join('\n'));
  db.upsertDiscoveredContainers(['blog', 'vault'].map((name) =>
    makeContainer({ id: `c-${name}`, name: `${name}-web`, stackName: name, serviceName: 'web', image: 'nginx:1.25', currentTag: '1.25',
      composeFile: path.join(stacksDir, name, 'docker-compose.yml') })));
  for (const name of ['blog', 'vault']) db.updateStack(name, { apiTier: 'L3' });
  const blogQ = db.enqueue({ stackName: 'blog', kind: 'manual-task', summary: 'fix blog' })!.id;
  const vaultQ = db.enqueue({ stackName: 'vault', kind: 'manual-task', summary: 'fix vault' })!.id;

  const project = (p: string) => ({ 'com.docker.compose.project': p, 'com.docker.compose.service': 'web' });
  const known: Record<string, Record<string, string>> = {
    'blog-web': project('blog'),
    'qreh-a-web': { ...project('qreh-a'), 'quietus.rehearsal': 'reh-a', 'quietus.rehearsal.service': 'web' },
    'qreh-a-proxy': { ...project('qreh-a'), 'quietus.rehearsal': 'reh-a', 'quietus.rehearsal.service': 'quietus-proxy' },
    'qreh-b-web': { ...project('qreh-b'), 'quietus.rehearsal': 'reh-b', 'quietus.rehearsal.service': 'web' },
    'qreh-a-lookalike': project('blog'),
  };
  const docker = new FakeDocker({
    inspectContainer: async (name: string): Promise<Inspected> => {
      const labels = known[name];
      if (!labels) throw new Error(`no such container: ${name}`);
      return { Id: `id-${name}`, Name: `/${name}`, Config: { Labels: labels } };
    },
    getContainerLogs: async () => 'log line',
    restartContainer: async () => {},
    execInContainer: async () => ({ stdout: 'out', stderr: '' }),
  });
  const dbCalls: string[] = [];
  // Every db method a route calls is recorded: a refused request must make none.
  const spyDb = new Proxy(db, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        dbCalls.push(String(prop));
        return Reflect.apply(v, target, args);
      };
    },
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const updater = new StackUpdater(db, docker, backups, stacksDir);
  const events = new EventHub();
  class Worker extends WorkQueueWorker {
    // The live token stands in for a running job's; rehearsal tokens go through the real code.
    override validateAgentToken(token: string) {
      return token === 'live-tok' ? { stackName: 'blog', queueId: blogQ, mode: 'live' as const } : super.validateAgentToken(token);
    }
  }
  const worker = new Worker(db, docker, updater, events, 'http://127.0.0.1:1', 'http://127.0.0.1:1', {
    exec: async () => ({ stdout: '', stderr: '' }),
    selfRef: 'self',
  });
  const live = createAgentApiRouter({ db: spyDb, docker, backups, updater, worker, events, stacksDir, locks: new OperationLockManager() });
  // C05 part 2: an agent session runs on rehearsal A's copy only; what reached it is recorded.
  const steps: string[] = [];
  const submitted: unknown[] = [];
  const copyA: CopySession = {
    id: 'reh-a', services: ['web'], copyName: (svc) => `qreh-a-${svc}`,
    step: async (x: RecipeStep) => (steps.push(JSON.stringify(x)), x.type === 'edit-config-line' && x.file === 'missing.conf' ? { ok: false, reason: 'missing.conf is in no copied mount' } : { ok: true }),
    reset: async () => void steps.push('reset'),
    signal: new AbortController().signal,
    replayFresh: async () => ({ result: 'passed' }) as RehearsalReport,
    // p14 agent context: the rehearsal's own update, the copy's mounts, and a file read from the copy.
    update: { service: 'web', oldDigest: `nginx@sha256:${'a'.repeat(64)}`, newDigest: `nginx@sha256:${'b'.repeat(64)}` },
    layout: () => [{ service: 'web', image: `nginx@sha256:${'a'.repeat(64)}`, mounts: [{ target: '/etc/app.conf', source: 'conf/app.conf', kind: 'file', editable: true }] }],
    readFile: async (file) => {
      steps.push(`read ${file}`);
      if (file === 'missing.conf') throw new Error('missing.conf is in no copied mount of the rehearsal');
      if (file === 'broken.conf') throw new HelperFailed('Command failed: docker run --rm --name qreh-a-helper -v /srv/stacks/blog/conf:/d:ro img sh -c cat');
      return 'mode = old\nDB_PASSWORD=hunter2hunter2\n';
    },
  };
  const sessions = {
    get: (id: string) => (id === 'reh-a' ? copyA : null),
    submit: async (id: string, body: unknown): Promise<SubmitResult> => {
      if (id !== 'reh-a') return null;
      submitted.push(body);
      return (body as { steps?: unknown[] }).steps?.length ? { ok: true, recipeId: 'rc-1' } : { ok: false, result: 'failed', reasons: ['recipe: steps is empty'] };
    },
  };
  const reh = createAgentRehearsalRouter({ db: spyDb, docker, worker, stacksDir, sessions: () => sessions });
  const tokA = worker.issueRehearsalToken('blog', blogQ, 'reh-a');
  const tokB = worker.issueRehearsalToken('vault', vaultQ, 'reh-b');
  const call = (app: typeof reh | typeof live, method: string, p: string, token: string, body?: unknown) =>
    app.request(p, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { db, docker, dbCalls, worker, live, reh, tokA, tokB, blogQ, vaultQ, call, steps, submitted };
}

/** Method and path of every real route of a router (not its `*` middleware). */
const routesOf = (app: { routes: Array<{ method: string; path: string }> }) =>
  [...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].sort();

/** A body that would pass validation on any route, so a 403 is the scope check and not a 400. */
const bodyFor = (route: string) =>
  route.endsWith('/worklog')
    ? { stackName: 'blog', outcome: 'fixed', summary: 'x' }
    : { stack: 'blog', action: 'stack.restart', container: 'qreh-a-web', command: ['true'], params: { container: 'blog-web' } };

describe('C05: the rehearsal token reaches one copy and nothing else', () => {
  it('a rehearsal token on every live agent route answers 403 and touches neither Docker nor the database', async (t) => {
    const { live, tokA, docker, dbCalls, call } = setup(t);
    const routes = routesOf(live);
    assert.ok(routes.length >= 8, `the live router lists its routes: ${routes.join(', ')}`);
    const statuses: Record<string, number> = {};
    for (const r of routes) {
      const [method, p] = r.split(' ') as [string, string];
      statuses[r] = (await call(live, method, p.replace(/:[a-zA-Z]+/g, 'blog'), tokA, method === 'GET' ? undefined : bodyFor(p))).status;
    }
    assert.deepEqual(statuses, Object.fromEntries(routes.map((r) => [r, 403])));
    assert.deepEqual(docker.called(), []);
    assert.deepEqual(dbCalls, []);
  });

  it('a live token on every rehearsal route answers 403 and touches nothing', async (t) => {
    const { reh, docker, dbCalls, call } = setup(t);
    const routes = routesOf(reh);
    assert.ok(routes.length >= 5, `the rehearsal router lists its routes: ${routes.join(', ')}`);
    const statuses: Record<string, number> = {};
    for (const r of routes) {
      const [method, p] = r.split(' ') as [string, string];
      statuses[r] = (await call(reh, method, p.replace(/:[a-zA-Z]+/g, 'qreh-a-web'), 'live-tok', method === 'GET' ? undefined : bodyFor(p))).status;
    }
    assert.deepEqual(statuses, Object.fromEntries(routes.map((r) => [r, 403])));
    assert.deepEqual(docker.called(), []);
    assert.deepEqual(dbCalls, []);
  });

  it('the action list is exactly the built actions, each one route; an unbuilt action is an unknown route', async (t) => {
    const { reh, tokA, call } = setup(t);
    assert.deepEqual(Object.keys(REHEARSAL_ROUTES).sort(), [
      'config.edit', 'config.read', 'container.exec', 'container.restart', 'context.read', 'copy.reset', 'env.set', 'image.set', 'logs.read', 'recipe.submit', 'release-notes.read',
    ]);
    const listed = (await (await call(reh, 'GET', '/actions', tokA)).json()) as { actions: Record<string, string> };
    assert.deepEqual(listed.actions, REHEARSAL_ROUTES);
    assert.deepEqual(routesOf(reh).filter((r) => r !== 'GET /actions'), Object.values(REHEARSAL_ROUTES).sort());
    for (const p of ['/action', '/set-live-env', '/apply']) {
      assert.equal((await call(reh, 'POST', p, tokA, {})).status, 404, p);
    }
  });

  it("rehearsal A's token cannot reach B's copy, the live container, a lookalike, or the copy's proxy: 403, and only an inspect ran", async (t) => {
    const { reh, tokA, docker, call } = setup(t);
    const statuses: Record<string, number> = {};
    for (const name of ['qreh-b-web', 'blog-web', 'qreh-a-lookalike', 'qreh-a-proxy', 'nope']) {
      statuses[`logs ${name}`] = (await call(reh, 'GET', `/logs/${name}`, tokA)).status;
      statuses[`exec ${name}`] = (await call(reh, 'POST', '/exec', tokA, { container: name, command: ['id'] })).status;
      statuses[`restart ${name}`] = (await call(reh, 'POST', '/restart', tokA, { container: name })).status;
    }
    assert.deepEqual(statuses, Object.fromEntries(Object.keys(statuses).map((k) => [k, 403])));
    assert.deepEqual([...new Set(docker.called())], ['inspectContainer']);
  });

  it("the token's own copy container works, by the id Docker resolved", async (t) => {
    const { reh, tokA, docker, call } = setup(t);
    assert.equal((await call(reh, 'GET', '/logs/qreh-a-web', tokA)).status, 200);
    const ex = await call(reh, 'POST', '/exec', tokA, { container: 'qreh-a-web', command: ['sh', '-c', 'echo hi'] });
    assert.equal(ex.status, 200);
    assert.deepEqual(await ex.json(), { ok: true, stdout: 'out', stderr: '' });
    assert.equal((await call(reh, 'POST', '/restart', tokA, { container: 'qreh-a-web' })).status, 200);
    const acted = docker.calls.filter((c) => c.method !== 'inspectContainer').map((c) => [c.method, c.args[0]]);
    assert.deepEqual(acted, [['getContainerLogs', 'id-qreh-a-web'], ['execInContainer', 'id-qreh-a-web'], ['restartContainer', 'id-qreh-a-web']]);
    assert.deepEqual(docker.calls.find((c) => c.method === 'execInContainer')?.args[1], ['sh', '-c', 'echo hi']);
  });

  it('the context names the stack and the rehearsal the token is for', async (t) => {
    const { reh, tokB, call } = setup(t);
    const body = (await (await call(reh, 'GET', '/context', tokB)).json()) as { rehearsalId: string; stack: { name: string } };
    assert.equal(body.rehearsalId, 'reh-b');
    assert.equal(body.stack.name, 'vault');
  });

  it('a token past agentMaxMinutes is refused with 401', async (t) => {
    const { db, worker, reh, blogQ, call } = setup(t);
    db.updateSettings({ agentMaxMinutes: 5 });
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const tok = worker.issueRehearsalToken('blog', blogQ, 'reh-a');
    t.mock.timers.tick(5 * 60_000 - 1);
    assert.equal((await call(reh, 'GET', '/context', tok)).status, 200, 'still valid just before the limit');
    t.mock.timers.tick(2);
    assert.equal((await call(reh, 'GET', '/context', tok)).status, 401);
    assert.equal(worker.validateAgentToken(tok), null);
  });

  it('a token is revoked when its job finishes, is cancelled, or Quietus restarts; others stay', async (t) => {
    const { db, worker, reh, tokA, tokB, blogQ, vaultQ, call } = setup(t);
    assert.equal((await call(reh, 'GET', '/context', tokA)).status, 200);
    await worker.cancel(blogQ);
    assert.equal((await call(reh, 'GET', '/context', tokA)).status, 401, 'cancel');
    assert.equal((await call(reh, 'GET', '/context', tokB)).status, 200, "another job's token stays");

    // Finish: a job for a stack that no longer exists ends at once.
    const goneQ = db.enqueue({ stackName: 'gone', kind: 'manual-task', summary: 'x' })!.id;
    const tokGone = worker.issueRehearsalToken('gone', goneQ, 'reh-g');
    db.updateQueueItem(vaultQ, { status: 'cancelled' });
    await worker.tick();
    assert.notEqual(db.listQueue(50).find((q) => q.id === goneQ)?.status, 'pending', 'the job ran');
    assert.equal(worker.validateAgentToken(tokGone), null, 'finish');

    const tokC = worker.issueRehearsalToken('blog', blogQ, 'reh-c');
    await worker.recoverAfterRestart();
    assert.equal(worker.validateAgentToken(tokC), null, 'restart');
    assert.equal(worker.validateAgentToken(tokB), null, 'restart revokes every rehearsal token');
  });

  it('a rehearsal token is compared whole', (t) => {
    const { worker, tokA, blogQ } = setup(t);
    assert.deepEqual(worker.validateAgentToken(tokA), { stackName: 'blog', queueId: blogQ, mode: 'rehearsal', rehearsalId: 'reh-a' });
    for (const bad of [tokA.slice(0, -1), `${tokA}0`, '', tokA.toUpperCase()]) assert.equal(worker.validateAgentToken(bad), null, bad);
  });
});

describe('C05 part 2: the copy-changing routes reach the session copy only', () => {
  const NEW = `sha256:${'b'.repeat(64)}`;

  it("a token with no agent session on its copy gets 409 on every step route; nothing reaches A's session", async (t) => {
    const { reh, tokB, call, steps, submitted, docker } = setup(t);
    const statuses: Record<string, number> = {};
    for (const [p, body] of [['/set-env', { service: 'web', name: 'A', value: 'b' }], ['/set-image', { service: 'web', digest: NEW }], ['/edit-config', { file: 'a.conf', old: 'x', new: 'y' }], ['/reset', {}], ['/submit-recipe', { v: 1, steps: [] }]] as const) {
      statuses[p] = (await call(reh, 'POST', p, tokB, body)).status;
    }
    assert.deepEqual(statuses, { '/set-env': 409, '/set-image': 409, '/edit-config': 409, '/reset': 409, '/submit-recipe': 409 });
    assert.deepEqual([steps, submitted], [[], []]);
    assert.deepEqual(docker.called().filter((m) => m !== 'inspectContainer'), [], 'only the response mask read the copy');
  });

  it('set-env, set-image and edit-config are one recipe step on the session copy; reset resets it', async (t) => {
    const { reh, tokA, call, steps } = setup(t);
    assert.equal((await call(reh, 'POST', '/set-env', tokA, { service: 'web', name: 'MODE', value: 'on' })).status, 200);
    assert.equal((await call(reh, 'POST', '/set-image', tokA, { service: 'web', digest: NEW })).status, 200);
    assert.equal((await call(reh, 'POST', '/edit-config', tokA, { file: 'app.conf', old: 'a = 1', new: 'a = 2' })).status, 200);
    assert.equal((await call(reh, 'POST', '/reset', tokA, {})).status, 200);
    assert.deepEqual(steps, [
      JSON.stringify({ type: 'set-env', service: 'web', name: 'MODE', value: 'on' }),
      JSON.stringify({ type: 'set-image', service: 'web', digest: NEW }),
      JSON.stringify({ type: 'edit-config-line', file: 'app.conf', old: 'a = 1', new: 'a = 2' }),
      'reset',
    ]);
  });

  it('a service outside the copy is 403, a step that does not validate is 400, a failed step is 422 with its reason', async (t) => {
    const { reh, tokA, call, steps } = setup(t);
    assert.equal((await call(reh, 'POST', '/set-env', tokA, { service: 'db', name: 'A', value: 'b' })).status, 403);
    assert.equal((await call(reh, 'POST', '/set-image', tokA, { service: 'web', digest: 'latest' })).status, 400);
    assert.equal((await call(reh, 'POST', '/edit-config', tokA, { file: '../etc/passwd', old: 'a', new: 'b' })).status, 400);
    const bad = await call(reh, 'POST', '/edit-config', tokA, { file: 'missing.conf', old: 'a', new: 'b' });
    assert.equal(bad.status, 422);
    assert.match(JSON.stringify(await bad.json()), /no copied mount/);
    assert.deepEqual(steps, [JSON.stringify({ type: 'edit-config-line', file: 'missing.conf', old: 'a', new: 'b' })]);
  });

  it('submit-recipe answers pass with the stored id or fail with reasons', async (t) => {
    const { reh, tokA, call, submitted } = setup(t);
    const ok = await call(reh, 'POST', '/submit-recipe', tokA, { v: 1, steps: [{ type: 'set-image', service: 'web', digest: NEW }] });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, recipeId: 'rc-1' });
    const no = await call(reh, 'POST', '/submit-recipe', tokA, { v: 1, steps: [] });
    assert.equal(no.status, 422);
    assert.deepEqual(await no.json(), { ok: false, result: 'failed', reasons: ['recipe: steps is empty'] });
    assert.equal(submitted.length, 2);
  });
});

describe('p14: what the agent is told about its copy', () => {
  it('C: the context names the rehearsal\'s own service and digests, not the stack\'s pending update of another service', async (t) => {
    const { reh, tokA, call, db } = setup(t);
    // The stack has a pending update of ANOTHER service (the real run: `server` was pending, the rehearsal was garage's).
    db.updateStack('blog', { pendingUpdate: { serviceName: 'other', containerName: 'blog-other', currentTag: '1', newTag: '2', semverDiff: 'major', watcher: 'wud', detectedAt: '2026-12-10T00:00:00Z', digest: `sha256:${'9'.repeat(64)}` } });
    const body = (await (await call(reh, 'GET', '/context', tokA)).json()) as { update: Record<string, unknown>; stack: Record<string, unknown> };
    assert.deepEqual(body.update, {
      service: 'web', oldDigest: `nginx@sha256:${'a'.repeat(64)}`, newDigest: `nginx@sha256:${'b'.repeat(64)}`, setImageDigest: `sha256:${'b'.repeat(64)}`,
    });
    assert.ok(!JSON.stringify(body).includes('9'.repeat(64)), 'another service\'s pending digest reached the agent');
    assert.equal('pendingUpdate' in body.stack, false);
  });

  it('A: the context lists, per service, the image and each bind mount as container path and stack-relative source', async (t) => {
    const { reh, tokA, tokB, call } = setup(t);
    const body = (await (await call(reh, 'GET', '/context', tokA)).json()) as { copy: unknown };
    assert.deepEqual(body.copy, [{ service: 'web', image: `nginx@sha256:${'a'.repeat(64)}`, mounts: [{ target: '/etc/app.conf', source: 'conf/app.conf', kind: 'file', editable: true }] }]);
    const none = (await (await call(reh, 'GET', '/context', tokB)).json()) as { copy: unknown; update: unknown };
    assert.deepEqual([none.copy, none.update], [null, null], 'no session on B: nothing of A');
  });

  it('review P3-4: release-notes never gives the running version\'s notes as the candidate\'s', async (t) => {
    const { reh, tokA, call } = setup(t);
    const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('[]', { status: 404 }));
    // No pending update is recorded for the session's service: there is no candidate tag to look notes up for.
    const res = await call(reh, 'GET', '/release-notes', tokA);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { preview: unknown; why?: string };
    assert.equal(body.preview, null);
    assert.match(body.why ?? '', /no new version is recorded for web/);
    assert.equal(fetched.mock.callCount(), 0, 'notes of the running version were looked up');
  });

  it('B: read-config returns the copy\'s file through the session, masked; refusals carry the reason', async (t) => {
    const { reh, tokA, tokB, call, steps } = setup(t);
    const ok = await call(reh, 'GET', '/read-config?file=conf%2Fapp.conf', tokA);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { file: string; content: string };
    assert.equal(body.file, 'conf/app.conf');
    assert.match(body.content, /^mode = old\n/);
    assert.ok(!body.content.includes('hunter2hunter2'), 'a secret value in the file reached the agent');
    assert.deepEqual(steps, ['read conf/app.conf']);
    const gone = await call(reh, 'GET', '/read-config?file=missing.conf', tokA);
    assert.equal(gone.status, 422);
    assert.match(((await gone.json()) as { reason: string }).reason, /in no copied mount/);
    // Review P3-5: a helper that failed answers a fixed reason, never the docker command with its host paths.
    const broken = await call(reh, 'GET', '/read-config?file=broken.conf', tokA);
    assert.equal(broken.status, 422);
    const why = ((await broken.json()) as { reason: string }).reason;
    assert.equal(why, 'the file could not be read from the copy');
    steps.pop();
    assert.equal((await call(reh, 'GET', '/read-config', tokA)).status, 400);
    assert.equal((await call(reh, 'GET', '/read-config?file=conf%2Fapp.conf', tokB)).status, 409);
    assert.equal(steps.length, 2, 'only A\'s two reads reached a session');
  });
});
