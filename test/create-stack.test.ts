import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import YAMLLib from 'yaml';
import { type ComposeTarget, composeArgs, stackComposeTarget } from '../src/server/compose-args.js';
import { createStackOnDisk, discardCreatedStack, StackExistsError } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { type ComposeConfigResult, type DockerApi, DockerClient, type DockerResourceOwner, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { FakeDocker, resolveComposeImages } from './helpers/fake-docker.js';
import { containerShape, type ServiceShapes } from '../src/server/redeploy-guard.js';
import type { BackupRecord, ContainerRecord } from '../src/shared/types.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-create-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Every file under dir with its bytes, so "untouched" is checked byte for byte. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    const p = path.join(dir, f);
    out[f] = fs.statSync(p).isDirectory() ? '<dir>' : fs.readFileSync(p).toString('base64');
  }
  return out;
}

/** A stacks folder with an existing app (compose.yaml + data/x), an .env-only folder, and a sibling stack. */
function stacksFixture(): string {
  const stacksDir = fs.mkdtempSync(path.join(root, 'stacks-'));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(stacksDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(stacksDir, rel), text);
  };
  write('immich/compose.yaml', 'services:\n  server:\n    image: immich:1\n');
  write('immich/data/x', 'precious');
  write('envonly/.env', 'DB_PASSWORD=keep-me\n');
  write('sibling/docker-compose.yml', 'services:\n  web:\n    image: busybox\n');
  return stacksDir;
}

/** A container record that only carries the Compose project label (all listContainers' callers here read). */
function projectContainer(project: string): ContainerRecord {
  return {
    id: `id-${project}`, name: `${project}-web-1`, stackName: project, serviceName: 'web', image: 'busybox', currentTag: 'latest',
    state: 'exited', health: 'none', exitCode: 0, diagnosis: null, startedAt: null, composeFile: null, ports: [], mounts: [],
    envHints: {}, labels: { 'com.docker.compose.project': project }, lastSeenAt: '2026-01-01T00:00:00Z',
  };
}

/**
 * Strict fake Docker: lists the given containers, validates with `validate`, records any `compose up`.
 * Every other Docker call throws, so a create that reaches anything else fails the test.
 */
function fakeDocker(
  opts: {
    containers?: ContainerRecord[];
    volumes?: Array<string | DockerResourceOwner>;
    networks?: DockerResourceOwner[];
    validate?: DockerApi['composeConfigValidate'];
  } = {},
): FakeDocker {
  return new FakeDocker({
    listContainers: async () => opts.containers ?? [],
    listVolumes: async () => (opts.volumes ?? []).map((v) => (typeof v === 'string' ? { name: v, project: '' } : v)),
    listNetworks: async () => opts.networks ?? [],
    composeConfigValidate: opts.validate ?? (async () => ({ ok: false, error: 'service "web" has neither an image nor a build context' })),
    composeUp: async () => 'up',
  });
}

async function appFor<D extends DockerApi = FakeDocker>(stacksDir: string, given?: D) {
  const docker = given ?? fakeDocker();
  const dir = fs.mkdtempSync(path.join(root, 'data-'));
  const cfg: RuntimeConfig = {
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    stacksDir,
    backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'),
    publicUrl: 'http://127.0.0.1:1',
    trustProxyHeader: '',
    dbPath: path.join(dir, 'quietus.db'),
  };
  const db = new QuietusDB(cfg.dbPath, cfg.trustProxyHeader);
  db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  db.updateSettings({ operatorApiEnabled: true });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const { app } = createApp({ cfg, db, docker, backups, updater, events, locks: new OperationLockManager(), idempotency: new IdempotencyCache(), worker, monitor });
  const session = `quietus_session=${db.createSession('admin')}`;
  const { rawKey } = db.createOperatorApiKey({ name: 'r01', scope: 'lifecycle-ops', allowEnvAccess: true });
  const post = (url: string, auth: Record<string, string>, body: unknown) =>
    app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) });
  return {
    docker,
    db,
    monitor,
    worker,
    post: (url: string, body: unknown) => post(url, { Cookie: session }, body),
    agentPost: (token: string, body: unknown) => post('/api/agent/action', { Authorization: `Bearer ${token}` }, body),
    operatorPost: (url: string, body: unknown) => post(url, { Authorization: `Bearer ${rawKey}` }, body),
    routes: {
      'UI POST /api/stacks': (body: unknown) => post('/api/stacks', { Cookie: session }, body),
      'operator POST /api/v1/stacks': (body: unknown) => post('/api/v1/stacks', { Authorization: `Bearer ${rawKey}` }, body),
    },
  };
}

const YAML = 'services:\n  web:\n    image: busybox\n';

/**
 * `compose config` as Compose 2.40.3 resolves the project name (evidence r01-project-name-compose-2.40.3): `-p` wins,
 * then COMPOSE_PROJECT_NAME from the folder's .env, then the top-level `name:` with merge keys resolved, then the
 * folder. include:/extends: never supply it.
 */
async function composeLikeValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
  const file = target.composeFile ?? '';
  const dir = path.dirname(file);
  const doc: unknown = YAMLLib.parse(fs.readFileSync(file, 'utf8'), { merge: true });
  const top = (doc && typeof doc === 'object' ? doc : {}) as { name?: unknown; volumes?: unknown; networks?: unknown };
  const env = fs.existsSync(path.join(dir, '.env')) ? fs.readFileSync(path.join(dir, '.env'), 'utf8') : '';
  const fromEnv = /^\s*(?:export\s+)?COMPOSE_PROJECT_NAME\s*[=:]\s*['"]?([^'"\s]+)/m.exec(env)?.[1];
  const name = target.project ?? fromEnv ?? (typeof top.name === 'string' ? top.name : path.basename(dir));
  // Like `compose config --format json`: a top-level volume or network resolves to its name:, else <project>_<key>.
  const resolved = (section: unknown) =>
    Object.entries((section && typeof section === 'object' ? section : {}) as Record<string, { name?: unknown } | null>).map(([key, v]) =>
      typeof v?.name === 'string' ? v.name : `${name}_${key}`,
    );
  return { ok: true, name, volumes: resolved(top.volumes), networks: resolved(top.networks) };
}

/** The `-p` value of the composeUp call(s) the fake recorded. */
function upProjects(docker: FakeDocker): string[] {
  return docker.calls.filter((c) => c.method === 'composeUp').map((c) => composeArgs(c.args[0] as ComposeTarget)[1] ?? '');
}

describe('Creating a stack never touches an existing folder (R01)', () => {
  it('createStackOnDisk refuses an existing folder (compose + data, or only .env) and leaves it byte-identical', () => {
    const stacksDir = stacksFixture();
    const before = tree(stacksDir);
    assert.throws(() => createStackOnDisk(stacksDir, 'immich', YAML, 'NEW=1\n'), /already exists/);
    assert.throws(() => createStackOnDisk(stacksDir, 'envonly', YAML, 'DB_PASSWORD=overwritten\n'), /already exists/);
    assert.deepEqual(tree(stacksDir), before);
  });

  it('createStackOnDisk with YAML that does not parse writes nothing', () => {
    const stacksDir = stacksFixture();
    const before = tree(stacksDir);
    assert.throws(() => createStackOnDisk(stacksDir, 'fresh', 'services: [\n'), /Invalid Compose YAML/);
    assert.deepEqual(tree(stacksDir), before);
  });

  for (const route of ['UI POST /api/stacks', 'operator POST /api/v1/stacks'] as const) {
    it(`${route}: a taken name is 409 and both existing folders stay byte-identical`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const { routes, docker } = await appFor(stacksDir);
      for (const name of ['immich', 'envonly']) {
        const res = await routes[route]({ name, composeYaml: YAML, envText: 'DB_PASSWORD=overwritten\n', deploy: true });
        assert.equal(res.status, 409, `${name}: ${await res.text()}`);
      }
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
    });

    it(`${route}: a fresh name that fails compose validation leaves no folder and siblings untouched`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const { routes, docker } = await appFor(stacksDir);
      const res = await routes[route]({ name: 'fresh', composeYaml: YAML, envText: 'A=1\n', deploy: true });
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: string }).error, /Compose validation failed/);
      assert.equal(fs.existsSync(path.join(stacksDir, 'fresh')), false);
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
    });

    it(`${route}: compose config throwing (not just failing) leaves no folder, so a retry is not 409`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const docker = fakeDocker({ validate: async () => { throw new Error('docker socket gone'); } });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'fresh', composeYaml: YAML, deploy: true });
      assert.equal(res.status, 400, await res.text());
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
    });

    // P0: every spelling Compose folds onto the taken project `immich` (folder name lowercased, `.` dropped).
    for (const [label, name, yaml] of [
      ['Immich', 'Immich', YAML],
      ['imm.ich', 'imm.ich', YAML],
      ['immich.', 'immich.', YAML],
      ['YAML top-level name: immich', 'photos', `name: immich\n${YAML}`],
    ] as const) {
      it(`${route}: ${label} next to an existing immich is refused and nothing reaches Docker compose up`, async () => {
        const stacksDir = stacksFixture();
        const before = tree(stacksDir);
        const docker = fakeDocker({ validate: async () => ({ ok: true }) });
        const { routes } = await appFor(stacksDir, docker);
        const res = await routes[route]({ name, composeYaml: yaml, deploy: true });
        assert.ok(res.status === 400 || res.status === 409, `${name}: ${res.status} ${await res.text()}`);
        assert.deepEqual(tree(stacksDir), before);
        assert.equal(docker.called().includes('composeUp'), false);
      });
    }

    it(`${route}: a live Compose project with no folder under the stacks folder is 409`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const docker = fakeDocker({ containers: [projectContainer('elsewhere')], validate: async () => ({ ok: true }) });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'elsewhere', composeYaml: YAML, deploy: true });
      assert.equal(res.status, 409, await res.text());
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
    });

    it(`${route}: a dangling symlink with the name is 409 and stays a dangling symlink`, async () => {
      const stacksDir = stacksFixture();
      const target = path.join(root, `nowhere-${path.basename(stacksDir)}`);
      fs.symlinkSync(target, path.join(stacksDir, 'ghost'));
      const docker = fakeDocker({ validate: async () => ({ ok: true }) });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'ghost', composeYaml: YAML, deploy: true });
      assert.equal(res.status, 409, await res.text());
      assert.equal(fs.lstatSync(path.join(stacksDir, 'ghost')).isSymbolicLink(), true);
      assert.equal(fs.existsSync(target), false);
      assert.equal(docker.called().includes('composeUp'), false);
    });
  }

  // Second review: Compose takes the project name from places the folder check never sees.
  for (const route of ['UI POST /api/stacks', 'operator POST /api/v1/stacks'] as const) {
    for (const [label, name, yaml, env] of [
      ['.env COMPOSE_PROJECT_NAME=immich', 'foo', YAML, 'COMPOSE_PROJECT_NAME=immich\n'],
      ['.env COMPOSE_PROJECT_NAME: immich (colon form)', 'foo', YAML, 'A=1\nCOMPOSE_PROJECT_NAME: immich\n'],
      ['top-level merge key <<: {name: immich}', 'foo', `<<: {name: immich}\n${YAML}`, undefined],
      ['top-level merge of an anchor <<: *base', 'foo', `x-base: &base\n  name: immich\n<<: *base\n${YAML}`, undefined],
    ] as const) {
      it(`${route}: ${label} on a new stack is refused before anything is written or started`, async () => {
        const stacksDir = stacksFixture();
        const before = tree(stacksDir);
        const docker = fakeDocker({ validate: composeLikeValidate });
        const { routes } = await appFor(stacksDir, docker);
        const res = await routes[route]({ name, composeYaml: yaml, ...(env ? { envText: env } : {}), deploy: true });
        const resText = await res.text();
        assert.equal(res.status, 400, resText);
        assert.match((JSON.parse(resText) as { error: string }).error, env ? /COMPOSE_PROJECT_NAME/ : /top-level name/);
        assert.deepEqual(tree(stacksDir), before);
        assert.equal(docker.called().includes('composeUp'), false);
      });
    }

    for (const [label, yaml] of [
      ['include: of a file that sets name: immich', `include:\n  - other.yml\n${YAML}`],
      ['extends: from a file that sets name: immich', 'services:\n  web:\n    extends:\n      file: base.yml\n      service: web\n'],
    ] as const) {
      it(`${route}: ${label} does not supply the name: validated and brought up as -p foo`, async () => {
        const stacksDir = stacksFixture();
        const docker = fakeDocker({ validate: composeLikeValidate });
        const { routes } = await appFor(stacksDir, docker);
        const res = await routes[route]({ name: 'foo', composeYaml: yaml, deploy: true });
        assert.equal(res.status, 200, await res.text());
        const validated = docker.calls.filter((c) => c.method === 'composeConfigValidate').map((c) => composeArgs(c.args[0] as ComposeTarget)[1]);
        assert.deepEqual(validated, ['foo']);
        assert.deepEqual(upProjects(docker), ['foo']);
      });
    }

    it(`${route}: create validates and starts with -p <name> forced, so compose's own name choice cannot redirect it`, async () => {
      const stacksDir = stacksFixture();
      const docker = fakeDocker({ validate: composeLikeValidate });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'foo', composeYaml: YAML, deploy: true });
      assert.equal(res.status, 200, await res.text());
      const targets = docker.calls.filter((c) => c.method === 'composeConfigValidate' || c.method === 'composeUp').map((c) => c.args[0] as ComposeTarget);
      assert.deepEqual(targets.map((t) => t.project), ['foo', 'foo']);
    });

    it(`${route}: compose config reporting another project than the stack name is refused and the folder removed`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const docker = fakeDocker({ validate: async () => ({ ok: true, name: 'immich' }) });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'foo', composeYaml: YAML, deploy: true });
      const resText = await res.text();
      assert.equal(res.status, 400, resText);
      assert.match((JSON.parse(resText) as { error: string }).error, /resolved this stack as project "immich"/);
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
    });

    it(`${route}: a name whose <name>_* volumes still exist is 409 (old data would be picked up); a longer name is not`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const docker = fakeDocker({ volumes: ['fresh_db', 'fresher_data'], validate: composeLikeValidate });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'fresh', composeYaml: YAML, deploy: true });
      const resText = await res.text();
      assert.equal(res.status, 409, resText);
      assert.match((JSON.parse(resText) as { error: string }).error, /fresh_db/);
      assert.deepEqual(tree(stacksDir), before);
      assert.equal(docker.called().includes('composeUp'), false);
      const ok = await routes[route]({ name: 'fres', composeYaml: YAML, deploy: false });
      assert.equal(ok.status, 200, await ok.text());
    });

    it(`${route}: the qreh- prefix is reserved for rehearsal copies`, async () => {
      const stacksDir = stacksFixture();
      const before = tree(stacksDir);
      const docker = fakeDocker({ validate: composeLikeValidate });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'qreh-app', composeYaml: YAML, deploy: true });
      const resText = await res.text();
      assert.equal(res.status, 400, resText);
      assert.match((JSON.parse(resText) as { error: string }).error, /reserved/);
      assert.deepEqual(tree(stacksDir), before);
    });
  }

  it('P2: an existing stack whose .env later gains COMPOSE_PROJECT_NAME still targets -p <stackName> (deployed and never deployed)', () => {
    const stacksDir = stacksFixture();
    const composePath = createStackOnDisk(stacksDir, 'app', YAML);
    fs.writeFileSync(path.join(stacksDir, 'app', '.env'), 'COMPOSE_PROJECT_NAME=immich\n');
    const labels = {
      'com.docker.compose.project': 'app',
      'com.docker.compose.project.working_dir': path.join(stacksDir, 'app'),
      'com.docker.compose.project.config_files': composePath,
    };
    const deployed = { name: 'app', containers: [{ labels }] };
    assert.deepEqual(composeArgs(stackComposeTarget(stacksDir, deployed, composePath)).slice(0, 2), ['-p', 'app']);
    const never = { name: 'app', containers: [] };
    assert.deepEqual(composeArgs(stackComposeTarget(stacksDir, never, composePath)).slice(0, 2), ['-p', 'app']);
  });

  it('createStackOnDisk: a folder that appears between the check and mkdir (EEXIST) is StackExistsError and stays untouched', (t) => {
    const stacksDir = stacksFixture();
    const before = tree(stacksDir);
    t.mock.method(fs, 'existsSync', () => false);
    assert.throws(() => createStackOnDisk(stacksDir, 'immich', YAML, 'NEW=1\n'), StackExistsError);
    t.mock.restoreAll();
    assert.deepEqual(tree(stacksDir), before);
  });

  it('createStackOnDisk: a write that fails after mkdir removes the new folder, so a retry is not 409', (t) => {
    const stacksDir = stacksFixture();
    const before = tree(stacksDir);
    t.mock.method(fs, 'writeFileSync', () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    assert.throws(() => createStackOnDisk(stacksDir, 'fresh', YAML, 'A=1\n'), /ENOSPC/);
    t.mock.restoreAll();
    assert.deepEqual(tree(stacksDir), before);
    assert.ok(createStackOnDisk(stacksDir, 'fresh', YAML).endsWith('docker-compose.yml'));
  });
});

interface FakeProjectContainer {
  wd: string;
  volumes?: string[];
}

/**
 * A real DockerClient with the docker CLI and the Engine lookups faked: records each CLI call (`compose config`
 * answers `config`), lists `containers` per project and `volumes` with their owning project.
 */
class ProjectDocker extends DockerClient {
  calls: string[][] = [];
  constructor(
    protected readonly world: {
      containers?: Record<string, FakeProjectContainer[]>;
      volumes?: DockerResourceOwner[];
      config?: object;
      /** Make the Engine's volume or container list fail (P1-A). */
      fail?: 'volumes' | 'containers';
    } = {},
  ) {
    super('/nonexistent.sock', () => []);
    this.setStackLocks(UNLOCKED_FOR_TESTS);
  }
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push(args);
    return { stdout: args.includes('config') ? JSON.stringify(this.world.config ?? { services: {} }) : '', stderr: '' };
  }
  protected override async projectContainers(project: string) {
    if (this.world.fail === 'containers') throw new Error('GET /containers/json: socket hang up');
    return (this.world.containers?.[project] ?? []).map((c) => ({
      Labels: { 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': c.wd },
      Mounts: (c.volumes ?? []).map((Name) => ({ Type: 'volume', Name })),
    }));
  }
  override async listVolumes(): Promise<DockerResourceOwner[]> {
    if (this.world.fail === 'volumes') throw new Error('GET /volumes: socket hang up');
    return this.world.volumes ?? [];
  }
  override async listContainers(): Promise<ContainerRecord[]> {
    return [];
  }
  override async listNetworks(): Promise<DockerResourceOwner[]> {
    return [];
  }
  override async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    return composeLikeValidate(target);
  }
  /** The compose subcommands run, e.g. ['config', 'up']. */
  commands(): string[] {
    return this.calls.map((c) => c[c.indexOf('-f') + 2] ?? '');
  }
}

describe('r01b: a name: added after create, and volumes or networks of another project', () => {
  const immichDb: DockerResourceOwner = { name: 'immich_db', project: 'immich' };

  /** Stack `app` created without deploy, then its compose file replaced by `yaml`; the target lifecycle commands use. */
  function editedApp(yaml: string) {
    const stacksDir = stacksFixture();
    const composePath = createStackOnDisk(stacksDir, 'app', YAML);
    fs.writeFileSync(composePath, yaml);
    return { stacksDir, composePath, target: stackComposeTarget(stacksDir, { name: 'app', containers: [] }, composePath) };
  }

  it('a stack edited to name: immich while immich runs is refused before any compose command', async () => {
    const { stacksDir, target } = editedApp(`name: immich\n${YAML}`);
    const docker = new ProjectDocker({ containers: { immich: [{ wd: path.join(stacksDir, 'immich') }] } });
    await assert.rejects(docker.composeUp(target), (err: Error) => /name: immich/.test(err.message) && /containers started from/.test(err.message));
    assert.deepEqual(docker.calls, [], 'no compose command ran');
  });

  it('P2-1: immich is down (no containers, immich_db kept): a stack edited to name: immich is refused, nothing runs', async () => {
    const { target } = editedApp(`name: immich\n${YAML}`);
    const docker = new ProjectDocker({ volumes: [immichDb] });
    await assert.rejects(docker.composeUp(target), (err: Error) => /name: immich/.test(err.message) && /immich_db/.test(err.message));
    assert.deepEqual(docker.calls, [], 'no compose command ran');
  });

  it('P2-1: a deployed stack that gains a volume name: immich_db is refused before up (config only)', async () => {
    const stacksDir = stacksFixture();
    const composePath = createStackOnDisk(stacksDir, 'app', YAML);
    const dir = path.dirname(composePath);
    const labels = { 'com.docker.compose.project': 'app', 'com.docker.compose.project.working_dir': dir, 'com.docker.compose.project.config_files': composePath };
    const target = stackComposeTarget(stacksDir, { name: 'app', containers: [{ labels }] }, composePath);
    const docker = new ProjectDocker({
      containers: { app: [{ wd: dir }] },
      volumes: [immichDb],
      config: { name: 'app', services: {}, volumes: { db: { name: 'immich_db' } } },
    });
    await assert.rejects(docker.composeUp(target), (err: Error) => /volume immich_db of project immich/.test(err.message));
    assert.deepEqual(docker.commands(), ['config'], 'only compose config ran');
  });

  it('a stack redeploying onto its own volumes after its own down still starts (folder immich, name: immich, no containers)', async () => {
    const stacksDir = stacksFixture();
    const composePath = path.join(stacksDir, 'immich', 'compose.yaml');
    fs.writeFileSync(composePath, `name: immich\n${YAML}`);
    const target = stackComposeTarget(stacksDir, { name: 'immich', containers: [] }, composePath);
    const docker = new ProjectDocker({ volumes: [immichDb], config: { name: 'immich', services: {}, volumes: { db: { name: 'immich_db' } } } });
    await docker.composeUp(target);
    assert.deepEqual(docker.commands(), ['config', 'up']);
    assert.deepEqual(docker.calls[1]!.slice(0, 3), ['compose', '-p', 'immich']);
  });

  it('another project volume already mounted by this folder (accepted before), or confirmed at create, is not refused at up', async () => {
    const stacksDir = stacksFixture();
    const composePath = createStackOnDisk(stacksDir, 'app', YAML);
    const dir = path.dirname(composePath);
    const config = { name: 'app', services: {}, volumes: { db: { name: 'immich_db' } } };
    const labels = { 'com.docker.compose.project': 'app', 'com.docker.compose.project.working_dir': dir, 'com.docker.compose.project.config_files': composePath };
    const deployed = stackComposeTarget(stacksDir, { name: 'app', containers: [{ labels }] }, composePath);
    const mounted = new ProjectDocker({ containers: { app: [{ wd: dir, volumes: ['immich_db'] }] }, volumes: [immichDb], config });
    await mounted.composeUp(deployed);
    assert.deepEqual(mounted.commands(), ['config', 'up']);
    const confirmed = new ProjectDocker({ volumes: [immichDb], config });
    await assert.doesNotReject(confirmed.composeUp({ stackName: 'app', stacksDir, composeFile: composePath, project: 'app', confirmedVolumes: ['immich_db'] }));
    assert.deepEqual(confirmed.commands(), ['config', 'up']);
  });

  it('name: with no containers or volumes of that project, or only this folder containers, keeps the same -p args', async () => {
    const { stacksDir, composePath, target } = editedApp(`name: myapp\n${YAML}`);
    const fresh = new ProjectDocker();
    await fresh.composeDown(target);
    const own = new ProjectDocker({ containers: { myapp: [{ wd: path.join(stacksDir, 'app') }] }, volumes: [{ name: 'myapp_data', project: 'myapp' }] });
    await own.composeDown(target);
    const expected = ['compose', '-p', 'myapp', '--project-directory', path.join(stacksDir, 'app'), '-f', composePath, 'down', '--remove-orphans'];
    assert.deepEqual(fresh.calls, [expected]);
    assert.deepEqual(own.calls, [expected]);
  });

  it('discardCreatedStack leaves a .env it did not write', () => {
    const stacksDir = stacksFixture();
    const dir = path.join(stacksDir, 'app');
    fs.mkdirSync(dir);
    const composePath = path.join(dir, 'docker-compose.yml');
    fs.writeFileSync(composePath, YAML);
    fs.writeFileSync(path.join(dir, '.env'), 'KEEP=1\n');
    discardCreatedStack(composePath, false);
    assert.equal(fs.existsSync(composePath), false);
    assert.equal(fs.existsSync(path.join(dir, '.env')), true, 'the .env it did not write was removed');
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'KEEP=1\n');
  });

  const immichVolume: DockerResourceOwner = { name: 'immich_model-cache', project: 'immich' };
  const traefikNet: DockerResourceOwner = { name: 'traefik_web', project: 'traefik' };
  const volumeCases: Array<[string, string]> = [
    ['a named volume of another project', `${YAML}    volumes: [cache:/cache]\nvolumes:\n  cache:\n    name: immich_model-cache\n`],
    ['a named external volume of another project', `${YAML}    volumes: [cache:/cache]\nvolumes:\n  cache:\n    name: immich_model-cache\n    external: true\n`],
  ];
  for (const route of ['UI POST /api/stacks', 'operator POST /api/v1/stacks'] as const) {
    for (const [label, yaml] of volumeCases) {
      it(`${route}: ${label} is 409 (code foreign-volumes, the names) with nothing written; confirmVolumes with exactly those creates and starts it`, async () => {
        const stacksDir = stacksFixture();
        const before = tree(stacksDir);
        const docker = fakeDocker({ volumes: [immichVolume], validate: composeLikeValidate });
        const { routes, db } = await appFor(stacksDir, docker);
        const res = await routes[route]({ name: 'app', composeYaml: yaml, envText: 'A=1\n', deploy: true });
        const body = JSON.parse(await res.text()) as { error: string; code?: string; volumes?: string[] };
        assert.equal(res.status, 409, body.error);
        assert.equal(body.code, 'foreign-volumes');
        assert.deepEqual(body.volumes, ['immich_model-cache']);
        assert.match(body.error, /the volume immich_model-cache, which belongs to immich/);
        assert.deepEqual(tree(stacksDir), before);
        // P3-E: a confirmation for another list is refused again, nothing written.
        const wrong = await routes[route]({ name: 'app', composeYaml: yaml, deploy: true, confirmVolumes: ['immich_other'] });
        assert.equal(wrong.status, 409, 'a confirmation that does not name exactly the refused volumes');
        assert.deepEqual(tree(stacksDir), before);
        assert.equal(docker.called().includes('composeUp'), false);
        const ok = await routes[route]({ name: 'app', composeYaml: yaml, deploy: true, confirmVolumes: ['immich_model-cache'] });
        assert.equal(ok.status, 200, await ok.text());
        const up = docker.calls.filter((c) => c.method === 'composeUp').map((c) => c.args[0] as ComposeTarget);
        assert.equal(up.length, 1);
        assert.deepEqual(up[0]!.confirmedVolumes, ['immich_model-cache'], 'the confirmation reaches compose up');
        assert.deepEqual(db.getStack('app')?.confirmedForeignVolumes, ['immich_model-cache'], 'and is stored on the stack');
      });
    }
    it(`${route}: an external network of another project is created and started, with a warning`, async () => {
      const stacksDir = stacksFixture();
      const yaml = `${YAML}    networks: [net]\nnetworks:\n  net:\n    name: traefik_web\n    external: true\n`;
      const docker = fakeDocker({ networks: [traefikNet, { name: 'Proxy', project: '' }], validate: composeLikeValidate });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'app', composeYaml: yaml, deploy: true });
      const body = JSON.parse(await res.text()) as { error?: string; warnings?: string[] };
      assert.equal(res.status, 200, body.error);
      assert.deepEqual(body.warnings, ['This stack joins the network traefik_web, which belongs to traefik.']);
      assert.equal(docker.called().includes('composeUp'), true);
    });
    it(`${route}: a volume or network with no owning project is neither refused nor warned about`, async () => {
      const stacksDir = stacksFixture();
      const yaml = `${YAML}    volumes: [cache:/cache]\n    networks: [p]\nvolumes:\n  cache:\n    name: loose-cache\nnetworks:\n  p:\n    name: Proxy\n    external: true\n`;
      const docker = fakeDocker({ volumes: [{ name: 'loose-cache', project: '' }], networks: [{ name: 'Proxy', project: '' }], validate: composeLikeValidate });
      const { routes } = await appFor(stacksDir, docker);
      const res = await routes[route]({ name: 'app', composeYaml: yaml, deploy: false });
      const body = JSON.parse(await res.text()) as { error?: string; warnings?: string[] };
      assert.equal(res.status, 200, body.error);
      assert.deepEqual(body.warnings, []);
    });
  }
});

describe('r01b round 3: the foreign-volume confirmation is stored; a failed pre-start lookup never reads as "up ran"', () => {
  const immichDb: DockerResourceOwner = { name: 'immich_db', project: 'immich' };
  const sharedYaml = `${YAML}    volumes: [db:/data]\nvolumes:\n  db:\n    name: immich_db\n`;
  const config = (name: string) => ({ name, services: {}, volumes: { db: { name: 'immich_db' } } });

  /** ProjectDocker an update can run on: pulls work, the service mounts immich_db, and the next `up` can fail once. */
  class UpdateDocker extends ProjectDocker {
    failNextUp = false;
    override async pullImage(): Promise<string> {
      return 'pulled';
    }
    /** R30: the updater reads the pulled tag before the pull; no such local image here. */
    override async imageId(): Promise<string | null> {
      return null;
    }
    override async serviceShape(): Promise<ServiceShapes> {
      return new Map([['1', containerShape({ Config: { Image: 'busybox:1' }, Mounts: [{ Type: 'volume', Name: 'immich_db', Destination: '/data' }] })]]);
    }
    /** The fixture's `config` is static (no services); the tag-edit check reads the files the way Compose would. */
    override async composeServiceImages(target: ComposeTarget): Promise<Record<string, string>> {
      return resolveComposeImages(target);
    }
    protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
      if (this.failNextUp && args.includes('up')) {
        this.failNextUp = false;
        this.calls.push(args);
        this.world.containers = {}; // the failed recreate removed the only container that mounted the volume
        throw new Error('container exited 1');
      }
      return super.runDocker(args);
    }
  }

  /** Stack `app` (one running container, service web) with an updater whose backups are recorded. */
  function updateFixture(makeDocker: (wd: string) => UpdateDocker, confirmed: string[] = []) {
    const dir = fs.mkdtempSync(path.join(root, 'upd-'));
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: busybox:1\n');
    const docker = makeDocker(path.dirname(composePath));
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([{ ...projectContainer('app'), state: 'running', composeFile: composePath }]);
    db.confirmForeignVolumes('app', confirmed);
    const stack = db.updateStack('app', { startupGraceSec: 1 })!;
    const restores: string[] = [];
    class RecordedBackups extends BackupManager {
      override async createBackup(): Promise<BackupRecord | null> {
        return { id: 'b1', stackName: 'app', driver: 'none', backend: 'zstd', fromTag: 'latest', location: '', sizeBytes: 0, createdAt: '', verified: true };
      }
      override async restoreBackup(_s: unknown, id: string): Promise<void> {
        restores.push(id);
      }
    }
    const updater = new StackUpdater(db, docker, new RecordedBackups(db, docker, path.join(dir, 'backups')), stacksDir);
    return { docker, db, stack, restores, updater, composePath };
  }

  for (const fail of ['volumes', 'containers'] as const) {
    it(`P1-A: during an update, the ${fail} list failing refuses the start: no backup restored over the live container, no up`, async () => {
      const f = updateFixture((wd) => new UpdateDocker({ containers: { app: [{ wd, volumes: ['immich_db'] }] }, volumes: [immichDb], config: config('app'), fail }));
      const res = await f.updater.executeUpdate(f.stack, 'web', '2');
      assert.equal(res.ok, false);
      assert.deepEqual(f.restores, [], 'restoreBackup must not run: the container was never recreated');
      assert.match(res.message, new RegExp(`^Refusing to start app: could not list ${fail}: `));
      assert.equal(f.docker.commands().includes('up'), false, 'no up ran');
      assert.ok(f.db.listWorkLogs().some((w) => /refused before the container was touched/.test(w.summary)));
      assert.match(fs.readFileSync(f.composePath, 'utf8'), /image: busybox:1/);
    });
  }

  it('P1-B: confirmed at create, then Down: Up from the UI, and composeUp of the stored stack, start it', async () => {
    const stacksDir = stacksFixture();
    const docker = new ProjectDocker({ volumes: [immichDb], config: config('app') });
    const { routes, db, post } = await appFor(stacksDir, docker);
    const created = await routes['UI POST /api/stacks']({ name: 'app', composeYaml: sharedYaml, deploy: false, confirmVolumes: ['immich_db'] });
    const { composePath } = JSON.parse(await created.text()) as { composePath: string };
    assert.equal(created.status, 200);
    assert.equal((await post('/api/stacks/app/lifecycle/down', {})).status, 200);
    const up = await post('/api/stacks/app/lifecycle/up', {});
    assert.equal(up.status, 200, await up.text());
    await docker.composeUp(stackComposeTarget(stacksDir, db.getStack('app')!, composePath));
    assert.deepEqual(docker.commands().filter((c) => c === 'up').length, 2);
  });

  /** A stack Quietus never created (`shared`, on disk) whose file uses immich_db; it is down (no containers). */
  async function discovered() {
    const stacksDir = stacksFixture();
    fs.mkdirSync(path.join(stacksDir, 'shared'));
    fs.writeFileSync(path.join(stacksDir, 'shared', 'compose.yaml'), sharedYaml);
    const docker = new ProjectDocker({ volumes: [immichDb], config: config('shared') });
    const ctx = await appFor(stacksDir, docker);
    await ctx.monitor.syncAndCheck();
    return { ...ctx, docker };
  }

  it('P1-B, P3-E: a discovered stack sharing a volume, downed: UI Up is 409 with the names; exactly those confirm and are remembered', async () => {
    const { docker, db, post } = await discovered();
    const refused = await post('/api/stacks/shared/lifecycle/up', {});
    const body = JSON.parse(await refused.text()) as { error: string; code?: string; volumes?: string[] };
    assert.equal(refused.status, 409, body.error);
    assert.equal(body.code, 'foreign-volumes');
    assert.deepEqual(body.volumes, ['immich_db']);
    assert.match(body.error, /an operator has to confirm this once in the Quietus UI \(Stacks, then Up or Clean orphans\)/);
    assert.equal((await post('/api/stacks/shared/lifecycle/up', { confirmVolumes: ['immich_db', 'other_db'] })).status, 409, 'another list');
    assert.equal(docker.commands().includes('up'), false);
    const ok = await post('/api/stacks/shared/lifecycle/up', { confirmVolumes: ['immich_db'] });
    assert.equal(ok.status, 200, await ok.text());
    assert.deepEqual(db.getStack('shared')?.confirmedForeignVolumes, ['immich_db']);
    assert.equal((await post('/api/stacks/shared/lifecycle/up', {})).status, 200, 'remembered: no second confirm');
  });

  it('P1-B: the agent API gets the refusal text and cannot confirm', async () => {
    const { docker, db, worker, agentPost } = await discovered();
    db.updateStack('shared', { apiTier: 'L2' });
    const token = 'agent-token-r01b';
    Reflect.set(worker, 'activeToken', { token, stackName: 'shared', queueId: 'q1' });
    const res = await agentPost(token, { stack: 'shared', action: 'compose.up', params: { confirmVolumes: ['immich_db'] } });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.match(text, /an operator has to confirm this once in the Quietus UI \(Stacks, then Up or Clean orphans\)/);
    assert.deepEqual(db.getStack('shared')?.confirmedForeignVolumes, []);
    assert.equal(docker.commands().includes('up'), false);
  });

  for (const [label, confirmed] of [
    ['confirmed', ['immich_db']],
    ['not confirmed, mounted by our container before the update', []],
  ] as const) {
    it(`P2-C: a recreate fails and removes the only container mounting another project's volume (${label}): the rollback up starts`, async () => {
      const f = updateFixture((wd) => {
        const d = new UpdateDocker({ containers: { app: [{ wd, volumes: ['immich_db'] }] }, volumes: [immichDb], config: config('app') });
        d.failNextUp = true;
        return d;
      }, [...confirmed]);
      const res = await f.updater.executeUpdate(f.stack, 'web', '2');
      assert.equal(res.ok, false);
      assert.equal(f.docker.commands().filter((c) => c === 'up').length, 2, `the rollback up ran: ${res.message}`);
      assert.equal(res.rolledBack, true, res.message);
      assert.deepEqual(f.restores, ['b1']);
    });
  }

  it('r01b carried P2: UI Up stores only names a refusal listed, never others sent with the request', async () => {
    const stacksDir = stacksFixture();
    fs.mkdirSync(path.join(stacksDir, 'plain'));
    fs.writeFileSync(path.join(stacksDir, 'plain', 'compose.yaml'), YAML);
    const docker = new ProjectDocker({ volumes: [immichDb, { name: 'vaultwarden_data', project: 'vaultwarden' }], config: { name: 'plain', services: {} } });
    const { db, monitor, post } = await appFor(stacksDir, docker);
    await monitor.syncAndCheck();
    const up = await post('/api/stacks/plain/lifecycle/up', { confirmVolumes: ['vaultwarden_data'] });
    assert.equal(up.status, 200, await up.text());
    assert.deepEqual(db.getStack('plain')?.confirmedForeignVolumes, [], 'a name no refusal listed was stored');
  });

  for (const route of ['UI POST /api/stacks', 'operator POST /api/v1/stacks'] as const) {
    it(`r01b carried P3: ${route} replaces the confirmations a surviving row of an old stack of that name had`, async () => {
      const stacksDir = stacksFixture();
      const { routes, db } = await appFor(stacksDir, new ProjectDocker({ volumes: [immichDb], config: config('app') }));
      db.confirmForeignVolumes('app', ['old_db']);
      db.confirmForeignVolumes('app2', ['old_db']);
      assert.equal((await routes[route]({ name: 'app', composeYaml: YAML, deploy: false })).status, 200);
      assert.deepEqual(db.getStack('app')?.confirmedForeignVolumes, [], 'none confirmed at create');
      const res = await routes[route]({ name: 'app2', composeYaml: sharedYaml, deploy: false, confirmVolumes: ['immich_db'] });
      assert.equal(res.status, 200, await res.text());
      assert.deepEqual(db.getStack('app2')?.confirmedForeignVolumes, ['immich_db']);
    });
  }

  it('r01b carried P3: Clean orphans is refused like Up, and the UI answer on Clean orphans confirms (no loop)', async () => {
    const { docker, db, post } = await discovered();
    const refused = await post('/api/stacks/shared/lifecycle/clean-orphans', {});
    const body = JSON.parse(await refused.text()) as { error: string; code?: string; volumes?: string[] };
    assert.equal(refused.status, 409, body.error);
    assert.equal(body.code, 'foreign-volumes');
    assert.deepEqual(body.volumes, ['immich_db']);
    const ok = await post('/api/stacks/shared/lifecycle/clean-orphans', { confirmVolumes: ['immich_db'] });
    assert.equal(ok.status, 200, await ok.text());
    assert.deepEqual(db.getStack('shared')?.confirmedForeignVolumes, ['immich_db']);
    assert.equal(docker.commands().filter((c) => c === 'up').length, 1);
  });

  it('R04 carried P3: UI Up refused for another reason (name: of a running project) is 409, not 500, and nothing runs', async () => {
    const stacksDir = stacksFixture();
    const docker = new ProjectDocker({ containers: { immich: [{ wd: path.join(stacksDir, 'immich') }] }, config: { name: 'app', services: {} } });
    const { routes, post } = await appFor(stacksDir, docker);
    const created = await routes['UI POST /api/stacks']({ name: 'app', composeYaml: YAML, deploy: false });
    const { composePath } = JSON.parse(await created.text()) as { composePath: string };
    fs.writeFileSync(composePath, `name: immich\n${YAML}`);
    const res = await post('/api/stacks/app/lifecycle/up', {});
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.match(text, /name: immich/);
    assert.equal(docker.commands().includes('up'), false);
  });

  for (const op of ['up', 'clean-orphans']) {
    it(`r01b carried P3: the operator API ${op} of a refused stack is 409 with the text, not 500, and confirms nothing`, async () => {
      const { docker, db, operatorPost } = await discovered();
      const res = await operatorPost(`/api/v1/stacks/shared/${op}`, { confirmVolumes: ['immich_db'] });
      const text = await res.text();
      assert.equal(res.status, 409, text);
      assert.match(text, /an operator has to confirm this once in the Quietus UI \(Stacks, then Up or Clean orphans\)/);
      assert.deepEqual(db.getStack('shared')?.confirmedForeignVolumes, []);
      assert.equal(docker.commands().includes('up'), false);
    });
  }
});

