import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { BackupManager } from '../src/server/backups.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { markFromLink, ROUTE_LEVELS } from '../src/server/levels.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { MACHINE_LEVELS, type MachineLevel } from '../src/shared/machine-levels.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** A whole helper over a Docker that only answers a ping: any other call is recorded and throws. */
function helper(t: TestContext, trustProxyHeader = '') {
  const dir = tmpDir(t, 'quietus-levels-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(path.join(stacksDir, 'app'), { recursive: true });
  const composeFile = path.join(stacksDir, 'app', 'docker-compose.yml');
  fs.writeFileSync(composeFile, 'services:\n  web:\n    image: busybox\n');
  const cfg: RuntimeConfig = { port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'), dockerSocket: path.join(dir, 'no.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader, dbPath: path.join(dir, 'q.db') };
  const db = new QuietusDB(cfg.dbPath, trustProxyHeader);
  db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', composeFile })]);
  db.updateSettings({ operatorApiEnabled: true });
  const docker = new FakeDocker({ ping: async () => true });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const clientDist = path.join(dir, 'client');
  fs.mkdirSync(path.join(clientDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(clientDist, 'index.html'), 'the screen');
  const built = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor, clientDist, helper: true });
  const request = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Request(`http://helper${url}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body == null ? {} : { body: JSON.stringify(body) }) });
  return {
    db,
    docker,
    built,
    outside: (method: string, url: string, headers: Record<string, string> = {}) => built.app.fetch(request(method, url, method === 'GET' ? undefined : {}, headers)),
    link: (level: MachineLevel, method: string, url: string, body: unknown = method === 'GET' ? undefined : {}) => built.app.fetch(markFromLink(request(method, url, body), level)),
  };
}

const concrete = (p: string) => p.replace(/:\w+/g, 'qtest').replace(/\*/g, 'qtest');
const errorOf = async (res: Response): Promise<unknown> => ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
const REFUSALS = ['machine-level', 'not-over-the-link'];

describe('what the main Quietus may ask of a helper', () => {
  it('every route of the app has a level, and every level belongs to a route', (t) => {
    const routes = [...new Set(helper(t).built.routes().filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].sort();
    assert.ok(routes.length > 90, `only ${routes.length} routes found`);
    assert.deepEqual(routes.filter((r) => !Object.hasOwn(ROUTE_LEVELS, r)), [], 'give a new route a level in src/server/levels.ts');
    assert.deepEqual(Object.keys(ROUTE_LEVELS).filter((r) => !routes.includes(r)), [], 'this route is gone');
  });

  it('only middleware is registered for every method: a route made with .all() would have no level', (t) => {
    const all = [...new Set(helper(t).built.routes().filter((r) => r.method === 'ALL').map((r) => r.path))].sort();
    assert.deepEqual(all, ['/*', '/api/*', '/api/agent-move/*', '/api/agent-rehearsal/*', '/api/agent/*', '/api/v1/*']);
  });

  for (const level of MACHINE_LEVELS) {
    it(`"${level}" is refused exactly the routes above it, over every route`, async (t) => {
      const h = helper(t);
      for (const [route, needs] of Object.entries(ROUTE_LEVELS)) {
        const [method, url] = route.split(' ') as [string, string];
        const allowed = needs !== 'never' && MACHINE_LEVELS.indexOf(needs) <= MACHINE_LEVELS.indexOf(level);
        if (allowed && url === '/api/events') continue; // never ends; the link's own test reads it
        const before = h.docker.calls.length;
        const res = await h.link(level, method, concrete(url));
        const error = res.status === 403 ? await errorOf(res) : null;
        if (allowed) assert.ok(!REFUSALS.includes(String(error)), `${route} was refused at ${level}`);
        else {
          assert.equal(res.status, 403, route);
          assert.equal(error, needs === 'never' ? 'not-over-the-link' : 'machine-level', route);
          assert.equal(h.docker.calls.length, before, `${route} reached Docker before it was refused`);
        }
      }
    });
  }

  it('a route without a level is refused at run time, at every level', async (t) => {
    const h = helper(t);
    h.built.app.get('/api-new/thing', (c) => c.text('reached'));
    const res = await h.link('everything', 'GET', '/api-new/thing');
    assert.equal(res.status, 403);
    assert.equal(await errorOf(res), 'not-over-the-link');
  });

  it('two patterns that fit one address: the stricter level counts', async (t) => {
    const res = await helper(t).link('everyday', 'POST', '/api/stacks/app/containers/app-web/exec', { command: 'id' });
    assert.equal(await errorOf(res), 'machine-level');
  });

  it('an address written in another way does not get round a level', async (t) => {
    const h = helper(t);
    for (const url of ['/api/stacks/app/%66ile?path=.env', '/api//stacks/app/file?path=.env', '/api/stacks/app/./file?path=.env', '/api/x/../stacks/app/file?path=.env', '/API/stacks/app/file?path=.env', '/api/stacks/app/file/?path=.env']) {
      assert.equal((await h.link('watch', 'GET', url)).status, 403, url);
    }
    assert.equal((await h.link('watch', 'HEAD', '/api/stacks/app/file', null)).status, 403);
  });
});

describe('a request that did not come down the link', () => {
  it('is refused on every route, whatever it carries; only the health check answers', async (t) => {
    // The header login is on here to show that a helper ignores it too.
    const h = helper(t, 'x-user');
    const { rawKey } = h.db.createOperatorApiKey({ name: 'k', scope: 'full-access', allowEnvAccess: true });
    h.db.createAdminUserIfEmpty('admin', 'x');
    const tries: Array<Record<string, string>> = [{}, { 'x-user': 'admin' }, { Cookie: `quietus_session=${h.db.createSession('admin')}` }, { Authorization: `Bearer ${rawKey}` }, { 'x-quietus-link': 'everything' }];
    for (const headers of tries)
      for (const route of [...Object.keys(ROUTE_LEVELS), 'GET /', 'GET /stacks', 'GET /assets/x.js']) {
        const [method, url] = route.split(' ') as [string, string];
        const res = await h.outside(method, concrete(url), headers);
        if (route === 'GET /api/health') assert.equal(res.status, 200);
        else assert.deepEqual([res.status, await errorOf(res)], [403, 'helper'], `${route} with ${Object.keys(headers).join() || 'nothing'}`);
      }
    assert.deepEqual(h.docker.called().filter((m) => m !== 'ping'), []);
  });

  it('a copy of a request from the link is not one', async (t) => {
    const h = helper(t);
    const real = markFromLink(new Request('http://helper/api/stacks'), 'everything');
    assert.equal((await h.built.app.fetch(real.clone())).status, 403);
    assert.equal((await h.built.app.fetch(real)).status, 200);
  });
});

describe('secrets in the settings a helper sends', () => {
  const url = 'https://hooks.example.invalid/T0KEN';

  it('are left out of every answer that carries settings, and named', async (t) => {
    const h = helper(t);
    h.db.updateSettings({ discordWebhookUrl: url, ntfyToken: 'T0KEN', heartbeatUrl: url });
    const own = h.db.getSettings().watcherWebhookSecret;
    for (const [method, at, body] of [['GET', '/api/settings', undefined], ['PATCH', '/api/settings', { maxBatchSize: 4 }], ['GET', '/api/config/export', undefined]] as const) {
      const res = await h.link('everything', method, at, body);
      const text = await res.text();
      assert.equal(res.status, 200, text);
      assert.ok(!text.includes('T0KEN') && !text.includes(own), `${method} ${at} gave a secret away`);
      assert.deepEqual((JSON.parse(text) as { settings: { hiddenSettings: string[] } }).settings.hiddenSettings.filter((k) => /discord|ntfy|heartbeat|Secret/.test(k)).sort(), ['discordWebhookUrl', 'heartbeatUrl', 'ntfyToken', 'watcherWebhookSecret']);
    }
  });

  it('survive a save and an import that send the whole answer back', async (t) => {
    const h = helper(t);
    h.db.updateSettings({ discordWebhookUrl: url });
    const { settings } = (await (await h.link('everything', 'GET', '/api/settings')).json()) as { settings: object };
    for (const [method, at, body] of [['PATCH', '/api/settings', { ...settings, maxBatchSize: 5 }], ['POST', '/api/config/import', { settings: { ...settings, maxBatchSize: 6 } }]] as const) {
      const res = await h.link('everything', method, at, body);
      assert.equal(res.status, 200, await res.text());
      assert.equal(h.db.getSettings().discordWebhookUrl, url);
    }
    assert.equal(h.db.getSettings().maxBatchSize, 6);
    assert.equal((await h.link('everything', 'PATCH', '/api/settings', { discordWebhookUrl: `${url}2` })).status, 200);
    assert.equal(h.db.getSettings().discordWebhookUrl, `${url}2`, 'a new value is still saved');
  });
});

it('the work log says the main one did it', async (t) => {
  const h = helper(t);
  assert.equal((await h.link('everyday', 'POST', '/api/images/pin', { ref: 'busybox:1', pinned: true })).status, 200);
  assert.equal(h.db.listWorkLogs(5)[0]?.actorDetail, 'main');
});

describe('what a level below "Everything" is not shown', () => {
  it('no stack answer and no template carries what can hold a password', async (t) => {
    const h = helper(t);
    h.db.updateStack('app', { customBackupCmd: 'dump MARKER', customRestoreCmd: 'load MARKER', httpProbeUrl: 'http://x/?t=MARKER', runbook: 'MARKER', tier: 'unassigned' });
    const [first] = h.db.getStack('app')!.containers;
    h.db.upsertDiscoveredContainers([{ ...first!, labels: { 'app.token': 'MARKER', plain: 'shown' }, envHints: { DB_PASSWORD: 'MARKER' } }]);
    h.db.saveTemplate({ name: 'one', description: '', composeYaml: 'services: {} # MARKER', envTemplate: 'A=MARKER' });
    for (const level of ['watch', 'everyday'] as const)
      for (const [method, url] of [['GET', '/api/stacks'], ['GET', '/api/overview'], ['POST', '/api/stacks/sync'], ['GET', '/api/templates']] as const) {
        const res = await h.link(level, method, url);
        const text = await res.text();
        assert.ok(!text.includes('MARKER'), `${method} ${url} at ${level}`);
        if (url === '/api/templates') assert.equal(res.status, 403);
        else if (method === 'GET') assert.match(text, /"plain":"shown"/, url);
      }
    assert.match(await (await h.link('everything', 'GET', '/api/stacks')).text(), /dump MARKER/);
  });

  it('the operator API answers no link at all, and says why', async (t) => {
    const h = helper(t);
    const routes = Object.keys(ROUTE_LEVELS).filter((r) => r.includes(' /api/v1/'));
    assert.ok(routes.length > 8);
    for (const route of routes) {
      const [method, url] = route.split(' ') as [string, string];
      assert.equal(await errorOf(await h.link('everything', method, concrete(url))), 'not-over-the-link', route);
    }
  });
});

describe('alerts of a helper', () => {
  it('a test over the link says whether it arrived, and nothing of what the address answered', async (t) => {
    const h = helper(t);
    t.mock.method(globalThis, 'fetch', async () => new Response('MARKER in the reply', { status: 400, statusText: 'MARKER' }));
    h.db.updateSettings({ genericWebhookUrl: 'https://hooks.example.invalid/T0KEN' });
    const res = await h.link('everything', 'POST', '/api/notifications/test', { target: 'generic' });
    const text = await res.text();
    const body = JSON.parse(text) as { ok: boolean; status: { ok: boolean; message: string } };
    assert.deepEqual([body.ok, body.status.ok], [false, false]);
    assert.match(body.status.message, /did not arrive/);
    assert.ok(!text.includes('MARKER') && !text.includes('T0KEN'), text);
  });

  it('a secret is removed with null; empty still means it was not changed', async (t) => {
    const h = helper(t);
    h.db.updateSettings({ discordWebhookUrl: 'https://hooks.example.invalid/T0KEN' });
    const save = (v: unknown) => h.link('everything', 'PATCH', '/api/settings', { discordWebhookUrl: v });
    assert.equal((await save('')).status, 200);
    assert.notEqual(h.db.getSettings().discordWebhookUrl, '');
    assert.equal((await save(null)).status, 200);
    assert.equal(h.db.getSettings().discordWebhookUrl, '');
  });
});
