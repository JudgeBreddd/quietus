// c01-recipe review round 3. P1-1: one choke point before every `up` (DockerClient.upGate, installed by
// StackUpdater.useRecipes): an `up` that would change the image of a service with an applicable recipe is refused
// (409, nothing starts) unless it is the updater's own (updaterUp). Plus P2-1 retire, P2-2 draft scope, P2-3 per-service
// lookup, P3-2 no command line in reasons, P3-3 no-digest live image, P3-4 the click message, and the held state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import type { RuntimeConfig } from '../src/server/config.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { type ComposeTarget, RecipeUpRefusedError, stackComposeTarget, UPDATER_UP, updaterUp } from '../src/server/compose-args.js';
import { DockerClient, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { composeHash, type Recipe, RecipeStore } from '../src/server/rehearsal/recipe.js';
import { liveProof } from '../src/server/rehearsal/runner.js';
import { EventHub } from '../src/server/sse.js';
import { type RecipeHooks, StackUpdater } from '../src/server/updater.js';
import { GET_ME } from '../src/server/apply.js';
import type { EscalationPayload } from '../src/server/notify.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const D3 = `sha256:${'3'.repeat(64)}`;
const D4 = `sha256:${'4'.repeat(64)}`;
const HASH = composeHash('services: {}\n');
/** C04: a proof written now (younger than rehearsalMaxAgeH). */
const FRESH = new Date().toISOString();
const IMG_OLD = `sha256:${'e'.repeat(64)}`;
const IMG_PULLED = `sha256:${'f'.repeat(64)}`;
const IMG_DB = `sha256:${'d'.repeat(64)}`;
/** The image of example/app:1.0.1, the update's target (its registry digest is the recipe's newDigest D2). */
const IMG_NEW = `sha256:${'a'.repeat(64)}`;

const draft = (over: Partial<Recipe> = {}): Recipe => ({
  v: 1,
  stack: 's1',
  steps: [
    { type: 'set-image', service: 'app', digest: D2 },
    { type: 'edit-config-line', file: 'app.conf', old: 'mode = old', new: 'mode = new' },
    { type: 'exec', service: 'app', cmd: ['migrate', '--yes'] },
  ],
  costs: [],
  provenAgainst: null,
  ...over,
});
const proven = (over: Partial<Recipe> = {}): Recipe => draft({ provenAgainst: { service: 'app', oldDigest: D1, newDigest: D2, composeHash: HASH, provenAt: FRESH }, ...over });

interface Opts {
  recipes?: Recipe[];
  /** The digest liveProof reads for the running service; null = an image with no registry digest. */
  live?: string | null;
  pendingDigest?: string;
  pendingService?: 'app' | 'db';
  /** The app image line of the compose file. */
  appImage?: string;
  execFails?: boolean;
  /** liveProof throws this (compose config failed). */
  proofFails?: string;
  /** The sync sees no image id (a Docker that does not report one): Quietus has no record of what a service ran. */
  noImageIds?: boolean;
  /** Only the first exec fails (a failed update, then a second click). */
  execFailsOnce?: boolean;
  /** Round 5 P2-1: the forward up runs app on IMG_NEW and a sync sees it (the health wait); the rollback up then fails. */
  newOnUpRollbackFails?: boolean;
  /** serviceShape reports app: running on its image, or the exited 1.0.1 leftover a failed rollback up left. */
  shapes?: boolean;
  /** C04: the stack's tags (default blue-green: no backup) and the data check hook. */
  tags?: string[];
  dataCheck?: RecipeHooks['dataCheck'];
  /** C04 review: the new container's last log lines; a pull that throws this; the stack's env secrets (liveProof). */
  logs?: string;
  pullFails?: string;
  secrets?: string[];
  /** C04 review: every up runs app on the image its compose line names (1.0.0 = IMG_OLD, else IMG_NEW). */
  upRunsCompose?: boolean;
  /** No pending update stored (the webhook and the WUD sync report it themselves). */
  noPending?: boolean;
}

async function setup(t: TestContext, o: Opts = {}) {
  const dir = tmpDir(t, 'qupgate-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 's1', ['services:', '  app:', `    image: ${o.appImage ?? 'example/app:1.0.0'}`, '  db:', '    image: example/db:1.0.0'].join('\n'));
  fs.writeFileSync(path.join(stacksDir, 's1', 'app.conf'), 'mode = old\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  // A sync stores each service's image id (service_images, round 4); a down drops the containers but keeps that.
  const started = [
    makeContainer({ id: 'c1', name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1.0.0', ...(o.noImageIds ? {} : { imageId: IMG_OLD }), currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath }),
    makeContainer({ id: 'c2', name: 's1-db-1', stackName: 's1', serviceName: 'db', image: 'example/db:1.0.0', ...(o.noImageIds ? {} : { imageId: IMG_DB }), currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath }),
  ];
  db.upsertDiscoveredContainers(started);
  const svc = o.pendingService ?? 'app';
  db.updateStack('s1', {
    tier: 'auto-minor',
    tags: o.tags ?? ['blue-green', 'window:02-05'],
    startupGraceSec: 1,
    pendingUpdate: o.noPending ? null : { serviceName: svc, containerName: `s1-${svc}-1`, currentTag: '1.0.0', newTag: '1.0.1', digest: o.pendingDigest ?? D2, semverDiff: 'patch', watcher: 'wud', detectedAt: new Date().toISOString() },
  });
  db.updateSettings({ watcherWebhookSecret: 'c04-hook-secret' });
  // The host: what each local reference resolves to, and the image id each container runs.
  const local: Record<string, string> = { 'example/app:1.0.0': IMG_OLD, 'example/db:1.0.0': IMG_DB };
  const running: Record<string, string> = { 's1-app-1': IMG_OLD, 's1-db-1': IMG_DB };
  let ups = 0;
  const upTargets: unknown[] = [];
  const execs: string[][] = [];
  const docker = new FakeDocker({
    composeConfigValidate: async () => ({ ok: true, name: 's1' }),
    serviceShape: async () => {
      if (!o.shapes) return new Map();
      const image = running['s1-app-1'] === IMG_OLD ? 'example/app:1.0.0' : 'example/app:1.0.1';
      const shape = { image, mounts: [], ports: [], envNames: [], imageEnvNames: [], networks: [], security: [], limits: {} };
      return new Map([['1', running['s1-app-1'] ? shape : { ...shape, stopped: true as const }]]);
    },
    listVolumes: async () => [],
    pullImage: async () => {
      if (o.pullFails) throw new Error(o.pullFails);
      return 'pulled';
    },
    getContainerLogs: async () => o.logs ?? '',
    // A pull moves the local tag to a new image; the running container keeps its own.
    composePull: async () => {
      local['example/app:1.0.0'] = IMG_PULLED;
      return 'pulled';
    },
    composeUp: async (target) => {
      ups += 1;
      upTargets.push(target);
      if (o.upRunsCompose) running['s1-app-1'] = fs.readFileSync(composePath, 'utf8').includes('image: example/app:1.0.0') ? IMG_OLD : IMG_NEW;
      if (o.newOnUpRollbackFails && ups === 4) running['s1-app-1'] = IMG_OLD; // the second rollback's up works
      if (o.newOnUpRollbackFails && (ups === 1 || ups === 3)) {
        running['s1-app-1'] = IMG_NEW;
        db.upsertDiscoveredContainers([{ ...started[0]!, image: 'example/app:1.0.1', imageId: IMG_NEW }, started[1]!]);
      }
      if (o.newOnUpRollbackFails && ups === 2) {
        delete running['s1-app-1']; // the old container could not be started: nothing of app runs
        throw new Error('rollback up failed: port is already allocated');
      }
      // An up after a down creates the containers again (the next sync sees them).
      if (!db.getStack('s1')?.containers.length) db.upsertDiscoveredContainers(started);
      return 'up';
    },
    // A down removes the containers; the sync after it (mocked away below) is done here.
    composeDown: async () => {
      db.upsertDiscoveredContainers([], [{ name: 's1', composeFile: composePath }]);
      return 'down';
    },
    imageId: async (ref) => local[ref] ?? null,
    inspectContainer: async (name) => {
      if (!running[name]) throw new Error(`No such container: ${name}`);
      return { Id: name, Name: `/${name}`, Image: running[name], State: { Status: 'running' } };
    },
    listContainers: async () => db.getStack('s1')!.containers,
    execInContainer: async (name, args) => {
      execs.push([name, ...args]);
      if (o.execFails || (o.execFailsOnce && execs.length === 1)) throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: 'access denied' });
      return { stdout: 'done\n', stderr: '' };
    },
    restartContainer: async () => undefined,
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const store = new RecipeStore(db.sqlite);
  const ids = (o.recipes ?? [proven()]).map((r) => store.save(r));
  let proofs = 0;
  updater.useRecipes({
    store,
    liveProof: async (_stack: StackRecord, service: string, from?: { imageId: string }) => {
      proofs++;
      if (o.proofFails) throw new Error(o.proofFails);
      if (o.live !== undefined) return { oldDigest: o.live === null ? null : `example/app@${o.live}`, composeHash: HASH, secrets: o.secrets ?? [] };
      // The digest of the from-image it is handed; bae872b's hook read the record itself (no from), emulated here.
      const id = from?.imageId ?? db.serviceImage('s1', service)?.imageId;
      return { oldDigest: `example/app@${id === IMG_NEW ? D2 : D1}`, composeHash: HASH, secrets: o.secrets ?? [] };
    },
    policy: () => 'wait',
    ...(o.dataCheck ? { dataCheck: o.dataCheck } : {}),
  });
  const alerts: string[] = [];
  updater.escalate = async (p: EscalationPayload) => void alerts.push(p.reason);
  const cfg: RuntimeConfig = {
    port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
  };
  db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  const events = new EventHub();
  db.updateStack('s1', { apiTier: 'L2' });
  const queueId = db.enqueue({ stackName: 's1', kind: 'manual-task', summary: 'fix s1' })!.id; // r05: enqueue may return null on a held stack; s1 is not held
  class S1TokenWorker extends WorkQueueWorker {
    override validateAgentToken(token: string) {
      return token === 's1-tok' ? { stackName: 's1', queueId, mode: 'live' as const } : null;
    }
  }
  const worker = new S1TokenWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  t.mock.method(monitor, 'syncAndCheck', async () => undefined);
  const { app, syncWudFromApi } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
  const cookie = `quietus_session=${db.createSession('admin')}`;
  db.updateSettings({ operatorApiEnabled: true });
  const { rawKey } = db.createOperatorApiKey({ name: 'ops', scope: 'full-access', allowEnvAccess: true });
  const json = { 'Content-Type': 'application/json' };
  const call = async (p: string, method: string, headers: Record<string, string>, body?: unknown) => {
    const res = await app.request(p, { method, headers: { ...json, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const ui = (p: string, method = 'POST', body?: unknown) => call(`/api${p}`, method, { Cookie: cookie }, body);
  const op = (p: string, method = 'POST', body?: unknown) => call(`/api/v1${p}`, method, { Authorization: `Bearer ${rawKey}` }, body);
  const agent = (action: string, params: Record<string, unknown> = {}) => call('/api/agent/action', 'POST', { Authorization: 'Bearer s1-tok' }, { stack: 's1', action, params });
  const notes = () => db.listWorkLogs().map((w) => `${w.summary}\n${w.details ?? ''}`);
  const window = new Date(2026, 11, 8, 3, 0, 0);
  /** The webhook and WUD paths start the update without awaiting it: wait for the stack lock to be let go. */
  const settle = async () => {
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (!locks.isStackLocked('s1')) break;
    }
    await new Promise((r) => setTimeout(r, 10));
  };
  const webhook = async () => {
    const res = await app.request('/api/webhooks/watcher/custom', {
      method: 'POST',
      headers: { ...json, 'X-Quietus-Secret': 'c04-hook-secret' },
      body: JSON.stringify({ container: 's1-app-1', image: 'example/app', currentTag: '1.0.0', newTag: '1.0.1', digest: D2 }),
    });
    assert.equal(res.status, 200, await res.text());
    await settle();
  };
  const wud = async () => {
    const rows = [{ name: 's1-app-1', image: { name: 'example/app', tag: { value: '1.0.0' } }, result: { tag: '1.0.1', digest: D2 }, updateAvailable: true }];
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(rows)));
    await syncWudFromApi('http://wud.test');
    await settle();
  };
  const healthFixes = () => db.listQueue().filter((q) => q.stackName === 's1' && q.kind === 'health-fix');
  return { db, docker, backups, updater, store, ids, stacksDir, composePath, local, running, execs, upTargets, ups: () => ups, proofs: () => proofs, ui, op, agent, notes, window, alerts, webhook, wud, healthFixes, monitor, locks };
}

const REFUSED = /change its image with Update so the recipe replays/;

describe('round 3 P1-1: no route recreates a service with a recipe onto another image', () => {
  it('operator API: pull, then up: 409, nothing started; then the Update click replays the recipe', async (t) => {
    const s = await setup(t);
    assert.equal((await s.op('/stacks/s1/pull')).status, 200);
    const up = await s.op('/stacks/s1/up');
    assert.equal(up.status, 409, JSON.stringify(up.body));
    assert.match(String(up.body.error), REFUSED);
    assert.equal(s.ups(), 0, 'the service was recreated');
    const clean = await s.op('/stacks/s1/clean-orphans');
    assert.equal(clean.status, 409, JSON.stringify(clean.body));
    assert.equal(s.ups(), 0);
    const click = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(click.status, 200, JSON.stringify(click.body));
    assert.equal(s.ups(), 1);
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
  });

  it('UI lifecycle: pull, then up or clean-orphans: 409, nothing started', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    for (const what of ['up', 'clean-orphans']) {
      const r = await s.ui(`/stacks/s1/lifecycle/${what}`);
      assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.body)}`);
      assert.match(String(r.body.error), REFUSED);
    }
    assert.equal(s.ups(), 0);
  });

  it('file save of a new tag with recreate: the file is saved, the recreate refused (409)', async (t) => {
    const s = await setup(t);
    const content = fs.readFileSync(s.composePath, 'utf8').replace('example/app:1.0.0', 'example/app:1.0.1');
    const r = await s.ui('/stacks/s1/file', 'PUT', { path: path.basename(s.composePath), content, recreate: true });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), /not recreated: .*change its image with Update/);
    assert.equal(s.ups(), 0);
    assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('example/app:1.0.1'), 'the save itself stands');
  });

  it('.env ${APP_TAG} edit with recreate: 409, nothing started', async (t) => {
    const s = await setup(t, { appImage: 'example/app:${APP_TAG:-1.0.0}' });
    const r = await s.ui('/stacks/s1/file', 'PUT', { path: '.env', content: 'APP_TAG=1.0.1\n', recreate: true });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), REFUSED);
    assert.equal(s.ups(), 0);
  });

  it('agent compose.up after a pull: 409, nothing started (with and without a service)', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    for (const params of [{}, { service: 'app' }]) {
      const r = await s.agent('compose.up', params);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(String(r.body.error), REFUSED);
    }
    assert.equal(s.ups(), 0);
  });

  it('an up that changes no image runs; an up of only db (--no-deps) runs even after app was pulled', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/up')).status, 200);
    assert.equal(s.ups(), 1);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    assert.equal((await s.agent('compose.up', { service: 'db' })).status, 200);
    assert.equal(s.ups(), 2);
  });

  it("the updater's own replay and its rollback pass the gate (both ups run, flagged updaterUp)", async (t) => {
    const s = await setup(t, { execFails: true });
    s.local['example/app:1.0.1'] = IMG_PULLED;
    const click = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(click.status, 500, JSON.stringify(click.body));
    assert.equal(s.ups(), 2, 'forward up and rollback up');
    assert.ok(s.notes().some((n) => n.startsWith('Rolled back app')), s.notes().join('\n---\n'));
  });

  it('a request cannot set the updater flag: a body field named like it changes nothing', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    const r = await s.ui('/stacks/s1/lifecycle/up', 'POST', { 'quietus.updater-up': true, UPDATER_UP: true, confirmVolumes: [] });
    assert.equal(r.status, 409);
    assert.equal(s.ups(), 0);
  });

  it('a stack with no recipe: the gate makes no Docker call (one SELECT only)', async (t) => {
    const s = await setup(t, { recipes: [proven({ stack: 'other' })] });
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    assert.equal((await s.ui('/stacks/s1/lifecycle/up')).status, 200);
    assert.deepEqual(s.docker.called(), ['composePull', 'composeUp']);
    assert.equal(s.proofs(), 0);
  });

  it('route enumeration: every compose `up` in src goes through the two gated DockerClient methods; only the updater sets the flag', () => {
    const src = path.resolve(import.meta.dirname, '..', 'src');
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
    const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');
    const where = (re: RegExp) => files.filter((f) => re.test(read(f))).sort();
    // Round 4 P3-1: comments out (a doc line may say `up`), then ANY 'up' / "up" / `up` string, wherever it sits (first,
    // last, alone in a variable). Only these server files have one: docker.ts builds the two gated ups, the runner its
    // own rehearsal project's, and app.ts / operator-api.ts only compare a route's op with it.
    const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    const UP = /['"`]up['"`]/;
    const server = files.filter((f) => f.startsWith('server/') && UP.test(code(f))).sort();
    assert.deepEqual(server, ['server/app.ts', 'server/docker.ts', 'server/moves/engine.ts', 'server/moves/live.ts', 'server/moves/session.ts', 'server/operator-api.ts', 'server/rehearsal/mounts.ts', 'server/rehearsal/runner.ts']);
    // 0.3.0: engine.ts and session.ts start their own closed stage (project qreh-<id>, buildCopyDefinition), never the app.
    // live.ts is the one place outside docker.ts that starts a real app: one line, in LiveMoves, under the stack lock.
    assert.match(code('server/moves/engine.ts'), /const compose = \(\.\.\.a: string\[\]\)[^\n]*d\.run\(\['compose', '-p', project, '-f', file, \.\.\.a\]/);
    for (const l of code('server/moves/engine.ts').split('\n').filter((x) => UP.test(x))) assert.match(l, /await compose\('up', '-d'/, l);
    for (const l of code('server/moves/session.ts').split('\n').filter((x) => UP.test(x))) assert.match(l, /'compose', '-p', projectOf\(id\), '-f', file, 'up'/, l);
    assert.equal(code('server/moves/live.ts').split('\n').filter((x) => UP.test(x)).length, 1);
    assert.deepEqual(where(/new LiveMoves\(/), ['server/moves/manager.ts']);
    assert.match(code('server/moves/manager.ts'), /withStackLock\(row\.stack, 'move', \(\) => locks\.withGlobalLock\([^\n]*this\.live\.apply\(row\)/);
    for (const f of ['server/app.ts', 'server/operator-api.ts']) {
      for (const l of code(f).split('\n').filter((x) => UP.test(x))) assert.match(l, /op === ['"]up['"]/, `${f}: ${l}`);
    }
    // mounts.ts: only the overlay's upper folder name.
    for (const l of code('server/rehearsal/mounts.ts').split('\n').filter((x) => UP.test(x))) assert.match(l, /path\.join\(base, 'up'\)/, l);
    // No other way to make a container from an image: no compose create/run, and Engine API /containers/create in one place.
    assert.deepEqual(files.filter((f) => /compose\([^)]*['"`](create|run)['"`]/.test(code(f))), []);
    // 0.4.0: a helper makes its own next version: one call, from one file, always with Quietus's own image by its digest.
    assert.deepEqual(where(/containers\/create/), ['server/docker.ts']);
    assert.equal([...code('server/docker.ts').matchAll(/containers\/create/g)].length, 1);
    assert.deepEqual(where(/createContainer\(/), ['server/docker.ts', 'server/link/update.ts']);
    assert.deepEqual([...code('server/link/update.ts').matchAll(/createContainer\([^\n]*/g)].map((m) => m[0]), ['createContainer(s.newName, body);']);
    assert.match(code('server/link/update.ts'), /const image = `\$\{HELPER\.image\}@\$\{digest\}`;\s+const body = nextContainer\(old, oldImage\.Config \?\? \{\}, image\);/);
    // Round 5 P3-2: ANY 'run' / 'create' literal, wherever it sits (an args array kept in a variable, a runDocker(['compose',
    // ..., 'run']), a `docker run`), is one of these lines: Quietus's own helper containers and networks, and the shadow
    // dry-run's isolated copy. None is a compose run/create of a stack service.
    // docker.ts's one line is r07's read-only mount reader (measureMount and archiveMount); backups.ts's is the restore helper.
    const RUN = /['"`](run|create)['"`]/;
    const runLines = (f: string) => code(f).split('\n').filter((l) => RUN.test(l));
    const runs = Object.fromEntries(files.filter((f) => RUN.test(code(f))).sort().map((f) => [f, runLines(f).length]));
    // docker.ts: C05 round 5's protected-guard host check (resolveOnHost) and R07's read-only mount reader (mountReader),
    // both Quietus's own image.
    // 0.4.0: and the one that removes a helper's own container (startOwnRemoval).
    // backup-proof.ts: U03's throwaway database a backup is loaded into, with no network.
    assert.deepEqual(runs, { 'server/backup-proof.ts': 1, 'server/backups.ts': 1, 'server/docker.ts': 3, 'server/link/update.ts': 1, 'server/moves/engine.ts': 1, 'server/moves/session.ts': 1, 'server/moves/source.ts': 1, 'server/rehearsal/helper.ts': 2, 'server/rehearsal/runner.ts': 1, 'server/sandbox.ts': 3, 'server/shadow.ts': 2 });
    for (const f of Object.keys(runs)) for (const l of runLines(f)) assert.doesNotMatch(l, /compose/, `${f}: ${l}`);
    // 0.3.0: the app's own export, the agent's bench and the old Postgres on a copy: none has a network.
    for (const f of ['engine', 'session', 'source']) for (const l of runLines(`server/moves/${f}.ts`)) assert.match(l, /'run', .*'--network', 'none'/, l);
    const dockerRuns = runLines('server/docker.ts');
    assert.equal(dockerRuns.filter((l) => /'run', '--rm', '--name', name, '--label', 'quietus\.helper=resolve'/.test(l)).length, 1, dockerRuns.join('\n'));
    assert.equal(dockerRuns.filter((l) => /'--label', `quietus\.helper=\$\{role\}`, '--network', 'none'/.test(l)).length, 1, dockerRuns.join('\n'));
    assert.equal(dockerRuns.filter((l) => /'run', .*'--pull', 'never', .*'quietus\.helper=leave', .*'--network', 'none'/.test(l)).length, 1, dockerRuns.join('\n'));
    // 0.4.0: the container that swaps a helper for its next version: the old image, no network, and not --rm.
    assert.match(runLines('server/link/update.ts')[0] ?? '', /'run', '-d', '--restart', 'unless-stopped', '--pull', 'never', .*SWAP_KIND.*'--network', 'none'/);
    assert.match(runLines('server/backup-proof.ts')[0] ?? '', /'--label', 'quietus\.helper=proof', .*'--network', 'none'/);
    assert.match(runLines('server/backups.ts')[0] ?? '', /'--label', RESTORE_HELPER_LABEL, .*'--network', 'none'/);
    // C01-ui P3-7: a whole command in one string or template ("docker compose run ...", `docker run ${x}`) is caught
    // too. Only two strings say run near docker/compose, both prose: the agent's instruction text and a refusal message.
    // Ceiling (ponytail): a scan of source text, one literal at a time. A command glued from pieces ('docker ' + verb,
    // [...base, verb]) or built by a helper from words held elsewhere (a config value, a table of verbs) is not seen;
    // the RUN count above catches a new 'run'/'create' literal, not a verb that never appears as one.
    const LIT = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
    const CMD = /\b(docker|compose)\b[^'"`\n]*\b(run|create)\b/;
    const cmds = files.flatMap((f) => [...code(f).matchAll(LIT)].filter((m) => CMD.test(m[0])).map((m) => `${f}: ${m[0].slice(0, 60)}`)).sort();
    assert.deepEqual(cmds, [
      'server/compose-args.ts: `Refusing to run compose for ${input.stackName}: it would ru',
      "server/db.ts: 'Use ONLY the Quietus Scoped API described in your starter i",
      // 0.4.0: the command "Add machine" shows, for the owner to paste on the other machine. Quietus never runs it.
      "shared/add-machine.ts: '-v /var/run/docker.sock:/var/run/docker.sock'",
      'shared/add-machine.ts: `docker run -d --name ${HELPER.container} --restart unless-s',
    ]);
    const docker = read('server/docker.ts');
    for (const m of ['composeUp', 'composeCleanOrphans']) {
      // R05's stack hold is asked first: a held stack is refused before any recipe replay is considered. C01-ui P2:
      // inside the stack lock (the whole body runs under it).
      const body = new RegExp(`async ${m}\\([^)]*\\)[^{]*\\{\\s*return upUnderStackLock\\(this\\.stackLocks, target\\.stackName, async \\(\\) => \\{\\s*this\\.refuseIfHeld\\(target\\.stackName\\);\\s*await this\\.preflight\\(target, 'start', async \\(\\) => this\\.upGate\\?\\.`).test(docker);
      assert.ok(body, `${m} does not ask the hold, then upGate, first`);
    }
    // The 'up' calls in docker.ts are inside those two methods only.
    const ups = [...docker.matchAll(/\['up'/g)].length;
    assert.equal(ups, 2);
    // The runner's ups run its own rehearsal project file, never a stack's (C05 part 2: the agent session's
    // session.json in the same scratch dir, under the same qreh-<id> project).
    const runner = read('server/rehearsal/runner.ts');
    for (const l of runner.split('\n').filter((x) => /compose\(.*'up'/.test(x))) assert.match(l, /compose\((file|f|'session\.json')[,)]/, l);
    assert.deepEqual(where(/updaterUp\(/), ['server/updater.ts']);
    assert.deepEqual(where(/UPDATER_UP/), ['server/compose-args.ts', 'server/updater.ts']);
  });
});

describe('round 3 P2: retire, draft scope, per-service lookup', () => {
  it('P2-1: live on D3 (neither the recipe old D1 nor new D2) with D4 pending: retired, the update runs without it', async (t) => {
    const s = await setup(t, { live: D3, pendingDigest: D4 });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.deepEqual(s.execs, []);
    assert.ok(s.notes().some((n) => /is retired: app runs .*3{64}/.test(n)), s.notes().join('\n---\n'));
  });

  it('P2-1: a recipe D2 -> D3 with live on D3 and D4 pending: already applied, the update runs', async (t) => {
    const s = await setup(t, { recipes: [proven({ provenAgainst: { service: 'app', oldDigest: D2, newDigest: D3, composeHash: HASH, provenAt: FRESH } })], live: D3, pendingDigest: D4 });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.ok(s.notes().some((n) => /already applied/.test(n)));
  });

  it('C01-ui final: a recipe "proven" D3 -> D3 (a run that compared the image with itself) holds; it is never "already applied"', async (t) => {
    const s = await setup(t, { recipes: [proven({ provenAgainst: { service: 'app', oldDigest: D3, newDigest: D3, composeHash: HASH, provenAt: FRESH } })], live: D3, pendingDigest: D4 });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0);
    assert.equal(s.ups(), 0, 'the update ran on a self-compare proof');
    assert.ok(!s.notes().some((n) => /already applied/.test(n)), s.notes().join('\n---\n'));
    assert.ok(s.notes().some((n) => /compared the image with itself/.test(n)), s.notes().join('\n---\n'));
  });

  it('P2-1 retire leaves the gate open: a pulled image on a retired recipe starts', async (t) => {
    const s = await setup(t, { live: D3 });
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    assert.equal((await s.ui('/stacks/s1/lifecycle/up')).status, 200);
  });

  it('P2-2: a draft naming app holds app only; db update runs', async (t) => {
    const s = await setup(t, { recipes: [draft()], pendingService: 'db' });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    const a = await setup(t, { recipes: [draft()] });
    assert.equal(await a.updater.runDueWindowedUpdates(undefined, a.window), 0);
    assert.equal(a.ups(), 0);
  });

  it('P2-2: a draft naming no service (only a file edit) holds every service, and says so', async (t) => {
    const s = await setup(t, { recipes: [draft({ steps: [{ type: 'edit-config-line', file: 'app.conf', old: 'mode = old', new: 'mode = new' }] })], pendingService: 'db' });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0);
    assert.equal(s.ups(), 0);
    assert.match(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.reason ?? '', /names no service, so it holds every service/);
  });

  it('P2-3: a newer recipe proven for db does not hide the older one for app', async (t) => {
    const forDb = proven({ steps: [{ type: 'set-image', service: 'db', digest: D2 }], provenAgainst: { service: 'db', oldDigest: D1, newDigest: D2, composeHash: HASH, provenAt: FRESH } });
    const s = await setup(t, { recipes: [proven(), forDb] });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']], 'the app recipe was not replayed');
    assert.equal(s.store.forService('s1', 'db')?.id, s.ids[1]);
    assert.equal(s.store.forService('s1', 'app')?.id, s.ids[0]);
  });

  it('a recipe that no longer parses holds every service, way out delete', async (t) => {
    const s = await setup(t, { pendingService: 'db' });
    s.db.sqlite.prepare('UPDATE recipes SET body_json = ? WHERE id = ?').run('{"v":9}', s.ids[0]!);
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0);
    assert.deepEqual(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.wayOut, ['delete']);
  });
});

describe('round 3 P3', () => {
  it('P3-2: a failing exec with -pHunter2 in its command: the reason, the work log, the failed update and the 500 body name the step, never the command', async (t) => {
    const s = await setup(t, { recipes: [proven({ steps: [{ type: 'set-image', service: 'app', digest: D2 }, { type: 'exec', service: 'app', cmd: ['mysql', '-pHunter2', '-e', 'select 1'] }] })], execFails: true });
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(r.status, 500);
    const all = [JSON.stringify(r.body), s.notes().join('\n'), JSON.stringify(s.db.getStack('s1')?.failedUpdates)].join('\n');
    assert.ok(!all.includes('Hunter2'), all);
    assert.match(String(r.body.message), /step 2 exec on app: exited 3/);
    assert.ok(s.notes().some((n) => n.includes('Recipe exec steps that ran and were NOT undone: step 2 exec on app')), s.notes().join('\n---\n'));
  });

  it('P3-3: a live image with no registry digest retires the recipe (with a note); it does not hold forever', async (t) => {
    const s = await setup(t, { live: null });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.ok(s.notes().some((n) => /an image with no registry digest/.test(n)), s.notes().join('\n---\n'));
  });

  it('P3-4: a click on a tag that is not the pending one says what to do', async (t) => {
    const s = await setup(t);
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.2' });
    assert.equal(r.status, 409);
    assert.match(String(r.body.error), /not the pending update the watcher reported.*until the watcher reports it\. Way out: delete the recipe\.$/);
  });

  it('held state: the hold and its way out are on the stack in the API; cleared when the update goes ahead', async (t) => {
    const s = await setup(t, { recipes: [draft()] });
    await s.updater.runDueWindowedUpdates(undefined, s.window);
    const listed = await s.ui('/stacks', 'GET');
    const hold = (listed.body.stacks as { name: string; pendingUpdate: { recipeHold?: { reason: string; wayOut: string[]; at: string } } }[]).find((x) => x.name === 's1')?.pendingUpdate.recipeHold;
    assert.ok(hold, JSON.stringify(listed.body));
    assert.match(hold.reason, /draft no rehearsal has proven yet/);
    assert.deepEqual(hold.wayOut, ['rehearse', 'delete']);
    const at = hold.at;
    await s.updater.runDueWindowedUpdates(undefined, s.window);
    assert.equal(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.at, at, 'the same hold keeps its time');
    s.store.prove(s.ids[0]!, { service: 'app', oldDigest: D1, newDigest: D2, composeHash: HASH, provenAt: FRESH });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.db.getStack('s1')?.pendingUpdate ?? null, null);
  });

  it('a stack hold (R05) beats a recipe: no recipe is planned, noted or held, nothing starts', async (t) => {
    const s = await setup(t, { recipes: [draft()] });
    s.db.setStackHold('s1', { reason: 'rollback failed', since: new Date().toISOString(), restartPolicies: {} });
    const stack = s.db.getStack('s1')!;
    const res = await s.updater.executeUpdate(stack, 'app', stack.pendingUpdate!.newTag, D2, { clicked: true });
    assert.equal(res.ok, false);
    assert.equal(res.held, undefined, 'the stack hold answers, not the recipe');
    assert.match(res.message, /rollback failed/);
    assert.equal(s.proofs(), 0);
    assert.equal(s.ups(), 0);
    assert.equal(s.db.getStack('s1')?.pendingUpdate?.recipeHold, undefined);
  });

  it('held state: a costly recipe shows way out click', async (t) => {
    const s = await setup(t, { recipes: [proven({ costs: ['resets the admin password'] })] });
    await s.updater.runDueWindowedUpdates(undefined, s.window);
    assert.deepEqual(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.wayOut, ['click', 'delete']);
  });

  it('held state: a failed update after a hold leaves no stale hold on the pending update', async (t) => {
    const s = await setup(t, { recipes: [proven({ costs: ['resets the admin password'] })], execFails: true });
    await s.updater.runDueWindowedUpdates(undefined, s.window);
    assert.ok(s.db.getStack('s1')?.pendingUpdate?.recipeHold);
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1', approvedRecipeId: s.ids[0] });
    assert.equal(r.status, 500);
    assert.equal(s.db.getStack('s1')?.pendingUpdate?.recipeHold, undefined);
  });
});

describe('round 4 P1-1: with no container, the gate compares with the image the service last ran', () => {
  it('pull, down, up (UI, operator API, agent): 409 and nothing starts; then the Update click replays the recipe', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    const down = await s.ui('/stacks/s1/lifecycle/down');
    assert.equal(down.status, 200, JSON.stringify(down.body));
    assert.equal(s.db.getStack('s1')?.containers.length, 0, 'the down left containers behind');
    for (const r of [await s.ui('/stacks/s1/lifecycle/up'), await s.op('/stacks/s1/up'), await s.agent('compose.up', { service: 'app' })]) {
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(String(r.body.error), REFUSED);
      assert.match(String(r.body.error), /not the image it last ran/);
    }
    assert.equal(s.ups(), 0, 'the service was started');
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD, 'the down forgot what app ran');
    const click = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(click.status, 200, JSON.stringify(click.body));
    assert.equal(s.ups(), 1);
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
  });

  it('pull, then the inspect of the running container fails: the stored image stands in, 409, nothing starts', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/pull')).status, 200);
    delete s.running['s1-app-1'];
    const r = await s.ui('/stacks/s1/lifecycle/up');
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), /not the image it last ran/);
    assert.equal(s.ups(), 0);
  });

  it('no record of what the service ran and a recipe for it: refused (fail closed); db, with no recipe, still starts', async (t) => {
    const s = await setup(t, { noImageIds: true });
    assert.equal((await s.ui('/stacks/s1/lifecycle/down')).status, 200);
    const r = await s.ui('/stacks/s1/lifecycle/up');
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), /none was ever seen running/);
    assert.match(String(r.body.error), /Quietus does not know which image app last ran; remove the recipe in Quietus, or start app once on the host \(docker compose up\) on the image its data matches/);
    assert.equal(s.ups(), 0);
    assert.equal((await s.agent('compose.up', { service: 'db' })).status, 200);
    assert.equal(s.ups(), 1);
  });

  it('liveProof with no container reads the digest of the image the service last ran (the recipe is not called retired)', async (t) => {
    const stacksDir = tmpDir(t, 'qround4-proof-');
    createStackOnDisk(stacksDir, 's1', 'services:\n  app:\n    image: example/app:1.0.0\n');
    const asked: string[][] = [];
    const run = async (a: string[]) => {
      asked.push(a);
      if (a[0] === 'compose') return JSON.stringify({ name: 's1', services: { app: { image: 'example/app:1.0.0' } } });
      if (a[0] === 'image' && a.at(-1) === IMG_OLD) return JSON.stringify([`example/app@${D1}`]);
      throw new Error(`unexpected docker ${a.join(' ')}`);
    };
    const stack = makeStack({ name: 's1' });
    const live = await liveProof(run, stacksDir, stack, 'app', undefined, { imageId: IMG_OLD, ref: 'example/app:1.0.0' });
    assert.equal(live.oldDigest, `example/app@${D1}`);
    // Round 5 P1-1: no from-image is an error, never a null digest (which recipePlan would read as retired).
    await assert.rejects(liveProof(run, stacksDir, stack, 'app'), /does not know which image app last ran/);
  });

  it('liveProof after a pull moved the tag on the containerd image store (no RepoDigests left) reads the descriptor', async (t) => {
    const stacksDir = tmpDir(t, 'qmoved-proof-');
    createStackOnDisk(stacksDir, 's1', 'services:\n  app:\n    image: example/app:1.0.0\n');
    const proof = (descriptor?: { digest: string }) =>
      liveProof(
        async (a) => {
          if (a[0] === 'compose') return JSON.stringify({ name: 's1', services: { app: { image: 'example/app:1.0.0' } } });
          if (a[0] === 'image' && a.at(-1) === IMG_OLD) return a.includes('--format') ? '[]' : JSON.stringify([{ RepoDigests: [], Descriptor: descriptor }]);
          throw new Error(`unexpected docker ${a.join(' ')}`);
        },
        stacksDir,
        makeStack({ name: 's1' }),
        'app',
        undefined,
        { imageId: IMG_OLD, ref: 'example/app:1.0.0' },
      );
    assert.equal((await proof({ digest: D1 })).oldDigest, `example/app@${D1}`);
    assert.equal((await proof()).oldDigest, null, 'the older image store has no descriptor: still no digest');
  });
});

describe('round 4 P2/P3', () => {
  it('P2-3: an up that changes no image plans no recipe (no liveProof call)', async (t) => {
    const s = await setup(t);
    assert.equal((await s.ui('/stacks/s1/lifecycle/up')).status, 200);
    assert.equal(s.ups(), 1);
    assert.equal(s.proofs(), 0);
  });

  it('P2-2: a failed update of the database service (recreated on the old image before the dump): every up carries the updater flag', async (t) => {
    const forDb = proven({
      steps: [{ type: 'set-image', service: 'db', digest: D2 }, { type: 'exec', service: 'db', cmd: ['migrate'] }],
      provenAgainst: { service: 'db', oldDigest: D1, newDigest: D2, composeHash: HASH, provenAt: FRESH },
    });
    const s = await setup(t, { recipes: [forDb], pendingService: 'db', execFails: true });
    s.db.updateStack('s1', { tags: ['window:02-05'] }); // not blue/green: a backup is taken
    const restores: string[] = [];
    Object.assign(s.backups, {
      createBackup: async (stack: StackRecord): Promise<BackupRecord> => {
        const b: BackupRecord = { id: 'pgdump01', stackName: stack.name, driver: 'postgres', backend: 'zstd', fromTag: '1.0.0', location: '', sizeBytes: 1, createdAt: '', verified: true, target: { service: 'db', container: 's1-db-1' } };
        s.db.addBackup(b);
        return b;
      },
      restoreBackup: async (_stack: StackRecord, id: string) => {
        restores.push(id);
      },
    });
    s.local['example/db:1.0.1'] = IMG_PULLED;
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'db', newTag: '1.0.1' });
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.deepEqual(s.execs, [['s1-db-1', 'migrate']], 'the recipe did not replay');
    assert.equal(s.ups(), 2, 'forward up, then db recreated on the old image before the dump (the last rollback up is then skipped)');
    assert.deepEqual(restores, ['pgdump01']);
    assert.ok(
      s.upTargets.every((x) => (x as ComposeTarget)[UPDATER_UP] === true),
      'an updater up without the updater flag',
    );
  });

  it('P3-1: the REAL DockerClient asks the updater gate before up and clean-orphans; nothing below it runs on a refusal', async (t) => {
    const s = await setup(t);
    const ran: string[] = [];
    class Recording extends DockerClient {
      protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
        ran.push(args.join(' '));
        return { stdout: 'up', stderr: '' };
      }
    }
    const client = new Recording(path.join(s.stacksDir, 'no-docker.sock'), () => s.db.listStacks());
    client.setStackLocks(UNLOCKED_FOR_TESTS);
    // Docker reads the gate makes, and the checks below it: answered here, no socket.
    Object.assign(client, {
      composeServiceImages: async () => ({ app: 'example/app:1.0.0', db: 'example/db:1.0.0' }),
      imageId: async (ref: string) => (ref === 'example/app:1.0.0' ? IMG_PULLED : IMG_DB),
      inspectContainer: async (name: string) => ({ Id: name, Name: `/${name}`, Image: name === 's1-app-1' ? IMG_OLD : IMG_DB }),
      startChecks: async () => {
        ran.push('startChecks');
        return [];
      },
      assertStacksMount: async () => undefined,
    });
    const updater = new StackUpdater(s.db, client, s.backups, s.stacksDir);
    updater.useRecipes({ store: s.store, liveProof: async () => ({ oldDigest: `example/app@${D1}`, composeHash: HASH, secrets: [] }), policy: () => 'wait' });
    const target = stackComposeTarget(s.stacksDir, s.db.getStack('s1')!, s.composePath);
    await assert.rejects(client.composeUp(target), RecipeUpRefusedError);
    await assert.rejects(client.composeUp(target, 'app'), RecipeUpRefusedError);
    await assert.rejects(client.composeCleanOrphans(target), RecipeUpRefusedError);
    assert.deepEqual(ran, [], 'something ran below a refused gate');
    await client.composeUp(target, 'db');
    await client.composeUp(updaterUp(target), 'app');
    assert.equal(ran.filter((x) => x === 'startChecks').length, 2);
    assert.equal(ran.filter((x) => / up -d /.test(x)).length, 2, ran.join('\n'));
  });

  it('P3-2: a stack pruned, then created again under its name, inherits no recipe and no last-ran image', async (t) => {
    const s = await setup(t);
    assert.ok(s.store.has('s1'));
    s.db.updateStack('s1', { tier: 'unassigned' });
    fs.rmSync(path.join(s.stacksDir, 's1'), { recursive: true });
    s.db.upsertDiscoveredContainers([], [{ name: 'other', composeFile: 'compose.yaml' }]);
    assert.ok(!s.db.getStack('s1'), 'the ghost stack was not pruned');
    assert.equal(s.store.has('s1'), false);
    assert.equal(s.db.serviceImage('s1', 'app'), null);
  });

  it('P3-2: creating a stack over a name whose folder is gone forgets the old recipe and last-ran images', async (t) => {
    const s = await setup(t);
    fs.rmSync(path.join(s.stacksDir, 's1'), { recursive: true });
    const r = await s.ui('/stacks', 'POST', { name: 's1', composeYaml: 'services:\n  app:\n    image: example/app:2.0.0\n', deploy: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(s.store.has('s1'), false);
    assert.equal(s.db.serviceImage('s1', 'app'), null);
  });

  it('P3-3: a liveProof error that quotes a secret is masked before it lands in the hold reason', async (t) => {
    const s = await setup(t, { proofFails: 'compose config: DB_PASSWORD=Hunter2xyz is not valid' });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0);
    const reason = s.db.getStack('s1')?.pendingUpdate?.recipeHold?.reason ?? '';
    assert.match(reason, /could not be read/);
    assert.ok(!reason.includes('Hunter2xyz'), reason);
  });
});

const UNKNOWN = /Quietus does not know which image app last ran; remove the recipe in Quietus, or start app once on the host \(docker compose up\) on the image its data matches/;

describe('round 5 P1-1: an unknown from-image refuses the update on every path (never read as retired)', () => {
  // Down when Quietus first synced: no container, no record. The from-image stays unknown, never guessed from the tag.
  const unknown = async (t: TestContext) => {
    const s = await setup(t, { noImageIds: true });
    assert.equal((await s.ui('/stacks/s1/lifecycle/down')).status, 200);
    assert.equal(s.db.serviceImage('s1', 'app'), null);
    return s;
  };

  it('UI Update click: 409 with the plain reason, nothing pulled or started, no recipe step', async (t) => {
    const s = await unknown(t);
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), UNKNOWN);
    assert.equal(s.ups(), 0);
    assert.deepEqual(s.execs, []);
    assert.equal(s.proofs(), 0, 'liveProof was asked without a from-image');
    assert.deepEqual(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.wayOut, [], 'the reason names its own way out (host steps or remove the recipe)');
  });

  it('operator API: an edited tag, then up: 409 with the same reason', async (t) => {
    const s = await unknown(t);
    s.local['example/app:1.0.1'] = IMG_NEW;
    fs.writeFileSync(s.composePath, fs.readFileSync(s.composePath, 'utf8').replace('example/app:1.0.0', 'example/app:1.0.1'));
    const r = await s.op('/stacks/s1/up');
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(String(r.body.error), UNKNOWN);
    assert.equal(s.ups(), 0);
  });

  it('agent: compose.edit of the tag and compose.up: 409 with the same reason', async (t) => {
    const s = await unknown(t);
    const edit = await s.agent('compose.edit', { service: 'app', newTag: '1.0.1' });
    assert.equal(edit.status, 409, JSON.stringify(edit.body));
    assert.match(String(edit.body.error), UNKNOWN);
    assert.match(fs.readFileSync(s.composePath, 'utf8'), /example\/app:1\.0\.0/, 'the agent edit was kept');
    const up = await s.agent('compose.up', { service: 'app' });
    assert.equal(up.status, 409, JSON.stringify(up.body));
    assert.match(String(up.body.error), UNKNOWN);
    assert.equal(s.ups(), 0);
  });

  it('scheduled updater: nothing runs, the pending update carries the reason', async (t) => {
    const s = await unknown(t);
    s.db.clearOperatorStopped('s1'); // R11: the UI down above marks the stack stopped by you, which the scheduler skips; this case is the unknown image
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0);
    assert.equal(s.ups(), 0);
    assert.match(s.db.getStack('s1')?.pendingUpdate?.recipeHold?.reason ?? '', UNKNOWN);
  });
});

describe('round 5 P2: service_images is the image the data matches', () => {
  it('P2-1: a sync saw the new image during the health wait and the rollback up failed: the next click replays the recipe', async (t) => {
    const s = await setup(t, { newOnUpRollbackFails: true, execFailsOnce: true });
    s.db.updateStack('s1', { tags: ['window:02-05'] }); // not blue/green: a backup is taken and restored
    const restores: string[] = [];
    Object.assign(s.backups, {
      createBackup: async (stack: StackRecord): Promise<BackupRecord> => {
        const b: BackupRecord = { id: `vol0${restores.length + 1}`, stackName: stack.name, driver: 'volume-tar', backend: 'zstd', fromTag: '1.0.0', location: '', sizeBytes: 1, createdAt: '', verified: true };
        s.db.addBackup(b);
        return b;
      },
      restoreBackup: async (_stack: StackRecord, id: string) => {
        restores.push(id);
      },
      pruneRetention: async () => 0,
    });
    s.local['example/app:1.0.1'] = IMG_NEW;
    const first = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(first.status, 500, JSON.stringify(first.body));
    assert.match(String(first.body.message), /rollback up failed/);
    assert.deepEqual(restores, ['vol01']);
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD, 'the record still says the new image on restored old data');
    const second = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.ok(!s.notes().some((n) => /already applied/.test(n)), s.notes().join('\n---\n'));
    assert.equal(s.execs.length, 2, 'the second click did not replay the recipe');
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_NEW, 'a successful update records its image');
  });

  it('R03b before-shape: after a failed rollback up, the next failed click rolls back cleanly (the exited leftover is not the before image)', async (t) => {
    const s = await setup(t, { newOnUpRollbackFails: true, execFails: true, shapes: true });
    s.db.updateStack('s1', { tags: ['window:02-05'] });
    let n = 0;
    Object.assign(s.backups, {
      createBackup: async (stack: StackRecord): Promise<BackupRecord> => {
        n += 1;
        const b: BackupRecord = { id: `vol1${n}`, stackName: stack.name, driver: 'volume-tar', backend: 'zstd', fromTag: '1.0.0', location: '', sizeBytes: 1, createdAt: '', verified: true };
        s.db.addBackup(b);
        return b;
      },
      restoreBackup: async () => undefined,
      pruneRetention: async () => 0,
    });
    s.local['example/app:1.0.1'] = IMG_NEW;
    const first = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.match(String(first.body.message), /rollback up failed/);
    const second = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(second.status, 500, JSON.stringify(second.body));
    assert.equal(s.execs.length, 2, 'the second click did not replay the recipe');
    assert.equal(second.body.rolledBack, true, JSON.stringify(second.body));
    assert.doesNotMatch(String(second.body.message), /rollback incomplete/);
    assert.equal(s.running['s1-app-1'], IMG_OLD);
  });

  it('P2-1: a sync listing taken before the updater wrote the record never overwrites it', async (t) => {
    const s = await setup(t);
    const before = new Date(Date.now() - 60_000).toISOString();
    s.db.setServiceImage('s1', 'app', IMG_OLD, 'example/app:1.0.0');
    const app = s.db.getStack('s1')!.containers.find((c) => c.serviceName === 'app')!;
    s.db.upsertDiscoveredContainers([{ ...app, imageId: IMG_NEW }], [{ name: 's1', composeFile: s.composePath }], before);
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD);
  });

  it('P2-2: the sync records only running containers, and keeps the record when running ones disagree', async (t) => {
    const s = await setup(t);
    const app = s.db.getStack('s1')!.containers.find((c) => c.serviceName === 'app')!;
    const disk = [{ name: 's1', composeFile: s.composePath }];
    s.db.upsertDiscoveredContainers([{ ...app, imageId: IMG_OLD }, { ...app, id: 'c9', name: 's1-app-old', imageId: IMG_NEW, state: 'exited' }], disk);
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD, 'an exited container was recorded');
    // C01-ui P3-6: a third id in the record, so "kept" cannot pass by either running container winning.
    s.db.setServiceImage('s1', 'app', IMG_PULLED, 'example/app:1.0.0');
    s.db.upsertDiscoveredContainers([{ ...app, imageId: IMG_OLD }, { ...app, id: 'c9', name: 's1-app-2', imageId: IMG_NEW }], disk, new Date(Date.now() + 60_000).toISOString());
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_PULLED, 'two disagreeing running containers changed the record');
  });

  it('C01-ui P3-5: fromImage never writes over a record written while it inspected (upGate runs outside the stack lock)', async (t) => {
    const s = await setup(t);
    Object.assign(s.docker, {
      inspectContainer: async (name: string) => {
        // An update on the stack records its new image while this inspect still sees the old container.
        s.db.setServiceImage('s1', 'app', IMG_NEW, 'example/app:1.0.1');
        return { Id: name, Name: `/${name}`, Image: IMG_OLD, Config: { Image: 'example/app:1.0.0' }, State: { Status: 'running' } };
      },
    });
    const from = await s.updater.fromImage(s.db.getStack('s1')!, 'app');
    assert.deepEqual(from, { imageId: IMG_OLD, ref: 'example/app:1.0.0', live: true });
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_NEW, 'the stale inspect overwrote the newer record');
    // C01-ui P3-1: a forget (a rollback from an image Quietus never knew) while the inspect runs: the stale inspect
    // does not land after it (the forget is a tombstone, not a delete).
    const plain = async (name: string) => ({ Id: name, Name: `/${name}`, Image: IMG_OLD, Config: { Image: 'example/app:1.0.0' }, State: { Status: 'running' } });
    Object.assign(s.docker, {
      inspectContainer: async (name: string) => {
        s.db.forgetServiceImage('s1', 'app');
        return plain(name);
      },
    });
    await s.updater.fromImage(s.db.getStack('s1')!, 'app');
    assert.equal(s.db.serviceImage('s1', 'app'), null, 'a stale inspect landed after the forget');
    // An inspect that starts after the forget is recorded.
    await new Promise((r) => setTimeout(r, 5));
    Object.assign(s.docker, { inspectContainer: plain });
    await s.updater.fromImage(s.db.getStack('s1')!, 'app');
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD);
  });

  const shape = (image: string, stopped = false, mounts: string[] = []) => ({ image, mounts, ports: [], envNames: [], imageEnvNames: [], networks: [], security: [], limits: {}, ...(stopped ? { stopped: true as const } : {}) });

  it('C01-ui P3-3: a stopped replica beside a running one takes the running image in the before-shape (rollback is clean)', async (t) => {
    const s = await setup(t, { execFails: true });
    s.local['example/app:1.0.1'] = IMG_NEW;
    // Before: replica 1 runs 1.0.0, replica 2 is an exited 1.0.1 leftover. Every shape after the forward up: both on 1.0.0.
    Object.assign(s.docker, {
      serviceShape: async () =>
        s.ups() === 0
          ? new Map([['1', shape('example/app:1.0.0')], ['2', shape('example/app:1.0.1', true)]])
          : new Map([['1', shape('example/app:1.0.0')], ['2', shape('example/app:1.0.0')]]),
    });
    const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.equal(r.body.rolledBack, true, JSON.stringify(r.body));
    assert.doesNotMatch(String(r.body.message), /rollback incomplete/);
  });

  it('C01-ui P3-4: unknown before-image and nothing running: the rollback compares with the exited container (not skipped)', async (t) => {
    for (const after of ['example/app:0.9.0', 'example/app:1.0.1']) {
      const s = await setup(t, { recipes: [proven({ stack: 'other' })] });
      s.local['example/app:1.0.1'] = IMG_NEW;
      s.db.forgetServiceImage('s1', 'app');
      // Before: only an exited 0.9.0 container. The forward up changes a mount (drift, so it rolls back); the rollback
      // up leaves app on `after`.
      Object.assign(s.docker, {
        serviceShape: async () =>
          new Map([['1', s.ups() === 0 ? shape('example/app:0.9.0', true) : s.ups() === 1 ? shape('example/app:1.0.1', false, ['bind:/x -> /y']) : shape(after)]]),
      });
      const r = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
      assert.equal(r.status, 500, JSON.stringify(r.body));
      if (after === 'example/app:0.9.0') {
        assert.equal(r.body.rolledBack, true, JSON.stringify(r.body));
        assert.doesNotMatch(String(r.body.message), /rollback incomplete/);
      } else {
        assert.match(String(r.body.message), /rollback incomplete: image: example\/app:0\.9\.0 -> example\/app:1\.0\.1/);
      }
    }
  });

  it('P2-2: two running containers of app on different images: up and the Update click are refused', async (t) => {
    const s = await setup(t);
    const app = s.db.getStack('s1')!.containers.find((c) => c.serviceName === 'app')!;
    s.db.upsertDiscoveredContainers([...s.db.getStack('s1')!.containers, { ...app, id: 'c9', name: 's1-app-2', imageId: IMG_NEW }], [{ name: 's1', composeFile: s.composePath }]);
    s.running['s1-app-2'] = IMG_NEW;
    for (const r of [await s.op('/stacks/s1/up'), await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' })]) {
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(String(r.body.error), /app runs on more than one image .*stop the extra containers/);
    }
    assert.equal(s.ups(), 0);
  });
});

describe('round 5 P3', () => {
  it('P3-1: the exec step runs in the running container, and a failed container listing fails the update with its reason', async (t) => {
    const s = await setup(t);
    s.local['example/app:1.0.1'] = IMG_NEW;
    const app = s.db.getStack('s1')!.containers.find((c) => c.serviceName === 'app')!;
    const listed = [{ ...app, id: 'c0', name: 's1-app-exited', state: 'exited' }, ...s.db.getStack('s1')!.containers];
    Object.assign(s.docker, { listContainers: async () => listed });
    assert.equal((await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' })).status, 200);
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
    const t2 = await setup(t);
    t2.local['example/app:1.0.1'] = IMG_NEW;
    Object.assign(t2.docker, {
      // Fails from the up on (the health wait is stubbed healthy), so the exec step is the one that meets it.
      listContainers: async () => {
        if (t2.ups() > 0) throw new Error('socket closed');
        return t2.db.getStack('s1')!.containers;
      },
    });
    Object.assign(t2.updater, { waitForHealthy: async () => true });
    const r = await t2.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.match(String(r.body.message), /listing the containers for the exec on app failed: socket closed/);
    assert.deepEqual(t2.execs, []);
  });

  it('P3-4: an empty stacks folder listing (a late mount) prunes nothing: recipes and records stay', async (t) => {
    const s = await setup(t);
    s.db.updateStack('s1', { tier: 'unassigned' });
    s.db.upsertDiscoveredContainers([], []);
    assert.ok(s.db.getStack('s1'), 'the stack was pruned on an empty folder listing');
    assert.ok(s.store.has('s1'));
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_OLD);
  });
});

describe('C04 step 1: a live update replays only a rehearsal younger than rehearsalMaxAgeH', () => {
  const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const aged = (h: number | null) => proven({ provenAgainst: { service: 'app', oldDigest: D1, newDigest: D2, composeHash: HASH, ...(h === null ? {} : { provenAt: ago(h) }) } });

  it('a rehearsal 25 h old holds the update (rehearse again); nothing is touched', async (t) => {
    const s = await setup(t, { recipes: [aged(25)] });
    const r = await s.updater.executeUpdate(s.db.getStack('s1')!, 'app', '1.0.1', D2);
    assert.match(r.held ?? '', /rehearse again \(the rehearsal is 25 h old, the limit is 24 h\)/);
    assert.equal(s.ups(), 0);
    assert.deepEqual(s.execs, []);
  });

  it('a proof with no time recorded (written before C04) holds the update too', async (t) => {
    const s = await setup(t, { recipes: [aged(null)] });
    const r = await s.updater.executeUpdate(s.db.getStack('s1')!, 'app', '1.0.1', D2);
    assert.match(r.held ?? '', /rehearse again \(the rehearsal has no time recorded\)/);
    assert.equal(s.ups(), 0);
  });

  it('the setting decides: rehearsalMaxAgeH 48 lets the 25 h old rehearsal replay', async (t) => {
    const s = await setup(t, { recipes: [aged(25)] });
    s.db.updateSettings({ rehearsalMaxAgeH: 48 });
    const r = await s.updater.executeUpdate(s.db.getStack('s1')!, 'app', '1.0.1', D2);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
  });

  it('PATCH /settings: rehearsalMaxAgeH must be hours above 0; ladderStopPatterns a list', async (t) => {
    const s = await setup(t);
    for (const bad of [0, -1, 'x', null]) assert.equal((await s.ui('/settings', 'PATCH', { rehearsalMaxAgeH: bad })).status, 400, String(bad));
    assert.equal((await s.ui('/settings', 'PATCH', { ladderStopPatterns: 'migrat' })).status, 400);
    const ok = await s.ui('/settings', 'PATCH', { rehearsalMaxAgeH: 12, ladderStopPatterns: [' migrat ', 'migrat', ''] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([s.db.getSettings().rehearsalMaxAgeH, s.db.getSettings().ladderStopPatterns], [12, ['migrat']]);
  });

  it('review P2/P3: PATCH /settings checks agentMaxAttempts (whole, 1 to 10), agentMaxMinutes (1 to 240) and agentOnFailedUpdate (off by default)', async (t) => {
    const s = await setup(t);
    assert.equal(s.db.getSettings().agentOnFailedUpdate, false);
    for (const bad of [0, 11, 1.5, -1, '3', null]) assert.equal((await s.ui('/settings', 'PATCH', { agentMaxAttempts: bad })).status, 400, `attempts ${String(bad)}`);
    for (const bad of [0, 241, -5, '20', null, Number.NaN]) assert.equal((await s.ui('/settings', 'PATCH', { agentMaxMinutes: bad })).status, 400, `minutes ${String(bad)}`);
    assert.equal((await s.ui('/settings', 'PATCH', { agentOnFailedUpdate: 'yes' })).status, 400);
    const ok = await s.ui('/settings', 'PATCH', { agentMaxAttempts: 10, agentMaxMinutes: 45, agentOnFailedUpdate: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const now = s.db.getSettings();
    assert.deepEqual([now.agentMaxAttempts, now.agentMaxMinutes, now.agentOnFailedUpdate], [10, 45, true]);
  });
});

/** C04: an unattended update (the scheduler, a webhook): not a click. */
const run = (s: Awaited<ReturnType<typeof setup>>) => s.updater.executeUpdate(s.db.getStack('s1')!, 'app', '1.0.1', D2);

describe('C04 step 5: an unattended recipe update climbs the ladder', () => {
  // Review P1-1: a give-up is exactly one notification. No health-fix item follows it on any unattended path (the
  // agent queue would escalate again, or run an agent on a stack that is healthy on the old version).
  const START: [string, Opts, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][] = [
    ['scheduler', {}, async (s) => assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1)],
    ['webhook', { tags: ['blue-green'], noPending: true }, (s) => s.webhook()],
    ['WUD sync', { tags: ['blue-green'], noPending: true }, (s) => s.wud()],
  ];
  for (const [via, o, start] of START) {
    it(`${via}: fail -> restore -> one retry -> fail -> no agent -> one alert, no health-fix item; the old version stays and 1.0.1 is not tried again`, async (t) => {
      const s = await setup(t, { execFails: true, upRunsCompose: true, ...o });
      await start(s);
      assert.equal(s.ups(), 4, 'forward and rollback up, twice');
      assert.equal(s.execs.length, 2, 'the recipe ran twice');
      assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
      assert.ok(s.alerts[0]!.includes(GET_ME), s.alerts[0]);
      assert.equal(s.notes().filter((n) => n.startsWith('Alert: ')).length, 1, s.notes().join('\n---\n'));
      assert.deepEqual(s.healthFixes(), [], 'a health-fix item was queued after the give-up');
      assert.ok(s.notes().some((n) => /trying once more/.test(n)), s.notes().join('\n---\n'));
      assert.deepEqual(s.db.getStack('s1')!.failedUpdates?.map((f) => f.tag), ['1.0.1'], 'R02: the version is recorded as failed');
      // Review P2-5: "on the old version" is the compose file, the recipe's config edit undone, and the running image.
      assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('image: example/app:1.0.0'), fs.readFileSync(s.composePath, 'utf8'));
      assert.equal(fs.readFileSync(path.join(s.stacksDir, 's1', 'app.conf'), 'utf8'), 'mode = old\n');
      assert.equal(s.running['s1-app-1'], IMG_OLD);
      assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 0, 'the scheduler does not try it again');
      assert.equal(s.ups(), 4);
    });
  }

  it('the retry passes: updated, no alert', async (t) => {
    const s = await setup(t, { execFailsOnce: true });
    const r = await run(s);
    assert.equal(r.ok, true, r.message);
    assert.equal(s.ups(), 3, 'forward, rollback, forward');
    assert.deepEqual(s.alerts, []);
    assert.deepEqual(s.db.getStack('s1')!.failedUpdates ?? [], []);
  });

  it('a stop pattern in the container log skips the retry: one try, one alert', async (t) => {
    const s = await setup(t, { execFails: true, logs: 'FATAL: database schema version 12 is no longer supported' });
    await run(s);
    assert.equal(s.ups(), 2, 'one forward and one rollback up');
    assert.equal(s.alerts.length, 1);
    assert.ok(s.notes().some((n) => /no second try/.test(n)), s.notes().join('\n---\n'));
  });

  it('review P3-9: a pattern found only in the message (stack, service, step names) is not a stop: the retry runs', async (t) => {
    const s = await setup(t, { execFails: true, logs: 'app started' });
    s.db.updateSettings({ ladderStopPatterns: ['recipe failed', 's1'] });
    await run(s);
    assert.equal(s.ups(), 4, 'the message matched as if it were the log');
    assert.equal(s.alerts.length, 1);
  });

  it('review P3-8: an agent recipe goes through the cost gate too: a costly one is not applied under "wait"', async (t) => {
    const s = await setup(t, { execFails: true });
    Object.assign(s.updater, { askAgent: async () => proven({ costs: ['drops the cache'], steps: [{ type: 'exec', service: 'app', cmd: ['agent-fix'] }] }) });
    const r = await run(s);
    assert.equal(r.ok, false);
    assert.equal(s.ups(), 4, 'the agent recipe was applied');
    assert.deepEqual(s.execs.map((e) => e[1]), ['migrate', 'migrate']);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.match(s.alerts[0]!, /failed 2 times and is back on the old version: .*The agent's recipe was not tried on live and waits for your approval \(waits for an owner click \(costs: drops the cache\)\)/);
  });

  it('review P2-6: the alert is masked (a pull error quoting a stack secret)', async (t) => {
    const s = await setup(t, { pullFails: 'pull refused: token hunter2-pw-77 is not valid', secrets: ['hunter2-pw-77'] });
    await run(s);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.ok(!s.alerts[0]!.includes('hunter2-pw-77'), s.alerts[0]);
    assert.ok(!s.notes().some((n) => n.startsWith('Alert: ') && n.includes('hunter2-pw-77')), s.notes().join('\n---\n'));
  });

  it('an owner click is one try: no retry, no ladder alert', async (t) => {
    const s = await setup(t, { execFails: true });
    const click = await s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    assert.equal(click.status, 500);
    assert.equal(s.ups(), 2);
    assert.deepEqual(s.alerts, []);
  });
});

describe('C04 step 4: after a restore the data check must be equal to before the backup', () => {
  /** A stack that takes a backup (not blue/green), with the backup and its restore faked. */
  const ROWS = 'qtest.public.t1 rows';
  async function backed(t: TestContext, counts: number[] | null, o: Opts & { key?: string; backupThrowsOn?: number; restoreFails?: true } = {}) {
    let calls = 0;
    const s = await setup(t, {
      execFails: true,
      tags: ['window:02-05'],
      ...(counts ? { dataCheck: async () => ({ data: { [o.key ?? ROWS]: counts[Math.min(calls++, counts.length - 1)]! } }) } : {}),
      ...o,
    });
    let backupsTaken = 0;
    t.mock.method(s.backups, 'createBackup', async () => {
      if (++backupsTaken === o.backupThrowsOn) throw new Error('disk full while writing the backup');
      return { id: 'b1b1b1b1-0000' } as BackupRecord;
    });
    const restored: string[] = [];
    t.mock.method(s.backups, 'restoreBackup', async (_s: StackRecord, id: string) => {
      if (o.restoreFails) throw new Error('tar: unexpected end of archive');
      restored.push(id);
    });
    return { ...s, restored, checks: () => calls };
  }

  it('equal counts: the work log says so and the ladder goes on to its retry', async (t) => {
    const s = await backed(t, [5]);
    await run(s);
    assert.deepEqual(s.restored, ['b1b1b1b1-0000', 'b1b1b1b1-0000']);
    assert.equal(s.checks(), 4, 'before the backup and after the restore, each try');
    assert.equal(s.notes().filter((n) => /Data check after the restore of app: equal to before/.test(n)).length, 2, s.notes().join('\n---\n'));
    assert.equal(s.alerts.length, 1);
    assert.doesNotMatch(s.alerts[0]!, /not proven/);
  });

  it('counts that differ after the restore: its own alert, no retry', async (t) => {
    const s = await backed(t, [5, 4]);
    await run(s);
    assert.equal(s.ups(), 2, 'no retry');
    assert.equal(s.alerts.length, 1);
    assert.match(s.alerts[0]!, /did not bring the data back equal \(qtest\.public\.t1 rows 5 -> 4\)/);
  });

  it('review P2-3: file counts that differ (an app that writes on boot) are "not proven", never "not equal": the retry runs', async (t) => {
    const s = await backed(t, [5, 6], { key: 'app /data files' });
    await run(s);
    assert.equal(s.ups(), 4, 'the file difference stopped the ladder');
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.doesNotMatch(s.alerts[0]!, /not equal/);
    assert.match(s.alerts[0]!, /Data: not proven after the restore \(.*app \/data files 5 -> 6/);
  });

  it('review P2-2: a failure before the container was touched (a pull error) restores nothing and compares nothing', async (t) => {
    const s = await backed(t, [5, 4], { pullFails: 'manifest unknown' });
    await run(s);
    assert.deepEqual(s.restored, []);
    assert.ok(!s.notes().some((n) => /Data check after the restore/.test(n)), s.notes().join('\n---\n'));
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.doesNotMatch(s.alerts[0]!, /not equal/);
    assert.ok(s.alerts[0]!.includes(GET_ME), s.alerts[0]);
    assert.ok(s.notes().some((n) => /trying once more/.test(n)), 'a pull error gets its retry');
  });

  it('0.2.2: a download that failed for a passing reason: no alert, no second try now, a time to try again', async (t) => {
    const s = await backed(t, [5, 4], { pullFails: 'registry: connection reset' });
    await run(s);
    assert.deepEqual(s.restored, []);
    assert.deepEqual(s.alerts, []);
    assert.ok(!s.notes().some((n) => /trying once more/.test(n)), s.notes().join('\n---\n'));
    assert.equal(s.notes().filter((n) => /Could not download .* tries again in about 1 hour/.test(n)).length, 1, s.notes().join('\n---\n'));
  });

  it('review P2-4: a try that throws (the backup of the retry) still ends in exactly one alert', async (t) => {
    const s = await backed(t, [5], { backupThrowsOn: 2 });
    const r = await run(s);
    assert.equal(r.ok, false);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.match(s.alerts[0]!, /disk full while writing the backup/);
    // Round 2 P2-B: nobody checked the stack after the throw: it is held, so the monitor queues no health-fix after it.
    assert.match(s.db.getStack('s1')!.hold?.reason ?? 'no hold', /disk full while writing the backup/);
    await s.monitor.syncAndCheck();
    assert.deepEqual(s.healthFixes(), []);
  });

  it('review P3-7: a failed restore whose hold could not be written alerts once (applyUpdate escalated), not twice', async (t) => {
    const s = await backed(t, [5], { restoreFails: true });
    t.mock.method(s.db, 'setStackHold', () => {
      throw new Error('database is locked');
    });
    s.docker.composeStop = async () => 'stopped';
    s.docker.composeProjectMembers = async () => [];
    await run(s);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.deepEqual(s.healthFixes(), []);
  });

  it('no data check: "data: not proven" in the one alert, never "equal"', async (t) => {
    const s = await backed(t, null);
    await run(s);
    assert.equal(s.alerts.length, 1);
    assert.match(s.alerts[0]!, /Data: not proven after the restore \(no data check is set up\)/);
  });

  it('a restore that does not come back healthy: its own alert, no retry', async (t) => {
    const s = await backed(t, [5]);
    t.mock.method(s.updater, 'waitForHealthy', async () => false);
    await run(s);
    assert.equal(s.ups(), 2);
    assert.equal(s.alerts.length, 1);
    assert.match(s.alerts[0]!, /restore did not come back healthy/);
    // Round 2 P2-B: the old version is not healthy: the stack is held (as applyUpdate does on a failed restore), so after
    // the grace window no health-fix item (a second message, an agent on unproven data) follows the one alert.
    assert.match(s.db.getStack('s1')!.hold?.reason ?? 'no hold', /restore did not come back healthy/);
    for (const action of ['health_status: unhealthy', 'health_status: unhealthy', 'health_status: unhealthy', 'oom']) {
      await s.monitor['handleDockerEvent']({ type: 'container', action, containerId: 'c1', containerName: 's1-app-1', stackName: 's1', time: 0 });
    }
    assert.deepEqual(s.healthFixes(), []);
    assert.equal(s.alerts.length, 1);
  });

  it('a restore that is healthy sets no hold', async (t) => {
    const s = await backed(t, [5]);
    await run(s);
    assert.equal(s.alerts.length, 1);
    assert.equal(s.db.getStack('s1')!.hold ?? null, null);
  });
});

describe('round 2 P2-A: the monitor queues no health-fix for a stack whose lock is held (a ladder try runs)', () => {
  const unhealthy = { type: 'container', action: 'health_status: unhealthy', containerId: 'c1', containerName: 's1-app-1', stackName: 's1', time: 0 };
  it('docker events during the lock queue nothing; the same events after it do', async (t) => {
    const s = await setup(t);
    s.db.updateStack('s1', { failureThreshold: 1 });
    await s.locks.withStackLock('s1', 'update', async () => {
      for (let i = 0; i < 3; i++) await s.monitor['handleDockerEvent'](unhealthy);
    });
    assert.deepEqual(s.healthFixes(), [], 'a health-fix was queued while the update held the stack');
    await s.monitor['handleDockerEvent'](unhealthy);
    assert.equal(s.healthFixes().length, 1, 'the control: outside the lock the event queues one item');
  });
});

describe('C01-ui P2: every compose up of a stack runs under its stack lock', () => {
  it('an up during the rollback window of an update (restore running, record still new) is refused 409, nothing starts', async (t) => {
    const s = await setup(t, { execFails: true });
    s.local['example/app:1.0.1'] = IMG_NEW;
    // A stateful stack (no blue-green): the update takes a backup and its rollback restores it with app left stopped.
    s.db.updateStack('s1', { tags: ['window:02-05'] });
    t.mock.method(s.backups, 'createBackup', async () => ({ id: 'b1' }) as BackupRecord);
    let enter!: () => void;
    let leave!: () => void;
    const inWindow = new Promise<void>((r) => (enter = r));
    const release = new Promise<void>((r) => (leave = r));
    t.mock.method(s.backups, 'restoreBackup', async () => {
      enter();
      await release;
    });
    const update = s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1' });
    await inWindow;
    const ups = s.ups();
    assert.equal(s.db.serviceImage('s1', 'app')?.imageId, IMG_NEW, 'the window: the record still says new');
    const op = await s.op('/stacks/s1/up');
    assert.equal(op.status, 409, JSON.stringify(op.body));
    assert.match(String(op.body.error), /"update" is in progress on it/);
    const clean = await s.op('/stacks/s1/clean-orphans');
    assert.equal(clean.status, 409, JSON.stringify(clean.body));
    const save = await s.ui('/stacks/s1/file', 'PUT', { path: 'app.conf', content: 'mode = old\n', recreate: true });
    assert.equal(save.status, 409, JSON.stringify(save.body));
    // R23: the save itself takes the stack's lock now, so nothing is saved while the update runs.
    assert.match(String(save.body.error), /^Operation "update" is already in progress/);
    assert.equal(s.ups(), ups, 'an up ran while the rollback restored the volume');
    leave();
    const r = await update;
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.equal(r.body.rolledBack, true, JSON.stringify(r.body));
    // The lock is released with the update: the next up runs.
    assert.equal((await s.op('/stacks/s1/up')).status, 200);
  });

  it('enumeration: composeUp and composeCleanOrphans take the stack lock first; every caller is listed with the lock it holds', () => {
    // Ceiling (ponytail): a textual count of ".composeUp(" / ".composeCleanOrphans(" calls. A call through an alias or
    // bracket access is not counted, but it still runs under the lock: the lock is inside the two methods, so this list
    // is only the review prompt for a new caller, not the guarantee.
    const src = path.resolve(import.meta.dirname, '..', 'src', 'server');
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f));
    const code = (f: string) => fs.readFileSync(path.join(src, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    const CALL = /\.compose(Up|CleanOrphans)\(/g;
    const callers = Object.fromEntries(files.map((f) => [f, [...code(f).matchAll(CALL)].length]).filter(([, n]) => n).sort());
    assert.deepEqual(callers, {
      // withStackLock('agent-<action>') held by the route; composeUp goes on under it.
      // 0.2.1: up, recreate and clean-orphans, all through that one route.
      'agent-api.ts': 3,
      // UI: lifecycle up (compose-up), up/recreate/clean-orphans (compose-<op>) and file save recreate (file-save, R23) hold it;
      // bulk label apply holds label-apply (R23) for its edit and recreate; stack deploy takes it inside composeUp (busy: 409).
      'app.ts': 7,
      // Operator API: deploy, up, clean-orphans take it inside composeUp (busy: 409).
      'operator-api.ts': 3,
      // The update, its rollback ups: under scheduled-update / update / auto-update, held through restore and record.
      // 0.2.2: the rollback and the DNS stack's way back after a failed restore share one (`upOld`), under the same lock;
      // another (R12) recreates a service that could not start again after the backup's stop.
      'updater.ts': 4,
    });
    const docker = code('docker.ts');
    for (const m of ['composeUp', 'composeCleanOrphans']) {
      const re = new RegExp(m + String.raw`\(target: ComposeTarget[^)]*\): Promise<string> \{\s*return upUnderStackLock\(this\.stackLocks, target\.stackName, `);
      assert.ok(re.test(docker), `${m} does not take the stack lock first`);
    }
    assert.match(code('app.ts'), /docker\.setStackLocks\(locks\);/);
  });
});

describe('C04 UI review P1-1: a click applies a costly recipe only with the approval of that recipe', () => {
  const costly = (over: Partial<Recipe> = {}) => proven({ costs: ['everyone signs in again'], ...over });
  async function guarded(t: TestContext, o: Opts = {}) {
    const s = await setup(t, { recipes: [costly()], tags: ['protected', 'blue-green'], ...o });
    t.mock.method(s.backups, 'createBackup', async () => ({ id: 'b1b1b1b1-0000' }) as BackupRecord);
    return s;
  }
  const click = (s: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown> = {}) =>
    s.ui('/stacks/s1/update', 'POST', { serviceName: 'app', newTag: '1.0.1', ...extra });

  it('protected stack, no recipeHold, plain click: 409 needsApproval with the recipe id; nothing runs', async (t) => {
    const s = await guarded(t);
    assert.equal(s.db.getStack('s1')!.pendingUpdate?.recipeHold, undefined, 'no unattended run set a hold');
    const r = await click(s, { confirmName: 's1' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.needsApproval, true);
    assert.equal(r.body.recipeId, s.ids[0]);
    assert.equal(s.ups(), 0);
    assert.deepEqual(s.execs, []);
  });

  it('round 2 P3: the stacks list says the pending update\'s recipe costs something (the label reads it); a free one does not', async (t) => {
    const s = await guarded(t);
    const list = await s.ui('/stacks', 'GET');
    const pending = (list.body.stacks as StackRecord[]).find((x) => x.name === 's1')!.pendingUpdate;
    assert.equal(pending?.recipeCosts, true, JSON.stringify(pending));
    assert.equal(s.db.getStack('s1')!.pendingUpdate?.recipeCosts, undefined, 'set on read only, never stored');
    const free = await setup(t, { tags: ['protected', 'blue-green'] });
    const l2 = await free.ui('/stacks', 'GET');
    assert.equal((l2.body.stacks as StackRecord[]).find((x) => x.name === 's1')!.pendingUpdate?.recipeCosts, undefined);
  });

  it('the approval comes before the typed name; the right approvedRecipeId and the name run it', async (t) => {
    const s = await guarded(t);
    const first = await click(s);
    assert.equal(first.status, 409);
    assert.equal(first.body.needsApproval, true, 'the approval screen first, then the typed name');
    const noName = await click(s, { approvedRecipeId: s.ids[0] });
    assert.equal(noName.status, 409);
    assert.equal(noName.body.code, 'confirm-name');
    assert.equal(s.ups(), 0);
    const ok = await click(s, { approvedRecipeId: s.ids[0], confirmName: 's1' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
  });

  it('P2-1: an approval of another version (one proven since) is a fresh 409 with the new id', async (t) => {
    const s = await guarded(t, { recipes: [costly(), costly({ costs: ['the cache is dropped too'] })] });
    const r = await click(s, { approvedRecipeId: s.ids[0], confirmName: 's1' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.needsApproval, true);
    assert.equal(r.body.recipeId, s.ids[1]);
    assert.equal(s.ups(), 0);
  });

  it('the choke point: executeUpdate with a click and no approved id is held (needsApproval); the right id runs', async (t) => {
    const s = await setup(t, { recipes: [costly()] });
    const stack = s.db.getStack('s1')!;
    const held = await s.updater.executeUpdate(stack, 'app', '1.0.1', D2, { clicked: true });
    assert.equal(held.needsApproval, s.ids[0]);
    assert.equal(s.ups(), 0);
    const ran = await s.updater.executeUpdate(stack, 'app', '1.0.1', D2, { clicked: true, approvedRecipeId: s.ids[0] });
    assert.equal(ran.ok, true, ran.message);
  });

  it('review P1-1: an agent recipe with no costs is held the same way: never unattended under warn, a click needs its approval', async (t) => {
    const s = await setup(t, { recipes: [proven({ source: 'agent' })] });
    s.db.updateSettings({ costlyRecipePolicy: 'warn' });
    const stack = s.db.getStack('s1')!;
    const auto = await s.updater.executeUpdate(stack, 'app', '1.0.1', D2);
    assert.equal(auto.ok, false);
    assert.match(auto.message, /waits for an owner click \(written by an agent/);
    assert.equal(s.ups(), 0, 'an agent recipe ran on live unattended');
    const held = await s.updater.executeUpdate(stack, 'app', '1.0.1', D2, { clicked: true });
    assert.equal(held.needsApproval, s.ids[0]);
    assert.equal(s.ups(), 0);
    const ran = await s.updater.executeUpdate(stack, 'app', '1.0.1', D2, { clicked: true, approvedRecipeId: s.ids[0] });
    assert.equal(ran.ok, true, ran.message);
  });

  it('a recipe with no costs: a plain click runs as before', async (t) => {
    const s = await setup(t);
    const r = await click(s);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
  });
});

describe('C04 UI review P2-3 and P3s: what the alerts and the work log say', () => {
  async function backedOnce(t: TestContext, o: Opts = {}) {
    const s = await setup(t, { execFails: true, tags: ['window:02-05'], ...o });
    t.mock.method(s.backups, 'createBackup', async () => ({ id: 'b1b1b1b1-0000' }) as BackupRecord);
    t.mock.method(s.backups, 'restoreBackup', async () => undefined);
    const rec = { id: 'b1b1b1b1-0000', stackName: 's1', driver: 'files', backend: 'local', fromTag: '1.0.0', location: '/b', sizeBytes: 1, createdAt: FRESH, verified: true };
    const skipped = [{ service: 'app', destination: '/conf', source: '/s/conf', bytes: null, reason: 'database stack: dump only' }];
    t.mock.method(s.db, 'listBackups', () => [{ ...rec, skipped } as BackupRecord]);
    return s;
  }

  it("p14 review P2-1: 2 live fails, then a refused agent recipe: the result, the failed-version record and the alert are the live try's (message, backup id, skipped note)", async (t) => {
    const s = await backedOnce(t);
    Object.assign(s.updater, { askAgent: async () => proven({ costs: ['drops the cache'], steps: [{ type: 'exec', service: 'app', cmd: ['agent-fix'] }] }) });
    const r = await run(s);
    assert.equal(r.ok, false);
    assert.equal(r.backupId, 'b1b1b1b1-0000', "the live try's backup id");
    assert.doesNotMatch(r.message, /agent's recipe was not applied/);
    const failed = s.db.getStack('s1')!.failedUpdates ?? [];
    assert.equal(failed.length, 1, JSON.stringify(failed));
    assert.equal(failed[0]!.message, r.message, 'R02 records the live failure');
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.match(s.alerts[0]!, /failed 2 times .*waits for your approval \(waits for an owner click \(costs: drops the cache\)\)\..* Backup: not restored: \/conf of app \(database stack: dump only\)\./);
  });

  it('P2-3: a restore that is not healthy is held BEFORE the alert; the alert and the hold say it may only be slow and name Clear hold', async (t) => {
    const s = await backedOnce(t);
    t.mock.method(s.updater, 'waitForHealthy', async () => false);
    let heldAtAlert: string | null = null;
    s.updater.escalate = async (p: EscalationPayload) => {
      heldAtAlert = s.db.getStack('s1')?.hold?.reason ?? null;
      s.alerts.push(p.reason);
    };
    await run(s);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.ok(heldAtAlert, 'the alert went out before the hold was set');
    assert.match(s.alerts[0]!, /Clear hold/);
    assert.match(s.alerts[0]!, /may only be slow/);
    assert.match(s.db.getStack('s1')!.hold?.reason ?? '', /may only be slow.*Clear hold/);
  });

  it('round 2 P2: a refused compose edit touched nothing: no hold, no retry, the alert says nothing was changed (no restore)', async (t) => {
    const s = await backedOnce(t);
    // Compose still resolves app to the old image after the edit: the checked edit refuses and puts the file back.
    t.mock.method(s.docker, 'composeServiceImages', async () => ({ app: 'example/app:1.0.0', db: 'example/db:1.0.0' }));
    const r = await run(s);
    assert.equal(r.ok, false);
    assert.equal(s.ups(), 0, 'nothing was started');
    assert.equal(s.execs.length, 0, 'the recipe did not run');
    assert.equal(s.db.getStack('s1')!.hold ?? null, null, 'a stack nothing touched was held');
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.doesNotMatch(s.alerts[0]!, /restore/i);
    assert.match(s.alerts[0]!, /Nothing was changed/);
    assert.match(s.alerts[0]!, /will not edit the image/);
    assert.ok(!s.notes().some((n) => /trying once more/.test(n)), 'a refusal that will refuse again was retried');
    assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('image: example/app:1.0.0'));
  });

  it('P3: the give-up and the restore-broken alert name what the backup did not save', async (t) => {
    const s = await backedOnce(t);
    await run(s);
    assert.equal(s.alerts.length, 1, s.alerts.join('\n'));
    assert.match(s.alerts[0]!, /not restored: \/conf of app \(database stack: dump only\)/);
    const t2 = await backedOnce(t);
    t.mock.method(t2.updater, 'waitForHealthy', async () => false);
    await run(t2);
    assert.match(t2.alerts[0]!, /not restored: \/conf of app \(database stack: dump only\)/);
  });

  it('P3: a rollback that put the recipe edits back says so in the work log', async (t) => {
    const s = await setup(t, { execFails: true });
    await run(s);
    assert.ok(s.notes().some((n) => /recipe edits undone: app\.conf/.test(n)), s.notes().join('\n---\n'));
  });

  it('P3: the poll path (syncAndCheck) queues no health-fix while the stack lock is held; the same poll after it does', async (t) => {
    const s = await setup(t);
    s.db.updateStack('s1', { failureThreshold: 1, startupGraceSec: 0 });
    t.mock.method(s.updater, 'checkStackHealth', async () => ({ healthy: false, reason: 'app is unhealthy' }));
    s.monitor['syncDiscovery'] = async () => undefined;
    const poll = () => HealthMonitor.prototype.syncAndCheck.call(s.monitor);
    await s.locks.withStackLock('s1', 'backup', poll);
    assert.deepEqual(s.healthFixes(), [], 'a health-fix was queued while a backup held the stack');
    await poll();
    assert.equal(s.healthFixes().length, 1, 'the control: outside the lock the poll queues one item');
  });
});
