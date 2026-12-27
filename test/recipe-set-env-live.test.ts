import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import YAML from 'yaml';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk, setServiceEnv } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { ContainerShape, ServiceShapes } from '../src/server/redeploy-guard.js';
import { composeHash, type Recipe, RecipeStore, type RecipeStep } from '../src/server/rehearsal/recipe.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R31: a recipe's set-env step on the live stack, through the updater (the path a window or a click takes).
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const HASH = composeHash('services: {}\n');
const HEAD = ['services:', '  app:', '    image: example/app:1.0.0', '    restart: unless-stopped # as it was'];
const MAP = [...HEAD, '    environment:', '      KEEP: "1" # stays', '      FLAG: old', '  db:', '    image: example/db:1'].join('\n');
const LIST = [...HEAD, '    environment:', '      - KEEP=1', '      - FLAG=old', ''].join('\n');
const setEnv = (value = 'new', service = 'app', name = 'FLAG'): RecipeStep => ({ type: 'set-env', service, name, value });

function setup(t: TestContext, yaml: string, steps: RecipeStep[], opts: { execFails?: boolean; shapes?: [string[], string[]]; files?: Record<string, string> } = {}) {
  const dir = tmpDir(t, 'qr31-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 's1', yaml);
  for (const [rel, text] of Object.entries(opts.files ?? {})) fs.writeFileSync(path.join(path.dirname(composePath), rel), text);
  const before = fs.readFileSync(composePath);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1.0.0', imageId: `sha256:${'e'.repeat(64)}`, currentTag: '1.0.0', exitCode: 0, startedAt: new Date().toISOString(), composeFile: composePath })]);
  db.updateStack('s1', {
    tier: 'auto-minor',
    tags: ['blue-green', 'window:02-05'],
    startupGraceSec: 1,
    pendingUpdate: { serviceName: 'app', containerName: 's1-app-1', currentTag: '1.0.0', newTag: '1.0.1', digest: NEW, semverDiff: 'patch', watcher: 'wud', detectedAt: new Date().toISOString() },
  });
  /** The compose file as each `up` found it. */
  const atUp: string[] = [];
  const shape = (envNames: string[]): ServiceShapes => {
    const s: ContainerShape = { image: 'example/app', mounts: [], ports: [], envNames, imageEnvNames: [], networks: [], security: [], limits: {} };
    return new Map([['1', s]]);
  };
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    serviceShape: async () => (opts.shapes ? shape(opts.shapes[atUp.length ? 1 : 0]) : new Map()),
    pullImage: async () => 'pulled',
    composeUp: async () => {
      atUp.push(fs.readFileSync(composePath, 'utf8'));
      return 'up';
    },
    listContainers: async () => db.getStack('s1')!.containers,
    execInContainer: async () => {
      if (opts.execFails) throw Object.assign(new Error('exit 3'), { code: 3, stdout: '', stderr: 'refused' });
      return { stdout: 'done\n', stderr: '' };
    },
  });
  const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
  const mem = new DatabaseSync(':memory:');
  mem.exec('CREATE TABLE recipes (id TEXT PRIMARY KEY, stack TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL)');
  const store = new RecipeStore(mem);
  const recipe: Recipe = { v: 1, stack: 's1', steps: [{ type: 'set-image', service: 'app', digest: NEW }, ...steps], costs: [], provenAgainst: { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: new Date().toISOString() } };
  store.save(recipe);
  updater.useRecipes({ store, liveProof: async () => ({ oldDigest: `example/app@${OLD}`, composeHash: HASH }), policy: () => 'wait' });
  const go = () => updater.runDueWindowedUpdates(undefined, new Date(2026, 11, 8, 3, 0, 0));
  const env = (): unknown => (YAML.parse(fs.readFileSync(composePath, 'utf8')) as { services: { app: { environment?: unknown } } }).services.app.environment;
  const notes = () => db.listWorkLogs().map((w) => `${w.summary}\n${w.details ?? ''}`).join('\n---\n');
  const baks = () => fs.readdirSync(path.dirname(composePath)).filter((f) => f.endsWith('.bak'));
  const file = (rel: string): string => fs.readFileSync(path.join(path.dirname(composePath), rel), 'utf8');
  return { db, composePath, before, atUp, go, env, notes, baks, file };
}

describe('R31: set-env on the live stack', () => {
  it('map form: the variable is set in the service environment before the recreate, the rest of the file kept', async (t) => {
    const s = setup(t, MAP, [setEnv()]);
    await s.go();
    assert.equal(s.atUp.length, 1, s.notes());
    assert.deepEqual(YAML.parse(s.atUp[0] ?? '').services.app.environment, { KEEP: '1', FLAG: 'new' });
    assert.deepEqual(s.env(), { KEEP: '1', FLAG: 'new' });
    const text = fs.readFileSync(s.composePath, 'utf8');
    assert.match(text, /image: example\/app:1\.0\.1\n    restart: unless-stopped # as it was\n/);
    assert.match(text, /KEEP: "1" # stays/);
    assert.match(text, /image: example\/db:1/);
  });

  it('list form: an entry of that name is replaced in place', async (t) => {
    const s = setup(t, LIST, [setEnv()]);
    await s.go();
    assert.deepEqual(s.env(), ['KEEP=1', 'FLAG=new'], s.notes());
  });

  it('list form: a variable the list does not have is added', async (t) => {
    const s = setup(t, LIST, [setEnv('1', 'app', 'NEW_FLAG')]);
    await s.go();
    assert.deepEqual(s.env(), ['KEEP=1', 'FLAG=old', 'NEW_FLAG=1'], s.notes());
  });

  it('a service with no environment gets one', async (t) => {
    const s = setup(t, HEAD.join('\n'), [setEnv()]);
    await s.go();
    assert.deepEqual(s.env(), { FLAG: 'new' }, s.notes());
  });

  it('a $ in the value is written as $$, so Compose passes it on as written', async (t) => {
    const s = setup(t, MAP, [setEnv('pa$$w${HOME}rd')]);
    await s.go();
    assert.deepEqual(s.env(), { KEEP: '1', FLAG: 'pa$$$$w$${HOME}rd' }, s.notes());
  });

  it('a kept update leaves no backup file behind', async (t) => {
    const s = setup(t, MAP, [setEnv()]);
    await s.go();
    assert.equal(s.atUp.length, 1, s.notes());
    assert.deepEqual(s.baks(), []);
    assert.equal(s.db.getStack('s1')?.pendingUpdate, null);
  });

  it('a failed update restores the compose file byte for byte and leaves no backup file', async (t) => {
    const s = setup(t, MAP, [setEnv(), { type: 'exec', service: 'app', cmd: ['migrate'] }], { execFails: true });
    await s.go();
    assert.match(s.atUp[0] ?? '', /FLAG: new/, 'the env edit was on disk for the recreate');
    assert.match(s.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '', /Recipe failed, update rolled back: step 3 exec on app: exited 3/);
    assert.ok(fs.readFileSync(s.composePath).equals(s.before), fs.readFileSync(s.composePath, 'utf8'));
    assert.deepEqual(s.baks(), []);
  });

  it('a variable the recipe set is not drift: the recreate is kept', async (t) => {
    const s = setup(t, MAP, [setEnv('1', 'app', 'NEW_FLAG')], { shapes: [['KEEP', 'FLAG'], ['KEEP', 'FLAG', 'NEW_FLAG']] });
    await s.go();
    assert.equal(s.atUp.length, 1, s.notes());
    assert.equal(s.db.getStack('s1')?.pendingUpdate, null, s.notes());
    assert.deepEqual(s.env(), { KEEP: '1', FLAG: 'old', NEW_FLAG: '1' });
  });

  it('a variable the recipe did not set is still drift: rolled back, the compose file as it was', async (t) => {
    const s = setup(t, MAP, [setEnv('1', 'app', 'NEW_FLAG')], { shapes: [['KEEP', 'FLAG'], ['KEEP', 'FLAG', 'NEW_FLAG', 'SURPRISE']] });
    await s.go();
    assert.match(s.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '', /changed settings the update did not ask for: envNames: \+ SURPRISE\b/, s.notes());
    assert.ok(fs.readFileSync(s.composePath).equals(s.before));
  });

  it('set-env on a service other than the updated one holds the update: live recreates only the updated service', async (t) => {
    const s = setup(t, MAP, [setEnv('new', 'db')]);
    await s.go();
    assert.equal(s.atUp.length, 0);
    assert.match(s.notes(), /Auto-update of app waits:.*step 2 set-env: only the updated service's environment can be set on the live stack/s);
    assert.ok(fs.readFileSync(s.composePath).equals(s.before));
  });
});

// Review round 1: recipe file edits on live share the tag edit's backups (one original per file), and set-env's limits.
const TAGGED = ['services:', '  app:', '    image: example/app:${TAG}', '    environment:', '      FLAG: ${FLAG}', ''].join('\n');
const DOTENV = 'TAG=1.0.0\nFLAG=old\n';
const line = (file: string, from: string, to: string): RecipeStep => ({ type: 'edit-config-line', file, old: from, new: to });
const migrate: RecipeStep = { type: 'exec', service: 'app', cmd: ['migrate'] };

describe('R31/R32 review round 1: recipe file edits on the live stack', () => {
  it('the tag is in .env and the recipe edits .env too: a failed update puts .env back byte for byte', async (t) => {
    const s = setup(t, TAGGED, [line('.env', 'FLAG=old', 'FLAG=new'), migrate], { execFails: true, files: { '.env': DOTENV } });
    await s.go();
    assert.match(s.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '', /Recipe failed, update rolled back: step 3 exec on app: exited 3/, s.notes());
    assert.equal(s.file('.env'), DOTENV);
    assert.match(s.notes(), /recipe edits undone: \.env/);
  });

  it('a kept update whose recipe edited .env leaves no backup copy of it in the stack folder', async (t) => {
    const s = setup(t, TAGGED, [line('.env', 'FLAG=old', 'FLAG=new')], { files: { '.env': DOTENV } });
    await s.go();
    assert.equal(s.file('.env'), 'TAG=1.0.1\nFLAG=new\n', s.notes());
    assert.deepEqual(s.baks(), []);
  });

  it('a rolled back update whose recipe edited a file leaves no backup copy of it', async (t) => {
    const s = setup(t, MAP, [line('app.env', 'FLAG=old', 'FLAG=new'), migrate], { execFails: true, files: { 'app.env': 'FLAG=old\n' } });
    await s.go();
    assert.equal(s.file('app.env'), 'FLAG=old\n', s.notes());
    assert.match(s.notes(), /recipe edits undone: app\.env/);
    assert.deepEqual(s.baks(), []);
  });

  it('a recipe edit of the compose file followed by set-env: a failed update restores the file byte for byte', async (t) => {
    const s = setup(t, TAGGED, [line('docker-compose.yml', '      FLAG: ${FLAG}', '      FLAG: ${FLAG} # edited'), setEnv('1', 'app', 'OTHER'), migrate], { execFails: true, files: { '.env': DOTENV } });
    await s.go();
    assert.match(s.atUp[0] ?? '', /# edited\n\s+OTHER:/, s.notes());
    assert.ok(fs.readFileSync(s.composePath).equals(s.before), fs.readFileSync(s.composePath, 'utf8'));
    assert.deepEqual(s.baks(), []);
  });

  it('a variable named in an edit of a file that is neither .env nor an env_file of the service is still drift', async (t) => {
    const s = setup(t, MAP, [line('app.conf', 'NEW_FLAG=0', 'NEW_FLAG=1')], { shapes: [['KEEP', 'FLAG'], ['KEEP', 'FLAG', 'NEW_FLAG']], files: { 'app.conf': 'NEW_FLAG=0\n' } });
    await s.go();
    assert.match(s.db.getStack('s1')?.failedUpdates?.[0]?.message ?? '', /changed settings the update did not ask for: envNames: \+ NEW_FLAG\b/, s.notes());
  });

  it('a variable named in an edit of an env_file of the service is not drift', async (t) => {
    const yaml = [...HEAD, '    env_file:', '      - app.env', ''].join('\n');
    const s = setup(t, yaml, [line('app.env', 'NEW_FLAG=0', 'NEW_FLAG=1')], { shapes: [['KEEP'], ['KEEP', 'NEW_FLAG']], files: { 'app.env': 'NEW_FLAG=0\n' } });
    await s.go();
    assert.equal(s.db.getStack('s1')?.pendingUpdate, null, s.notes());
    assert.equal(s.file('app.env'), 'NEW_FLAG=1\n');
  });
});

describe('R31 review round 1: set-env writes only an environment it can change alone', () => {
  const write = (t: TestContext, yaml: string) => {
    const file = path.join(tmpDir(t, 'qr31e-'), 'docker-compose.yml');
    fs.writeFileSync(file, yaml);
    const edit = { backups: [] as { file: string; backupPath: string }[] };
    return { file, edit, set: () => setServiceEnv(file, 'app', 'FLAG', 'new', edit) };
  };
  const SHARED = /the environment of app in docker-compose\.yml comes through a YAML anchor or merge \(<<\): set-env there would drop the merged variables or change other services/;

  it('list form with the same name twice: the last entry is replaced, the one Compose uses', async (t) => {
    const s = write(t, 'services:\n  app:\n    image: a:1\n    environment:\n      - FLAG=a\n      - KEEP=1\n      - FLAG=b\n');
    await s.set();
    assert.deepEqual(YAML.parse(fs.readFileSync(s.file, 'utf8')).services.app.environment, ['FLAG=a', 'KEEP=1', 'FLAG=new']);
  });

  it('an empty environment key is treated as no environment: the map is created', async (t) => {
    const s = write(t, 'services:\n  app:\n    image: a:1\n    environment:\n    restart: always\n');
    await s.set();
    assert.deepEqual(YAML.parse(fs.readFileSync(s.file, 'utf8')).services.app, { image: 'a:1', environment: { FLAG: 'new' }, restart: 'always' });
  });

  it('an environment that comes through a << merge is refused before writing: adding one would drop the merged variables', async (t) => {
    const yaml = 'x-base: &base\n  environment:\n    BASE: "1"\nservices:\n  app:\n    <<: *base\n    image: a:1\n';
    const s = write(t, yaml);
    await assert.rejects(s.set(), SHARED);
    assert.equal(fs.readFileSync(s.file, 'utf8'), yaml);
    assert.deepEqual(s.edit.backups, []);
  });

  it('an environment other services share through an anchor is refused before writing', async (t) => {
    const yaml = 'services:\n  app:\n    image: a:1\n    environment: &env\n      BASE: "1"\n  db:\n    image: d:1\n    environment: *env\n';
    const s = write(t, yaml);
    await assert.rejects(s.set(), SHARED);
    assert.equal(fs.readFileSync(s.file, 'utf8'), yaml);
  });

  it('an environment that is an alias of another one is refused before writing', async (t) => {
    const yaml = 'x-env: &env\n  BASE: "1"\nservices:\n  app:\n    image: a:1\n    environment: *env\n';
    const s = write(t, yaml);
    await assert.rejects(s.set(), SHARED);
    assert.equal(fs.readFileSync(s.file, 'utf8'), yaml);
  });
});
