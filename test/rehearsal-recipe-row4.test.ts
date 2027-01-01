import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { Hono } from 'hono';
import type { QuietusSettings } from '../src/shared/types.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import type { DockerRun } from '../src/server/rehearsal/helper.js';
import { copyTargets, READ_IN_COPY, WRITE_IN_COPY } from '../src/server/rehearsal/recipe-copy.js';
import { composeHash, liveUnsupported, parseRecipe, type ProvenAgainst, type Recipe, RecipeStore, replay, type ReplayDeps, staleReason } from '../src/server/rehearsal/recipe.js';
import { createRehearsalRoutes, REHEARSAL_ROUTE_ROWS } from '../src/server/rehearsal/routes.js';
import { type RehearsalReport, RehearsalRunner } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const HASH = composeHash('services: {}\n');
/** C04: a proof written now (younger than rehearsalMaxAgeH). */
const FRESH = new Date().toISOString();
const RECIPES_TABLE = 'CREATE TABLE recipes (id TEXT PRIMARY KEY, stack TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL)';
const REHEARSALS_TABLE =
  "CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)";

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

const memRecipes = (): RecipeStore => {
  const db = new DatabaseSync(':memory:');
  db.exec(RECIPES_TABLE);
  return new RecipeStore(db);
};
const memRehearsals = (): RehearsalStore => {
  const db = new DatabaseSync(':memory:');
  db.exec(REHEARSALS_TABLE);
  return new RehearsalStore(db);
};

describe('row 4: recipe shape', () => {
  it('a draft has provenAgainst null and is always stale; exec and wait-healthy come last; a file stays in the stack folder', () => {
    // A draft parses (asserted, not thrown, so an old parser that refuses it is red by assertion).
    const draft = (body: unknown): unknown => {
      try {
        return parseRecipe(body).provenAgainst;
      } catch (e) {
        return (e as Error).message;
      }
    };
    assert.equal(draft({ ...recipe(), provenAgainst: undefined }), null);
    assert.equal(draft(recipe()), null);
    assert.match(staleReason(recipe(), { oldDigest: OLD, newDigest: NEW, composeHash: HASH }) ?? '', /not proven by a rehearsal yet/);
    const late = [{ type: 'exec', service: 'app', cmd: ['x'] }, { type: 'set-image', service: 'app', digest: NEW }];
    assert.throws(() => parseRecipe({ ...recipe(), steps: late }), /steps\[1\] \(set-image\) must come before exec and wait-healthy steps/);
    for (const file of ['../outside.conf', 'conf/../../outside.conf', '/etc/passwd']) {
      assert.throws(() => parseRecipe({ ...recipe(), steps: [{ type: 'edit-config-line', file, old: 'a', new: 'b' }] }), /file must be a path inside the stack folder/, file);
    }
  });

  it('replay phases: before-up runs image, env and files; after-up runs exec and wait; step numbers stay the recipe own', async () => {
    const calls: string[] = [];
    const files: Record<string, string> = { 'app.conf': 'mode = old\n' };
    const deps: ReplayDeps = {
      setImage: async (s) => void calls.push(`image ${s}`),
      setEnv: async (s) => void calls.push(`env ${s}`),
      readFile: (rel) => files[rel] ?? '',
      writeFile: (rel, c) => void (files[rel] = c),
      exec: async (s) => (calls.push(`exec ${s}`), { exitCode: 7, output: '' }),
      waitHealthy: async () => true,
    };
    const settle = (p: Promise<unknown>) => p.catch((e: Error) => ({ threw: e.message }));
    assert.deepEqual(await settle(replay(recipe(), null, deps, undefined, 'before-up')), { ok: true });
    assert.deepEqual(calls, ['image app']);
    assert.equal(files['app.conf'], 'mode = new\n');
    assert.deepEqual(await settle(replay(recipe(), null, deps, undefined, 'after-up')), { ok: false, reason: 'step 3 exec on app: exited 7' });
    assert.deepEqual(calls, ['image app', 'exec app']);
  });

  it('liveUnsupported: set-env, or a set-image other than the updated service own target, holds the update', () => {
    assert.equal(liveUnsupported(recipe(), 'app', `app@${NEW}`), null);
    assert.match(liveUnsupported(recipe(), 'app', OLD) ?? '', /step 1 set-image/);
    assert.match(liveUnsupported(recipe(), 'db', NEW) ?? '', /step 1 set-image/);
    // R31: the updated service's own variable is written to live; another service's still holds.
    assert.equal(liveUnsupported(recipe({ steps: [{ type: 'set-env', service: 'app', name: 'A', value: 'b' }] }), 'app', NEW), null);
    assert.match(liveUnsupported(recipe({ steps: [{ type: 'set-env', service: 'db', name: 'A', value: 'b' }] }), 'app', NEW) ?? '', /step 1 set-env: only the updated service/);
  });

  it('the store lists versions newest first, deletes one per stack, and prove writes provenAgainst only', () => {
    const store = memRecipes();
    const a = store.save(recipe());
    const b = store.save(recipe({ costs: ['resets a password'] }));
    assert.deepEqual(store.list('s1').map((x) => x.id).sort(), [a, b].sort());
    assert.equal(store.delete('other', a), false);
    assert.equal(store.delete('s1', a), true);
    assert.deepEqual(store.list('s1').map((x) => x.id), [b]);
    const p: ProvenAgainst = { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: FRESH };
    store.prove(b, p);
    assert.deepEqual(store.get(b), { ...recipe({ costs: ['resets a password'] }), provenAgainst: p });
  });
});

describe('row 4: recipe files on the copy only (jail)', () => {
  it('copyTargets refuses ../ and an absolute path, and maps a copied file, a copied dir and an overlay lower', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qrow4-targets-'));
    const stackDir = path.join(root, 'stack');
    await mkdir(path.join(stackDir, 'conf'), { recursive: true });
    await writeFile(path.join(stackDir, 'conf', 'app.conf'), 'x\n');
    await writeFile(path.join(root, 'outside.conf'), 'x\n');
    const file = path.join(stackDir, 'conf', 'app.conf');
    assert.throws(() => copyTargets(stackDir, '../outside.conf', []), /Path traversal rejected/);
    assert.throws(() => copyTargets(stackDir, path.join(root, 'outside.conf'), []), /Path traversal rejected/);
    const steps = [
      { kind: 'copy', svc: 'app', target: '/c', from: file, to: '/scratch/m1', isFile: true },
      { kind: 'copy', svc: 'app', target: '/d', from: path.join(stackDir, 'conf'), to: '/scratch/m2', isFile: false },
      { kind: 'overlay', svc: 'app', target: '/o', lower: stackDir, volume: 'qreh-x-o', upper: '/scratch/u', work: '/scratch/w' },
    ] as never;
    assert.deepEqual(copyTargets(stackDir, 'conf/app.conf', steps), [
      { mount: { source: '/scratch/m1', target: '/d' }, inCopy: '/d/app.conf' },
      { mount: { source: '/scratch/m2', target: '/d' }, inCopy: '/d/app.conf' },
      { mount: { source: 'qreh-x-o', target: '/d', volume: true }, inCopy: '/d/conf/app.conf' },
    ]);
  });

  it('the helper scripts refuse a ../ path, an absolute path and a symlink that leave the copy; a file inside is written', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'qrow4-sh-'));
    const copy = path.join(base, 'd');
    await mkdir(copy);
    const outside = path.join(base, 'host.conf');
    await writeFile(outside, 'host\n');
    await writeFile(path.join(copy, 'app.conf'), 'old\n');
    await symlink(outside, path.join(copy, 'link.conf'));
    const content = path.join(base, 'new');
    await writeFile(content, 'new\n');
    const sh = (script: string, ...args: string[]): { code: number; out: string } => {
      try {
        return { code: 0, out: execFileSync('sh', ['-c', script, 'sh', copy, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
      } catch (e) {
        return { code: (e as { status: number }).status, out: '' };
      }
    };
    for (const p of [path.join(copy, '..', 'host.conf'), outside, path.join(copy, 'link.conf')]) {
      assert.equal(sh(WRITE_IN_COPY, p, content).code, 4, p);
      assert.equal(sh(READ_IN_COPY, p).code, 4, p);
    }
    assert.equal(await readFile(outside, 'utf8'), 'host\n');
    assert.equal(sh(READ_IN_COPY, path.join(copy, 'missing.conf')).code, 3);
    assert.deepEqual(sh(WRITE_IN_COPY, path.join(copy, 'app.conf'), content), { code: 0, out: '' });
    assert.equal(sh(READ_IN_COPY, path.join(copy, 'app.conf')).out, 'new\n');
  });
});

describe('row 4: recipe routes', () => {
  const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
  const setup = () => {
    const store = memRehearsals();
    const recipes = memRecipes();
    const locks = new OperationLockManager();
    const started: unknown[] = [];
    const guarded: string[] = [];
    let refuse = false;
    const runner = new RehearsalRunner({
      run: async () => '', db: { getSettings: () => ({}) as QuietusSettings, getStack: () => undefined }, store, locks, stacksDir: '/x', selfImage: async () => 'img', owner: 'me',
    });
    runner.start = (req) => {
      started.push(req);
      store.start({ id: 'r1', stack: 's1', service: 'app', oldDigest: null, newDigest: null, network: 'sealed' });
      return { id: 'r1', done: new Promise<RehearsalReport>(() => undefined) };
    };
    runner.cancel = () => true;
    const routes = createRehearsalRoutes({
      runner, store, locks, recipes, getStack: (n) => (n === 's1' ? stack : undefined),
      guard: (c, s, action) => {
        guarded.push(`${c.req.method} ${s.name} ${action}`);
        return refuse ? c.json({ error: 'protected' }, 403) : null;
      },
    });
    const app = new Hono().route('/api', routes);
    const req = (method: string, url: string, body?: unknown) =>
      app.request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    return { app, req, recipes, started, guarded, setRefuse: (v: boolean) => (refuse = v) };
  };

  it('save, list, get, delete; a save is always a draft (provenAgainst null) on the URL stack', async () => {
    const { req, recipes } = setup();
    assert.equal((await req('POST', '/api/stacks/s1/recipes', { v: 1, steps: [{ type: 'rm' }] })).status, 400);
    const saved = await req('POST', '/api/stacks/s1/recipes', { ...recipe(), stack: 'other', provenAgainst: { oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: FRESH } });
    assert.equal(saved.status, 201);
    const { id } = (await saved.json()) as { id: string };
    assert.deepEqual(recipes.get(id), recipe());
    const list = (await (await req('GET', '/api/stacks/s1/recipes')).json()) as { recipes: { id: string }[] };
    assert.deepEqual(list.recipes.map((r) => r.id), [id]);
    assert.equal((await req('GET', `/api/stacks/s1/recipes/${id}`)).status, 200);
    assert.equal((await req('GET', `/api/stacks/s2/recipes/${id}`)).status, 404);
    assert.equal((await req('DELETE', `/api/stacks/s1/recipes/${id}`)).status, 200);
    assert.equal((await req('DELETE', `/api/stacks/s1/recipes/${id}`)).status, 404);
  });

  it('replay on a copy starts a rehearsal with the recipe id and its own target digest; never anything on live', async () => {
    const { req, recipes, started } = setup();
    const id = recipes.save(recipe());
    assert.equal((await req('POST', '/api/stacks/s1/recipes/nope/rehearse', { service: 'app' })).status, 404);
    const r = await req('POST', `/api/stacks/s1/recipes/${id}/rehearse`, { service: 'app' });
    assert.equal(r.status, 202);
    assert.deepEqual(started, [{ stack: 's1', service: 'app', newDigest: NEW, recipeId: id }]);
  });

  it('every mutating route is in REHEARSAL_ROUTE_ROWS, asks the guard with its action, and a guard refusal is the answer', async () => {
    const { app, req, recipes, started, guarded, setRefuse } = setup();
    const mutating = app.routes.filter((r) => !['GET', 'HEAD'].includes(r.method)).map((r) => `${r.method} ${r.path}`);
    assert.deepEqual([...new Set(mutating)].sort(), Object.keys(REHEARSAL_ROUTE_ROWS).sort());
    for (const [key, row] of Object.entries(REHEARSAL_ROUTE_ROWS)) {
      const id = recipes.save(recipe());
      const [method, pattern] = key.split(' ') as [string, string];
      const url = pattern.replace(':name', 's1').replace(':id', key.includes('rehearsals') ? 'r1' : id);
      guarded.length = 0;
      setRefuse(true);
      const before = started.length;
      assert.equal((await req(method, url, { ...recipe(), service: 'app' })).status, 403, key);
      assert.deepEqual(guarded, [`${method} s1 ${row.action}`], key);
      assert.equal(started.length, before, `${key}: nothing started past a refusal`);
      assert.ok(recipes.get(id), `${key}: nothing deleted past a refusal`);
      setRefuse(false);
    }
  });
});

describe('row 4: runner replays a recipe on the copy', () => {
  async function rehearse(execAnswer: (cmd: string[]) => string, steps?: Recipe['steps'], target = NEW, localDb = false, recipeId = 'rc1') {
    // localDb: a second service, db, runs a local build (image ID only, no RepoDigests), as bigcapital's mysql does.
    const LOCAL = `sha256:${'d'.repeat(64)}`;
    const services = localDb ? { app: { image: 'app:1' }, db: { image: 'db-local' } } : { app: { image: 'app:1' } };
    const root = await mkdtemp(path.join(os.tmpdir(), 'qrow4-run-'));
    const stacksDir = path.join(root, 'stacks');
    await mkdir(path.join(stacksDir, 's1'), { recursive: true });
    await writeFile(path.join(stacksDir, 's1', 'compose.yml'), `services:\n  app:\n    image: app:1\n${localDb ? '  db:\n    image: db-local\n' : ''}`);
    const reh = path.join(root, 'reh');
    await mkdir(reh);
    let t = Date.parse('2026-12-10T00:00:00Z');
    const started = new Date(t).toISOString();
    const calls: string[][] = [];
    const run: DockerRun = async (a) => {
      calls.push(a);
      if (a[0] === 'compose' && a.includes('config') && a.includes('json')) return JSON.stringify({ name: 's1', services });
      if (a[0] === 'inspect') {
        return JSON.stringify(a.slice(3).map((n) => ({ Name: `/${n}`, Image: n.includes('-db-') ? LOCAL : 'sha256:img', Config: { Image: n.includes('-db-') ? 'db-local' : 'app:1', Env: [] }, State: { Status: 'running', StartedAt: started, ExitCode: 0, Health: { Status: 'healthy' } }, RestartCount: 0 })));
      }
      if (a[0] === 'image') return JSON.stringify(a.at(-1) === LOCAL ? [] : [`app@${OLD}`]);
      if (a[0] === 'network' && a[1] === 'inspect') return '[]';
      if (a[0] === 'exec') return execAnswer(a.slice(2));
      return '';
    };
    const proved: [string, ProvenAgainst][] = [];
    const rec = recipe({ steps: steps ?? [{ type: 'set-image', service: 'app', digest: target }, { type: 'exec', service: 'app', cmd: ['migrate', '--yes'] }] });
    const store = memRehearsals();
    const containers = [makeContainer({ name: 's1-app-1', serviceName: 'app' }), ...(localDb ? [makeContainer({ name: 's1-db-1', serviceName: 'db' })] : [])];
    const stack = makeStack({ name: 's1', containers });
    const runner = new RehearsalRunner({
      run, logs: async () => '', db: { getSettings: () => ({ rehearsalDir: reh }) as QuietusSettings, getStack: () => stack }, store, locks: new OperationLockManager(),
      stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me', sleep: async () => undefined, now: () => (t += 30_000),
      recipes: { get: (id) => (id === 'rc1' ? rec : null), prove: (id, p) => void proved.push([id, p]) },
    });
    const rep = await runner.start({ stack: 's1', service: 'app', newDigest: target, recipeId }).done;
    return { rep, proved, calls, store };
  }

  it('C01-ui final: a run that compares the image with itself passes but counts for nothing and proves no recipe', async () => {
    const { rep, proved, store } = await rehearse(() => 'migrated\n', undefined, OLD);
    assert.equal(rep.result, 'passed', rep.log.join('\n'));
    assert.equal((rep as { sameImage?: boolean }).sameImage, true);
    assert.equal(rep.countsForAutoUpdate, false);
    assert.equal(rep.provenAgainst, null);
    assert.deepEqual(proved, []);
    assert.ok(rep.reasons.some((r) => /compared the image with itself/.test(r)), rep.reasons.join('\n'));
    // P3 drawer format: the row ends with both sides as repo@digest, not a bare new digest.
    const row = store.list('s1')[0];
    assert.equal(row?.newDigest, `app@${OLD}`);
    assert.equal(row?.oldDigest, `app@${OLD}`);
  });

  it('a recipe whose steps pass is proven against the live digest, the target and the compose hash; exec output is redacted', async () => {
    const { rep, proved, calls } = await rehearse(() => 'migrated\nPASSWORD=hunter2\n');
    assert.equal(rep.result, 'passed', rep.log.join('\n'));
    assert.equal(proved.length, 1);
    assert.deepEqual(rep.provenAgainst, proved[0]?.[1]);
    assert.equal(proved[0]?.[1].service, 'app', 'the proof names the service it was rehearsed for');
    assert.equal(proved[0]?.[1].oldDigest, OLD);
    assert.equal(proved[0]?.[1].newDigest, NEW);
    assert.match(proved[0]?.[1].composeHash ?? '', /^sha256:[a-f0-9]{64}$/);
    assert.ok(calls.some((c) => c[0] === 'exec' && c.includes('migrate')), 'exec ran in the copy');
    assert.ok(calls.some((c) => c[0] === 'compose' && c.some((x) => x.endsWith('candidate.json')) && c.includes('-q')), 'compose config -q on the candidate');
    assert.ok(rep.log.some((l) => l.includes('PASSWORD=[redacted]')), rep.log.join('\n'));
    assert.ok(!JSON.stringify(rep).includes('hunter2'));
  });

  it('a failing step fails the rehearsal with its step number and plain reason, and nothing is proven', async () => {
    const { rep, proved } = await rehearse(() => {
      throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: 'no such table' });
    });
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 2 exec on app: exited 3/);
    assert.equal(rep.countsForAutoUpdate, false);
    assert.equal(rep.provenAgainst, null);
    assert.deepEqual(proved, []);
  });

  it('a set-image on a local build (image ID, no repo) is refused before the run starts: not rehearsed, nothing started', async () => {
    const { rep, proved, calls } = await rehearse(() => '', [{ type: 'set-image', service: 'db', digest: NEW }], NEW, true);
    assert.equal(rep.result, 'not rehearsed', rep.log.join('\n'));
    assert.match(rep.reasons.join('\n'), /db runs a local build with no repo; a recipe cannot set its digest/);
    assert.ok(!calls.some((c) => c[0] === 'compose' && c.includes('up')), 'nothing was started');
    assert.deepEqual(proved, []);
  });

  it('a secret in a reason that is in no stack env (token=..., "password: ...") is redacted in the saved row (save, once)', async () => {
    const { rep, store } = await rehearse(() => '', undefined, NEW, false, 'token=ghp_abc123def admin password: hunter2');
    assert.equal(rep.result, 'not rehearsed');
    const saved = JSON.stringify([rep.reasons, rep.summary, rep.log, store.list('s1').map((r) => [r.reasons, (r.report as { reasons?: string[]; log?: string[] }).reasons, (r.report as { log?: string[] }).log])]);
    assert.ok(!saved.includes('ghp_abc123def'), saved);
    assert.ok(!saved.includes('hunter2'), saved);
    assert.match(rep.reasons.join('\n'), /token=\[redacted\] admin password: \[redacted\]/);
  });

  it('an edit of a file no copied mount holds fails at its step before the candidate starts; nothing is proven', async () => {
    const { rep, proved, calls } = await rehearse(() => '', [{ type: 'edit-config-line', file: 'compose.yml', old: 'x', new: 'y' }]);
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 1 edit-config-line: compose\.yml is in no copied mount/);
    assert.ok(!calls.some((c) => c[0] === 'compose' && c.some((x) => x.endsWith('candidate.json')) && c.includes('up')), 'candidate never started');
    assert.deepEqual(proved, []);
  });
});

describe('row 4: the updater replays a fresh recipe and holds a stale one', () => {
  function setup(t: TestContext, opts: { recipe: Recipe; execFails?: boolean; tags?: string[]; liveHash?: string; policy?: 'wait' | 'warn' }) {
    const dir = tmpDir(t, 'qrow4-upd-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 's1', ['services:', '  app:', '    image: example/app:1.0.0', '    restart: unless-stopped'].join('\n'));
    const conf = path.join(stacksDir, 's1', 'app.conf');
    fs.writeFileSync(conf, 'mode = old\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1.0.0', imageId: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath })]);
    db.updateStack('s1', {
      tier: 'auto-minor',
      tags: opts.tags ?? ['blue-green', 'window:02-05'],
      startupGraceSec: 1,
      pendingUpdate: { serviceName: 'app', containerName: 's1-app-1', currentTag: '1.0.0', newTag: '1.0.1', digest: NEW, semverDiff: 'patch', watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    let ups = 0;
    const execs: string[][] = [];
    const docker = new UnlockedFakeDocker({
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
        if (opts.execFails) throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: 'PASSWORD=hunter2 refused' });
        return { stdout: 'TOKEN=abc123 done\n', stderr: '' };
      },
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    const store = memRecipes();
    store.save(opts.recipe);
    let proofs = 0;
    updater.useRecipes({
      store,
      liveProof: async () => (proofs++, { oldDigest: `example/app@${OLD}`, composeHash: opts.liveHash ?? HASH }),
      policy: () => opts.policy ?? 'wait',
    });
    const window = new Date(2026, 11, 8, 3, 0, 0);
    return { updater, db, conf, composePath, execs, ups: () => ups, proofs: () => proofs, window };
  }
  const proven = (over: Partial<Recipe> = {}): Recipe => recipe({ provenAgainst: { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: FRESH }, ...over });
  const notes = (db: QuietusDB) => db.listWorkLogs().map((w) => `${w.summary}\n${w.details ?? ''}`);

  it('a proven recipe matching live: file edit before the recreate, exec after healthy, output redacted', async (t) => {
    const s = setup(t, { recipe: proven() });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = new\n');
    assert.deepEqual(s.execs, [['s1-app-1', 'migrate', '--yes']]);
    assert.equal(s.db.getStack('s1')?.pendingUpdate, null);
    assert.ok(notes(s.db).some((n) => n.includes('TOKEN=[redacted]')), notes(s.db).join('\n---\n'));
    assert.ok(!notes(s.db).join('').includes('abc123'));
  });

  it('a failing exec rolls back: the edited file and the compose tag go back, and the reason names the step', async (t) => {
    const s = setup(t, { recipe: proven(), execFails: true });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
    assert.ok(fs.readFileSync(s.composePath, 'utf8').includes('image: example/app:1.0.0'));
    const failed = s.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '';
    assert.match(failed, /Recipe failed, update rolled back: step 3 exec on app: exited 3/);
    assert.ok(!notes(s.db).join('').includes('hunter2'));
  });

  it('a draft, a stale compose hash, an unsupported step or a costly recipe under wait holds the update with one note', async (t) => {
    const cases: [string, Parameters<typeof setup>[1], RegExp][] = [
      ['draft', { recipe: recipe() }, /a draft no rehearsal has proven yet/],
      ['stale', { recipe: proven(), liveHash: composeHash('changed') }, /the live compose config changed/],
      ['other service', { recipe: proven({ steps: [{ type: 'set-image', service: 'db', digest: NEW }] }) }, /step 1 set-image: only the updated service/],
      ['costly', { recipe: proven({ costs: ['resets the admin password'] }) }, /waits for an owner click \(costs: resets the admin password\)/],
    ];
    for (const [name, opts, why] of cases) {
      const s = setup(t, opts);
      await s.updater.runDueWindowedUpdates(undefined, s.window);
      await s.updater.runDueWindowedUpdates(undefined, s.window);
      assert.equal(s.ups(), 0, name);
      assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n', name);
      assert.ok(s.db.getStack('s1')?.pendingUpdate, `${name}: the update stays pending`);
      const held = notes(s.db).filter((n) => n.startsWith('Auto-update of app waits:'));
      assert.equal(held.length, 1, `${name}: one note, not one per tick`);
      assert.match(held[0] ?? '', why, name);
    }
    // C02: the scheduler skips a protected stack before the recipe gate (guardStack auto-update/scheduler, refused and
    // logged once when the update arrived), so nothing runs and the recipe adds no note of its own.
    const p = setup(t, { recipe: proven({ costs: ['resets the admin password'] }), policy: 'warn', tags: ['blue-green', 'window:02-05', 'protected'] });
    p.db.updateStack('s1', { tier: 'auto-all' });
    assert.equal(await p.updater.runDueWindowedUpdates(undefined, p.window), 0);
    assert.equal(p.ups(), 0, 'protected');
    assert.ok(p.db.getStack('s1')?.pendingUpdate, 'protected: the update stays pending');
    assert.equal(p.proofs(), 0, 'protected: live was not even read');
    // 0.3.1: on auto-minor a small update gets past that guard; a recipe with a cost still waits for the owner, also under warn.
    const m = setup(t, { recipe: proven({ costs: ['resets the admin password'] }), policy: 'warn', tags: ['window:02-05', 'protected'] });
    await m.updater.runDueWindowedUpdates(undefined, m.window);
    assert.equal(m.ups(), 0, 'protected on auto-minor');
    assert.ok(notes(m.db).some((n) => /waits for an owner click \(protected stack, costs: resets the admin password\)/.test(n)), notes(m.db).join('\n'));
  });

  it('no recipe for the stack: the update runs as before and live is never read', async (t) => {
    const s = setup(t, { recipe: { ...proven(), stack: 'other' } });
    assert.equal(await s.updater.runDueWindowedUpdates(undefined, s.window), 1);
    assert.equal(s.ups(), 1);
    assert.equal(s.proofs(), 0);
    assert.equal(fs.readFileSync(s.conf, 'utf8'), 'mode = old\n');
  });
});

