import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter, redactComposeYamlSecrets, redactEnvSecrets } from '../src/server/agent-api.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ApiAccessTier } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

describe('Agent API: secret redaction', () => {
  const rawYaml = [
    'services:',
    '  foundry:',
    '    image: felddy/foundryvtt:13',
    '    environment:',
    '      FOUNDRY_USERNAME: player1',
    '      FOUNDRY_PASSWORD: super-secret-password',
    '      FOUNDRY_ADMIN_KEY: "my-admin-key-123"',
    '      DB_PASSWORD: ${DB_PASSWORD}',
    '      DB_CONNECTION_URI: postgres://infisical:super-db-pass@db:5432/infisical',
    '      SAFE_URI: postgres://infisical:${PG_PASS}@db:5432/infisical',
    '      TZ: America/Chicago',
    '      - API_TOKEN=tok_live_99999',
    '      - REDIS_URL=redis://default:redis-pass-42@redis:6379',
    '      - PUBLIC_URL=https://example.com',
    '      - SECRET_REF=${MY_SECRET}',
  ].join('\n');

  it('removes inline compose secrets, including passwords inside URIs', () => {
    const redacted = redactComposeYamlSecrets(rawYaml);
    assert.equal(redacted.includes('super-secret-password'), false);
    assert.equal(redacted.includes('my-admin-key-123'), false);
    assert.equal(redacted.includes('tok_live_99999'), false);
    assert.equal(redacted.includes('super-db-pass'), false);
    assert.equal(redacted.includes('redis-pass-42'), false);
    assert.ok(redacted.includes('FOUNDRY_PASSWORD: <REDACTED>'));
    assert.ok(redacted.includes('FOUNDRY_ADMIN_KEY: <REDACTED>'));
    assert.ok(redacted.includes('DB_CONNECTION_URI: postgres://infisical:<REDACTED>@db:5432/infisical'));
    assert.ok(redacted.includes('- REDIS_URL=redis://default:<REDACTED>@redis:6379'));
    assert.ok(redacted.includes('- API_TOKEN=<REDACTED>'));
  });

  it('keeps ${VAR} references and non-secret values in compose', () => {
    const redacted = redactComposeYamlSecrets(rawYaml);
    assert.ok(redacted.includes('SAFE_URI: postgres://infisical:${PG_PASS}@db:5432/infisical'));
    assert.ok(redacted.includes('DB_PASSWORD: ${DB_PASSWORD}'));
    assert.ok(redacted.includes('- SECRET_REF=${MY_SECRET}'));
    assert.ok(redacted.includes('TZ: America/Chicago'));
    assert.ok(redacted.includes('FOUNDRY_USERNAME: player1'));
  });

  it('redacts .env secrets and URI passwords, keeps plain values', () => {
    const envRedacted = redactEnvSecrets('TZ=UTC\nPOSTGRES_PASSWORD=abc123\nDB_CONNECTION_URI=postgres://u:secret99@db:5432/app\n# comment\n');
    assert.ok(envRedacted.includes('POSTGRES_PASSWORD=<REDACTED>'));
    assert.ok(envRedacted.includes('DB_CONNECTION_URI=postgres://u:<REDACTED>@db:5432/app'));
    assert.equal(envRedacted.includes('secret99'), false);
    assert.ok(envRedacted.includes('TZ=UTC'));
  });
});

describe('Agent API: bearer token and L0-L2 tiers', () => {
  /** The agent API over one stack `app` at the given tier; `valid-tok` is the active token. */
  function setup(t: TestContext, apiTier: ApiAccessTier) {
    const dir = tmpDir(t, 'quietus-agentapi-');
    const stacksDir = path.join(dir, 'stacks');
    createStackOnDisk(
      stacksDir,
      'app',
      ['services:', '  app:', '    image: nginx:1.25', '    environment:', '      APP_SECRET: leaked-if-not-redacted'].join('\n'),
    );
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({
        id: 'c10',
        name: 'app-web',
        stackName: 'app',
        serviceName: 'app',
        image: 'nginx:1.25',
        currentTag: '1.25',
        composeFile: path.join(stacksDir, 'app', 'docker-compose.yml'),
      }),
    ]);
    db.updateStack('app', { apiTier });
    const restarted: string[] = [];
    const docker = new FakeDocker({
      restartContainer: async (name: string) => {
        restarted.push(name);
      },
      execInContainer: async () => ({ stdout: 'ok', stderr: '' }),
    });
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    const updater = new StackUpdater(db, docker, backups, stacksDir);
    const events = new EventHub();
    class OneTokenWorker extends WorkQueueWorker {
      override validateAgentToken(token: string) {
        return token === 'valid-tok' ? { stackName: 'app', queueId: 'q-test', mode: 'live' as const } : null;
      }
    }
    const worker = new OneTokenWorker(db, docker, updater, events, 'http://127.0.0.1:1', 'http://127.0.0.1:1');
    const app = createAgentApiRouter({ db, docker, backups, updater, worker, events, stacksDir, locks: new OperationLockManager() });
    const action = (body: unknown) =>
      app.request('/action', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    return { app, action, restarted, stackDir: path.join(stacksDir, 'app') };
  }

  it('refuses a request with no token', async (t) => {
    const { app } = setup(t, 'L0');
    assert.equal((await app.request('/context/compose/app')).status, 401);
  });

  it('lets L0 read compose with inline secrets redacted', async (t) => {
    const { app } = setup(t, 'L0');
    const rCompose = await app.request('/context/compose/app', { headers: { Authorization: 'Bearer valid-tok' } });
    assert.equal(rCompose.status, 200);
    const composeJson = (await rCompose.json()) as { yaml: string };
    assert.equal(composeJson.yaml.includes('leaked-if-not-redacted'), false);
    assert.ok(composeJson.yaml.includes('APP_SECRET: <REDACTED>'));
  });

  it('refuses a restart at L0', async (t) => {
    const { action } = setup(t, 'L0');
    assert.equal((await action({ stack: 'app', action: 'stack.restart', params: { container: 'app-web' } })).status, 403);
  });

  it('refuses at L1 to restart a container outside the stack', async (t) => {
    const { action } = setup(t, 'L1');
    assert.equal((await action({ stack: 'app', action: 'stack.restart', params: { container: 'other-container' } })).status, 400);
  });

  it("restarts the stack's own container at L1", async (t) => {
    const { action, restarted } = setup(t, 'L1');
    assert.equal((await action({ stack: 'app', action: 'stack.restart', params: { container: 'app-web' } })).status, 200);
    assert.deepEqual(restarted, ['app-web']);
  });

  it('refuses compose.edit at L1', async (t) => {
    const { action } = setup(t, 'L1');
    assert.equal((await action({ stack: 'app', action: 'compose.edit', params: { service: 'app', newTag: '1.26' } })).status, 403);
  });

  it('R04: compose.edit at L3 is the checked edit: returns the resolved image, leaves no .bak; a refusal is 409', async (t) => {
    const { action, stackDir } = setup(t, 'L3');
    const res = await action({ stack: 'app', action: 'compose.edit', params: { service: 'app', newTag: '1.26' } });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { newImage: string }).newImage, 'nginx:1.26');
    assert.match(fs.readFileSync(path.join(stackDir, 'docker-compose.yml'), 'utf8'), /image: nginx:1\.26/);
    assert.deepEqual(fs.readdirSync(stackDir).filter((f) => f.endsWith('.bak')), []);
    assert.equal((await action({ stack: 'app', action: 'compose.edit', params: { service: 'nope', newTag: '1.27' } })).status, 409);
  });

  it('refuses a non-allowlisted container.exec at L2', async (t) => {
    const { action } = setup(t, 'L2');
    assert.equal((await action({ stack: 'app', action: 'container.exec', params: { container: 'app-web', command: 'rm -rf /' } })).status, 403);
  });
});

describe("Agent API: the token's own stack only (R06)", () => {
  /** Stacks `blog` and `vault`, both L3 with `echo hi` allowlisted; the token belongs to `blog`. Docker is strict. */
  function setup(t: TestContext) {
    const dir = tmpDir(t, 'quietus-agentscope-');
    const stacksDir = path.join(dir, 'stacks');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    const names = ['blog', 'vault'];
    for (const name of names) createStackOnDisk(stacksDir, name, ['services:', `  ${name}:`, '    image: nginx:1.25'].join('\n'));
    // One call: each upsert replaces the whole discovered set.
    db.upsertDiscoveredContainers(names.map((name) =>
      makeContainer({
        id: `c-${name}`,
        name: `${name}-web`,
        stackName: name,
        serviceName: name,
        image: 'nginx:1.25',
        currentTag: '1.25',
        composeFile: path.join(stacksDir, name, 'docker-compose.yml'),
      })));
    const queueIds: Record<string, string> = {};
    for (const name of names) {
      db.updateStack(name, { apiTier: 'L3' });
      queueIds[name] = db.enqueue({ stackName: name, kind: 'manual-task', summary: `fix ${name}` })!.id;
    }
    const blogQueueId = queueIds['blog']!;
    db.updateSettings({
      apiTiers: db.getSettings().apiTiers.map((p) => (p.tier === 'L3' ? { ...p, allowlistedCommands: ['echo hi'] } : p)),
    });
    const docker = new FakeDocker({ restartContainer: async () => {} });
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    const updater = new StackUpdater(db, docker, backups, stacksDir);
    const events = new EventHub();
    class BlogTokenWorker extends WorkQueueWorker {
      override validateAgentToken(token: string) {
        return token === 'blog-tok' ? { stackName: 'blog', queueId: blogQueueId, mode: 'live' as const } : null;
      }
    }
    const worker = new BlogTokenWorker(db, docker, updater, events, 'http://127.0.0.1:1', 'http://127.0.0.1:1');
    const locks = new OperationLockManager();
    // A variable, not a literal: main's router takes no locks and the test must still compile there.
    const deps = { db, docker, backups, updater, worker, events, stacksDir, locks };
    const app = createAgentApiRouter(deps);
    const headers = { Authorization: 'Bearer blog-tok', 'Content-Type': 'application/json' };
    const get = (p: string) => app.request(p, { headers });
    const post = (p: string, body: unknown) => app.request(p, { method: 'POST', headers, body: JSON.stringify(body) });
    return { db, docker, locks, get, post, stacksDir, blogQueueId, vaultQueueId: queueIds['vault']! };
  }

  it('every route called with another stack answers 403 and touches nothing', async (t) => {
    const { db, docker, get, post, stacksDir } = setup(t);
    const composeBefore = fs.readFileSync(path.join(stacksDir, 'vault', 'docker-compose.yml'), 'utf8');
    const statuses: Record<string, number> = {};
    for (const kind of ['stack', 'logs', 'compose', 'runbook', 'release-notes']) {
      statuses[`GET ${kind}`] = (await get(`/context/${kind}/vault`)).status;
    }
    const actions: Array<[string, Record<string, unknown>]> = [
      ['health.check', {}],
      ['health.probe', {}],
      ['stack.restart', { container: 'vault-web' }],
      ['stack.backup', {}],
      ['stack.restore', { backupId: 'b1' }],
      ['compose.edit', { service: 'vault', newTag: '9.9' }],
      ['compose.up', {}],
      ['container.exec', { container: 'vault-web', command: 'echo hi' }],
      ['custom.exec', { container: 'vault-web', command: 'echo hi' }],
    ];
    for (const [action, params] of actions) statuses[action] = (await post('/action', { stack: 'vault', action, params })).status;
    statuses['worklog'] = (await post('/worklog', { stackName: 'vault', outcome: 'fixed', summary: 'injected' })).status;
    statuses['unknown stack'] = (await get('/context/stack/nope')).status;
    assert.deepEqual(statuses, Object.fromEntries(Object.keys(statuses).map((k) => [k, 403])));
    // C05 round 2: every response is masked, refusals too, so the only Docker call is reading the token's own
    // stack's env (blog) for its known secrets; vault is never touched.
    assert.deepEqual(new Set(docker.calls.map((c) => `${c.method} ${String(c.args[0])}`)), new Set(['inspectContainer blog-web']));
    assert.equal(fs.readFileSync(path.join(stacksDir, 'vault', 'docker-compose.yml'), 'utf8'), composeBefore);
    assert.equal(db.listWorkLogs(50).filter((w) => w.stackName === 'vault').length, 0);
  });

  it('the overview shows only the token\'s own stack', async (t) => {
    const { get } = setup(t);
    const r = await get('/context/overview');
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(text.includes('blog'), text);
    assert.ok(!text.includes('vault'), text);
  });

  it('an action while the stack lock is held is refused with 409 and does not run', async (t) => {
    const { docker, locks, post } = setup(t);
    let release = () => {};
    const held = locks.withStackLock('blog', 'update', () => new Promise<void>((r) => { release = r; }));
    const res = await post('/action', { stack: 'blog', action: 'stack.restart', params: { container: 'blog-web' } });
    release();
    await held;
    assert.equal(res.status, 409);
    assert.deepEqual(docker.called().filter((m) => m !== 'inspectContainer'), [], 'only the env read for masking');
  });

  it("the work log is filed under the token's own queue item; another item's id is refused", async (t) => {
    const { db, post, blogQueueId, vaultQueueId } = setup(t);
    const other = await post('/worklog', { queueId: vaultQueueId, stackName: 'blog', outcome: 'fixed', summary: 'wrong item' });
    assert.equal(other.status, 403);
    assert.equal((await post('/worklog', { stackName: 'blog', outcome: 'fixed', summary: 'no id given' })).status, 200);
    assert.equal((await post('/worklog', { queueId: blogQueueId, stackName: 'blog', outcome: 'fixed', summary: 'own id' })).status, 200);
    const logs = db.listWorkLogs(50).filter((w) => w.stackName === 'blog');
    assert.deepEqual(logs.map((w) => [w.summary, w.queueId]).sort(), [['no id given', blogQueueId], ['own id', blogQueueId]]);
  });

  it('a work log the agent files has NAME=secret values removed before it is stored (R28)', async (t) => {
    const { db, post } = setup(t);
    const res = await post('/worklog', { stackName: 'blog', outcome: 'fixed', summary: 'set DB_PASSWORD=hunter2', details: 'API_KEY=abc123 restarted' });
    assert.equal(res.status, 200);
    const log = db.listWorkLogs(50).find((w) => w.stackName === 'blog');
    assert.equal(log?.summary, 'set DB_PASSWORD=[redacted]');
    assert.equal(log?.details, 'API_KEY=[redacted] restarted');
  });

  it('the overview keeps the own active item when over 100 newer items exist', async (t) => {
    const { db, get, blogQueueId } = setup(t);
    await new Promise((r) => setTimeout(r, 5)); // strictly newer than blog's item
    for (let i = 0; i < 120; i++) db.enqueue({ stackName: `noise-${i}`, kind: 'manual-task', summary: `noise ${i}` }); // one per stack: enqueue folds same stack+kind
    const body = (await (await get('/context/overview')).json()) as { activeQueue: Array<{ id: string }> };
    assert.deepEqual(body.activeQueue.map((q) => q.id), [blogQueueId]);
  });

  it('the agent token is compared whole: a prefix, a longer one or an empty one is refused', (t) => {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-agenttok-'), 'quietus.db'));
    const docker = new FakeDocker({});
    const backups = new BackupManager(db, docker, '/nonexistent');
    const worker = new WorkQueueWorker(db, docker, new StackUpdater(db, docker, backups, '/nonexistent'), new EventHub(), 'http://x', 'http://x');
    Reflect.set(worker, 'activeToken', { token: 'abcdef', stackName: 'blog', queueId: 'q1' });
    assert.deepEqual(worker.validateAgentToken('abcdef'), { stackName: 'blog', queueId: 'q1', mode: 'live' });
    for (const bad of ['abcde', 'abcdefg', '', 'abcdeF']) assert.equal(worker.validateAgentToken(bad), null, bad);
  });

  it("the token's own stack still works", async (t) => {
    const { docker, get, post } = setup(t);
    assert.equal((await get('/context/stack/blog')).status, 200);
    assert.equal((await post('/action', { stack: 'blog', action: 'stack.restart', params: { container: 'blog-web' } })).status, 200);
    // C05: a 2xx response also reads the stack's own containers' env (inspect) for the known-value mask.
    assert.deepEqual(docker.called().filter((m) => m !== 'inspectContainer'), ['restartContainer']);
  });
});
