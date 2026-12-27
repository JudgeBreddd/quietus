// c01-recipe review round 2: one recipe gate inside executeUpdate for every caller (scheduler, watcher webhook, WUD
// sync, the owner's Update click, the agent's compose.edit), recipes that retire, the required rehearsal guard, and
// live exec output masked with the stack's own secrets.
//
// C02 is on main first, so this branch wired the guard: createApp passes C02's adminGuard to the rehearsal routes,
// the stub allow-all guard is gone (the test below fails if any allow-all comes back), and protected-routes.test.ts runs
// the recipe rows (file-write on a protected stack needs the typed name).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { composeHash, type Recipe, RecipeStore } from '../src/server/rehearsal/recipe.js';
import { liveProof } from '../src/server/rehearsal/runner.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const NEW2 = `sha256:${'c'.repeat(64)}`;
const HASH = composeHash('services: {}\n');
/** C04: a proof written now (younger than rehearsalMaxAgeH). */
const FRESH = new Date().toISOString();
const SECRET = 'qtest-webhook-secret';
const PW = 'sup3rs3cretpw';

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  v: 1,
  stack: 's1',
  steps: [
    { type: 'set-image', service: 'app', digest: NEW },
    { type: 'edit-config-line', file: 'app.conf', old: 'mode = old', new: 'mode = new' },
    { type: 'exec', service: 'app', cmd: ['migrate', '--yes'] },
  ],
  costs: [],
  provenAgainst: null,
  ...over,
});
const proven = (over: Partial<Recipe> = {}): Recipe => recipe({ provenAgainst: { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: FRESH }, ...over });
const costly = (): Recipe => proven({ costs: ['resets the admin password'] });

interface Opts {
  recipe: Recipe;
  policy?: 'wait' | 'warn';
  liveHash?: string;
  liveOld?: string;
  tags?: string[];
  pending?: boolean;
  pendingDigest?: string;
  pendingService?: 'app' | 'db';
  execOut?: string;
  execFails?: { stderr: string };
}

async function setup(t: TestContext, o: Opts) {
  const dir = tmpDir(t, 'qround2-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 's1', ['services:', '  app:', '    image: example/app:1.0.0', '  db:', '    image: example/db:1.0.0'].join('\n'));
  const conf = path.join(stacksDir, 's1', 'app.conf');
  fs.writeFileSync(conf, 'mode = old\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({ id: 'c1', name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1.0.0', imageId: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath }),
    makeContainer({ id: 'c2', name: 's1-db-1', stackName: 's1', serviceName: 'db', image: 'example/db:1.0.0', imageId: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath }),
  ]);
  const svc = o.pendingService ?? 'app';
  db.updateStack('s1', {
    tier: 'auto-minor',
    tags: o.tags ?? ['blue-green'],
    startupGraceSec: 1,
    pendingUpdate:
      o.pending === false
        ? null
        : { serviceName: svc, containerName: `s1-${svc}-1`, currentTag: '1.0.0', newTag: '1.0.1', digest: o.pendingDigest ?? NEW, semverDiff: 'patch', watcher: 'wud', detectedAt: new Date().toISOString() },
  });
  db.updateSettings({ watcherWebhookSecret: SECRET });
  let ups = 0;
  const execs: string[][] = [];
  const docker = new FakeDocker({
    // R30: the updater reads the pulled tag before the pull; no such local image here.
    imageId: async () => null,
    composeConfigValidate: async () => ({ ok: true }),
    serviceShape: async () => new Map(),
    pullImage: async () => 'pulled',
    composeUp: async () => {
      ups += 1;
      return 'up';
    },
    listContainers: async () => db.getStack('s1')!.containers,
    execInContainer: async (name, args) => {
      execs.push([name, ...args]);
      if (o.execFails) throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: o.execFails.stderr });
      return { stdout: o.execOut ?? 'done\n', stderr: '' };
    },
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const store = new RecipeStore(db.sqlite);
  store.save(o.recipe);
  let proofs = 0;
  updater.useRecipes({
    store,
    liveProof: async () => (proofs++, { oldDigest: o.liveOld ?? `example/app@${OLD}`, composeHash: o.liveHash ?? HASH, secrets: [PW] }),
    policy: () => o.policy ?? 'wait',
  });
  const cfg: RuntimeConfig = {
    port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
  };
  db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const { app, syncWudFromApi } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
  const session = `quietus_session=${db.createSession('admin')}`;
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
      headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': SECRET },
      body: JSON.stringify({ container: 's1-app-1', image: 'example/app', currentTag: '1.0.0', newTag: '1.0.1', digest: NEW }),
    });
    assert.equal(res.status, 200);
    await settle();
  };
  const wud = async () => {
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify([{ name: 's1-app-1', image: { name: 'example/app', tag: { value: '1.0.0' } }, result: { tag: '1.0.1', digest: NEW }, updateAvailable: true }])),
    );
    await syncWudFromApi('http://wud.test');
    await settle();
  };
  const click = async (extra: { approvedRecipeId?: string } = {}) => {
    const res = await app.request('/api/stacks/s1/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: session },
      body: JSON.stringify({ serviceName: 'app', newTag: '1.0.1', ...extra }),
    });
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string; held?: boolean; message?: string; needsApproval?: boolean; recipeId?: string } };
  };
  const notes = () => db.listWorkLogs().map((w) => `${w.summary}\n${w.details ?? ''}`);
  const heldNotes = () => notes().filter((n) => n.startsWith('Auto-update of app waits:'));
  const healthFixes = () => db.listQueue().filter((q) => q.stackName === 's1' && q.kind === 'health-fix');
  const window = new Date(2026, 11, 8, 3, 0, 0);
  return { db, updater, conf, composePath, execs, ups: () => ups, proofs: () => proofs, webhook, wud, click, notes, heldNotes, healthFixes, window };
}

const HOLDS: [string, Opts, RegExp][] = [
  ['costly under wait', { recipe: costly() }, /waits for an owner click \(costs: resets the admin password\)/],
  ['stale', { recipe: proven(), liveHash: composeHash('changed') }, /the live compose config changed/],
  ['draft', { recipe: recipe() }, /a draft no rehearsal has proven yet \(it names app\)/],
];

describe('round 2 P1-1: the watcher webhook and the WUD sync go through the recipe gate', () => {
  for (const [name, opts, why] of HOLDS) {
    it(`webhook, ${name}: held, no composeUp, pending stays, one note, no health-fix item`, async (t) => {
      const s = await setup(t, { ...opts, pending: false });
      await s.webhook();
      await s.webhook();
      assert.equal(s.ups(), 0, 'the update ran without its recipe');
      assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
      assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('image: example/app:1.0.0'), 'the compose tag was edited');
      assert.equal(s.db.getStack('s1')?.pendingUpdate?.newTag, '1.0.1', 'the pending update stays');
      assert.equal(s.heldNotes().length, 1, s.notes().join('\n---\n'));
      assert.match(s.heldNotes()[0] ?? '', why);
      assert.deepEqual(s.healthFixes(), []);
      assert.deepEqual(s.db.getStack('s1')?.failedUpdates ?? [], [], 'a hold is not a failed update');
    });

    it(`WUD sync, ${name}: held, no composeUp, pending stays, one note, no health-fix item`, async (t) => {
      const s = await setup(t, { ...opts, pending: false });
      await s.wud();
      assert.equal(s.ups(), 0, 'the update ran without its recipe');
      assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
      assert.equal(s.db.getStack('s1')?.pendingUpdate?.newTag, '1.0.1', 'the pending update stays');
      assert.equal(s.heldNotes().length, 1, s.notes().join('\n---\n'));
      assert.match(s.heldNotes()[0] ?? '', why);
      assert.deepEqual(s.healthFixes(), []);
    });
  }
});

describe('round 2 P1-2: the owner click replays the recipe or refuses', () => {
  it('a proven recipe: the click runs its steps (file edit before the recreate, exec after)', async (t) => {
    const s = await setup(t, { recipe: proven() });
    const r = await s.click();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(s.ups(), 1);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = new\n');
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
    assert.equal(s.db.getStack('s1')?.pendingUpdate, null);
  });

  const refusals: [string, Opts, RegExp][] = [
    ['stale', { recipe: proven(), liveHash: composeHash('changed') }, /the live compose config changed/],
    ['draft', { recipe: recipe() }, /a draft no rehearsal has proven yet \(it names app\)/],
    ['unsupported', { recipe: proven({ steps: [{ type: 'set-env', service: 'db', name: 'X', value: 'y' }] }) }, /set-env: only the updated service's environment can be set on the live stack/],
  ];
  for (const [name, opts, why] of refusals) {
    it(`a ${name} recipe: the click is refused with 409 and the reason; nothing runs`, async (t) => {
      const s = await setup(t, opts);
      const r = await s.click();
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(r.body.error ?? '', why);
      assert.equal(s.ups(), 0, 'updated without the recipe');
      assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
      assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('image: example/app:1.0.0'));
      assert.equal(s.db.getStack('s1')?.pendingUpdate?.newTag, '1.0.1');
    });
  }

  it('D5: a costly recipe on live runs only on an owner click, never automatically (scheduler, webhook, WUD)', async (t) => {
    const sched = await setup(t, { recipe: costly(), tags: ['blue-green', 'window:02-05'] });
    assert.equal(await sched.updater.runDueWindowedUpdates(undefined, sched.window), 0);
    assert.equal(sched.ups(), 0, 'scheduler');
    const hook = await setup(t, { recipe: costly(), pending: false });
    await hook.webhook();
    assert.equal(hook.ups(), 0, 'webhook');
    const w = await setup(t, { recipe: costly(), pending: false });
    await w.wud();
    assert.equal(w.ups(), 0, 'WUD');
    const s = await setup(t, { recipe: costly() });
    // C04 UI review P1-1: the click asks for the approval of this recipe first; nothing runs until it comes back.
    const ask = await s.click();
    assert.equal(ask.status, 409, JSON.stringify(ask.body));
    assert.equal(ask.body.needsApproval, true);
    assert.equal(s.ups(), 0);
    const r = await s.click({ approvedRecipeId: ask.body.recipeId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(s.ups(), 1);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = new\n');
    assert.ok(s.notes().some((n) => n.includes('the owner accepted these costs: resets the admin password')));
  });

  it('the agent cannot change the image of a service with a recipe outside the gate (compose.edit)', async (t) => {
    const s = await setup(t, { recipe: proven() });
    assert.equal(typeof s.updater.recipeBlocksOutsideUpdate, 'function');
    const stack = s.db.getStack('s1')!;
    assert.match((await s.updater.recipeBlocksOutsideUpdate(stack, 'app')) ?? '', /has a rehearsal recipe for app/);
    assert.equal(await s.updater.recipeBlocksOutsideUpdate(stack, 'db'), null);
  });
});

describe('round 2 P2-1: recipes retire', () => {
  it('after a recipe update, the next update of the service is not held as stale: it runs without the recipe, one note', async (t) => {
    // The live app already runs the digest the recipe moved it to; the watcher reports a newer one.
    const s = await setup(t, { recipe: proven(), liveOld: `example/app@${NEW}`, pendingDigest: NEW2, tags: ['blue-green', 'window:02-05'] });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.deepEqual(s.execs, [], 'the recipe was replayed again');
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
    assert.deepEqual(s.heldNotes(), []);
    assert.equal(s.notes().filter((n) => /already applied/.test(n)).length, 1, s.notes().join('\n---\n'));
  });

  it('a db update is not held by a recipe proven for app', async (t) => {
    const s = await setup(t, { recipe: proven(), pendingService: 'db', tags: ['blue-green', 'window:02-05'] });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.equal(s.proofs(), 0, 'live was read for another service');
    assert.deepEqual(s.execs, []);
    assert.deepEqual(s.heldNotes(), []);
  });
});

describe('round 2 P2-2: the rehearsal guard is required and createApp passes adminGuard', () => {
  it('no allow-all rehearsal guard is left in src, and createApp passes adminGuard', () => {
    const src = path.resolve(import.meta.dirname, '..', 'src');
    const allowAll = /RehearsalGuard\s*=\s*\(\)\s*=>\s*null|guard\s*:\s*\(\)\s*=>\s*null|guard\s*\?\?\s*\(?\(\)\s*=>\s*null/;
    const hits: string[] = [];
    for (const f of fs.readdirSync(src, { recursive: true }) as string[]) {
      if (!f.endsWith('.ts') && !f.endsWith('.tsx')) continue;
      fs.readFileSync(path.join(src, f), 'utf8')
        .split('\n')
        .forEach((l, i) => allowAll.test(l) && hits.push(`${f}:${i + 1}: ${l.trim()}`));
    }
    assert.deepEqual(hits, []);
    const app = fs.readFileSync(path.join(src, 'server', 'app.ts'), 'utf8');
    assert.ok(!app.includes('allowAllUntilC02'), 'the stub guard name is back in app.ts');
    assert.match(app, /createRehearsalRoutes\(\{[^}]*guard: adminGuard/);
  });
});

describe('round 2 P2-3: live exec output is masked with the stack own secrets', () => {
  it('a PHP-style config line and a bare printed value are masked in the work log; the failure reason too', async (t) => {
    const ok = await setup(t, { recipe: proven(), execOut: `'dbpassword' => '${PW}',\n${PW}\n` });
    assert.equal((await ok.click()).status, 200);
    const okNotes = ok.notes().join('\n');
    assert.ok(!okNotes.includes(PW), okNotes);
    assert.ok(okNotes.includes(`'dbpassword' => '***'`), okNotes);

    const bad = await setup(t, {
      recipe: proven({ steps: [{ type: 'set-image', service: 'app', digest: NEW }, { type: 'exec', service: 'app', cmd: ['migrate', PW] }] }),
      execFails: { stderr: `login failed for ${PW}` },
    });
    const r = await bad.click();
    assert.equal(r.status, 500);
    assert.ok(!JSON.stringify(r.body).includes(PW), JSON.stringify(r.body));
    assert.ok(!bad.notes().join('\n').includes(PW), bad.notes().join('\n'));
    assert.ok(!(bad.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '').includes(PW));
  });

  it('liveProof returns the stack env values that look secret, read from the same compose config', async (t) => {
    const stacksDir = tmpDir(t, 'qround2-proof-');
    createStackOnDisk(stacksDir, 's1', 'services:\n  app:\n    image: a\n');
    const config = JSON.stringify({ name: 's1', services: { app: { image: 'a', environment: { DB_PASSWORD: PW, MODE: 'prod' } } } });
    const live = await liveProof(async (a) => (a[0] === 'compose' ? config : '[]'), stacksDir, makeStack({ name: 's1' }), 'app', undefined, { imageId: 'sha256:1', ref: 'a' });
    assert.deepEqual((live as { secrets?: string[] }).secrets, [PW]);
  });
});

describe('round 2 P3', () => {
  it('a rollback after an exec step names the exec steps that ran and were not undone, and whether data was restored', async (t) => {
    const s = await setup(t, { recipe: proven(), execFails: { stderr: 'no such table' } });
    assert.equal((await s.click()).status, 500);
    const rolled = s.notes().find((n) => n.startsWith('Rolled back app')) ?? '';
    assert.match(rolled, /Recipe exec steps that ran and were NOT undone: step 3 exec on app/, s.notes().join('\n---\n'));
    assert.match(rolled, /no backup was taken \(blue\/green\), data not restored/);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
  });

  it('config import cannot bring in a recipe (so never a proven one); export carries none', async (t) => {
    const s = await setup(t, { recipe: recipe({ stack: 'other' }), pending: false });
    // A top-level key an export does not write is refused by name (p16 review round); before, it was read past.
    assert.throws(() => s.db.importConfig({ stacks: [{ name: 's2' }], recipes: [proven({ stack: 's2' })] } as never), /recipes/);
    assert.deepEqual(new RecipeStore(s.db.sqlite).list('s2'), []);
    assert.equal(s.db.getStack('s2'), undefined);
    assert.ok(!('recipes' in s.db.exportConfig()));
  });
});
