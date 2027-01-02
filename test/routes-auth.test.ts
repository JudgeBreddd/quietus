import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { MachineStore } from '../src/server/link/machines.js';
import { LinkMain } from '../src/server/link/main.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';

// Calls that only read. Any other method call on a dependency counts as a side effect.
const READ_ONLY_CALLS = new Set(['worker.validateAgentToken', 'docker.ping', 'locks.isStackLocked']);

/** Wraps a real dependency so every method call is recorded (the wrapped object keeps its own type). */
function recorder<T extends object>(name: string, target: T, calls: string[]): T {
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(`${name}.${String(prop)}`);
        return value.apply(t, args);
      };
    },
  });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-routes-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
// A built client, so its two routes are registered whether or not this checkout has a dist/ folder.
const clientDist = path.join(root, 'client');
fs.mkdirSync(path.join(clientDist, 'assets'), { recursive: true });
fs.writeFileSync(path.join(clientDist, 'index.html'), '<!doctype html><title>client</title>');

async function setup() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(path.join(stacksDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(stacksDir, 'app', 'docker-compose.yml'), 'services:\n  web:\n    image: busybox\n');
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
  // An installed system: an admin exists, so "no session" is the real attacker's position.
  db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  db.updateSettings({ watcherWebhookSecret: 'right-secret' });

  const calls: string[] = [];
  // Strict: only ping (the health route) answers; any other Docker call throws and is recorded.
  const docker = new FakeDocker({ ping: async () => true });
  const backups = recorder('backups', new BackupManager(db, docker, cfg.backupsDir), calls);
  const updater = recorder('updater', new StackUpdater(db, docker, backups, cfg.stacksDir), calls);
  const events = recorder('events', new EventHub(), calls);
  const locks = recorder('locks', new OperationLockManager(), calls);
  const idempotency = recorder('idempotency', new IdempotencyCache(), calls);
  const worker = recorder('worker', new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl), calls);
  const monitor = recorder('monitor', new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir), calls);
  // The temp root counts as a host bind mount, as a real rehearsal dir is (the check itself: rehearsal-confinement.test.ts).
  const mountinfo = `1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 8:1 /host ${root} rw - ext4 /dev/sda1 rw\n`;
  const built = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency, worker, monitor, mountinfo, clientDist, link: new LinkMain(new MachineStore(db.sqlite), dir) });

  const snapshot = (): string => {
    const ro = new DatabaseSync(cfg.dbPath, { readOnly: true });
    try {
      const tables = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
      const rows = tables.map((t) => [t.name, ro.prepare(`SELECT * FROM "${t.name}"`).all()]);
      const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith('quietus.db')).sort();
      return JSON.stringify({ rows, files });
    } finally {
      ro.close();
    }
  };
  const mutatingCalls = (): string[] =>
    [...calls, ...docker.called().map((m) => `docker.${m}`)].filter((c) => !READ_ONLY_CALLS.has(c));
  return { ...built, db, worker, calls, snapshot, mutatingCalls };
}

type Probe = { path: string; init?: RequestInit; status: number };
const json = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

/** Routes reachable with no session, each with the reason, and probes proving each one refuses or does nothing. */
const PUBLIC_ROUTES: Record<string, { reason: string; probes: Probe[] }> = {
  'GET /api/health': {
    reason: 'container HEALTHCHECK and uptime monitors; reads only (docker.ping)',
    probes: [{ path: '/api/health', status: 200 }],
  },
  'GET /api/auth/me': {
    reason: 'the UI asks whether it is logged in or setup is needed; returns nothing secret',
    probes: [{ path: '/api/auth/me', status: 200 }],
  },
  'POST /api/auth/setup': {
    reason: 'first-boot admin creation; refuses with 409 once an admin exists',
    probes: [{ path: '/api/auth/setup', init: json('POST', { username: 'attacker', password: 'attacker-pass' }), status: 409 }],
  },
  'POST /api/auth/login': {
    reason: 'login itself; a wrong password is refused and creates no session',
    probes: [
      { path: '/api/auth/login', init: json('POST', { username: 'admin', password: 'wrong-password' }), status: 401 },
      { path: '/api/auth/login', init: json('POST', { username: 'nobody', password: 'wrong-password' }), status: 401 },
    ],
  },
  'POST /api/auth/logout': {
    reason: 'deletes only the session whose cookie the caller holds; with no cookie it changes nothing',
    probes: [{ path: '/api/auth/logout', init: { method: 'POST' }, status: 200 }],
  },
  'POST /api/webhooks/watcher/:kind': {
    reason: 'WUD/Diun push updates; checks its own shared secret (X-Quietus-Secret, Bearer, or ?secret= when webhookSecretInQuery is on)',
    probes: [
      { path: '/api/webhooks/watcher/wud', init: json('POST', { name: 'app-web' }), status: 401 },
      { path: '/api/webhooks/watcher/wud', init: json('POST', { name: 'app-web' }, { 'X-Quietus-Secret': 'wrong-secret' }), status: 401 },
      { path: '/api/webhooks/watcher/diun?secret=wrong-secret', init: json('POST', { name: 'app-web' }), status: 401 },
      { path: '/api/webhooks/watcher/custom', init: json('POST', { name: 'app-web' }, { 'X-Quietus-Secret': 'right-secreT' }), status: 401 },
    ],
  },
  'ALL /assets/*': { reason: 'built client JS/CSS (static files)', probes: [{ path: '/assets/missing.js', status: 404 }] },
  'ALL /app/*': { reason: 'home-screen icons and web manifest (static files)', probes: [{ path: '/app/missing.png', status: 404 }] },
  'GET /sw.js': { reason: 'the service worker that shows alerts (static file)', probes: [{ path: '/sw.js', status: 404 }] },
  'GET /*': { reason: 'the client index.html for any other path (static file)', probes: [{ path: '/stacks', status: 200 }] },
};

/** A concrete URL for a registered route pattern: params and wildcards become a harmless name. */
function concretePath(pattern: string): string {
  return pattern.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?/g, 'qtest').replace(/\*/g, 'qtest');
}

// The cookie name requireAuth reads (src/server/auth.ts COOKIE_NAME).
const SESSION_COOKIE = 'quietus_session';
// A session cookie and a bearer token (agent and operator APIs both read Authorization) that are present but unknown.
const CREDENTIALS: Array<[string, Record<string, string>]> = [
  ['no credentials', {}],
  ['forged credentials', { Cookie: `${SESSION_COOKIE}=forged`, Authorization: 'Bearer forged' }],
];

describe('Every route refuses a request with no session (T02)', () => {
  for (const [credLabel, headers] of CREDENTIALS) for (const operatorApiEnabled of [false, true]) {
    it(`returns 401/403 with no side effect on every non-public route (${credLabel}, operator API ${operatorApiEnabled ? 'on' : 'off'})`, async () => {
      const ctx = await setup();
      ctx.db.updateSettings({ operatorApiEnabled });
      const registered = ctx.routes();
      const before = ctx.snapshot();
      let tested = 0;
      let allowlisted = 0;
      for (const route of registered) {
        if (PUBLIC_ROUTES[`${route.method} ${route.path}`]) {
          allowlisted++;
          continue;
        }
        const method = route.method === 'ALL' ? 'POST' : route.method;
        const init: RequestInit = method === 'GET' || method === 'HEAD' ? { method, headers } : json(method, {}, headers);
        const res = await ctx.app.request(concretePath(route.path), init);
        assert.ok([401, 403].includes(res.status), `${route.method} ${route.path} answered ${res.status} with ${credLabel}`);
        tested++;
      }
      assert.deepEqual(ctx.mutatingCalls(), [], 'a refused request reached a dependency');
      assert.equal(ctx.snapshot(), before, 'a refused request changed the database or the data folder');
      assert.ok(tested > 50, `only ${tested} routes found: the route list is not being read`);
      assert.equal(tested, registered.length - allowlisted);
    });
  }

  it('every public route is still registered (a stale allowlist fails)', async () => {
    const ctx = await setup();
    const keys = new Set(ctx.routes().map((r) => `${r.method} ${r.path}`));
    for (const key of Object.keys(PUBLIC_ROUTES)) {
      assert.ok(keys.has(key), `allowlisted ${key} is no longer registered`);
    }
  });

  for (const [key, entry] of Object.entries(PUBLIC_ROUTES)) {
    for (const probe of entry.probes) {
      it(`public ${key} (${entry.reason}): ${probe.init?.method ?? 'GET'} ${probe.path} -> ${probe.status}, no side effect`, async () => {
        const ctx = await setup();
        const before = ctx.snapshot();
        const res = await ctx.app.request(probe.path, probe.init);
        assert.equal(res.status, probe.status);
        assert.deepEqual(ctx.mutatingCalls(), []);
        assert.equal(ctx.snapshot(), before);
      });
    }
  }

  it(`a real login sets the ${SESSION_COOKIE} cookie the forged pass imitates`, async () => {
    const ctx = await setup();
    const res = await ctx.app.request('/api/auth/login', json('POST', { username: 'admin', password: 'correct-horse-battery' }));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('set-cookie') ?? '').startsWith(`${SESSION_COOKIE}=`), 'the session cookie was renamed: update SESSION_COOKIE');
  });

  it('the watcher webhook refuses everything when no secret is configured', async () => {
    const ctx = await setup();
    ctx.db.updateSettings({ watcherWebhookSecret: '' });
    const before = ctx.snapshot();
    const res = await ctx.app.request('/api/webhooks/watcher/wud', json('POST', { name: 'app-web' }, { 'X-Quietus-Secret': '' }));
    assert.equal(res.status, 403);
    assert.deepEqual(ctx.mutatingCalls(), []);
    assert.equal(ctx.snapshot(), before);
  });

  it('a live agent token opens only the agent API: every UI and operator route refuses it', async () => {
    const ctx = await setup();
    ctx.db.updateSettings({ operatorApiEnabled: true });
    const token = 'live-agent-token-for-the-route-check';
    // The worker holds one token while a job runs; set it the way processItem does.
    Reflect.set(ctx.worker, 'activeToken', { token, stackName: 'app', queueId: 'q1' });
    const headers = { Authorization: `Bearer ${token}` };
    const live = await ctx.app.request('/api/agent/context/overview', { headers });
    assert.equal(live.status, 200, 'the token is live on the agent API (else this check proves nothing)');
    let tested = 0;
    for (const route of ctx.routes()) {
      if (PUBLIC_ROUTES[`${route.method} ${route.path}`] || route.path.startsWith('/api/agent')) continue;
      const method = route.method === 'ALL' ? 'POST' : route.method;
      const init: RequestInit = method === 'GET' || method === 'HEAD' ? { method, headers } : json(method, {}, headers);
      const res = await ctx.app.request(concretePath(route.path), init);
      assert.ok([401, 403].includes(res.status), `${route.method} ${route.path} answered ${res.status} to the agent token`);
      tested++;
    }
    assert.ok(tested > 50, `only ${tested} routes checked`);
  });
});

// r02 review: failedUpdates is written only by Quietus's updater. A client PATCH that sets it, or a body that is not
// an object, is refused and changes nothing (before, a string was stored and read back as ["x"]).
describe('stack PATCH refuses server-only fields (UI route)', () => {
  for (const body of [{ failedUpdates: 'x' }, { failedUpdates: [] }, 'x', [1], null]) {
    it(`refuses ${JSON.stringify(body)} with 400 and the stack is unchanged`, async () => {
      const ctx = await setup();
      ctx.db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web' })]);
      const login = await ctx.app.request('/api/auth/login', json('POST', { username: 'admin', password: 'correct-horse-battery' }));
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const before = JSON.stringify(ctx.db.getStack('app'));
      const res = await ctx.app.request('/api/stacks/app', json('PATCH', body, { Cookie: cookie }));
      assert.equal(res.status, 400);
      assert.equal(JSON.stringify(ctx.db.getStack('app')), before);
      assert.deepEqual(ctx.db.getStack('app')?.failedUpdates, []);
    });
  }
});

// c01 review P3: the rehearsal dir is checked when it is saved (settings PATCH and config import), and a dir left
// behind by a change is remembered for the boot sweep.
describe('rehearsal dir at save time', () => {
  it('refuses a Sablier address that does not answer with 400 and keeps the old one; empty turns it off', async () => {
    const ctx = await setup();
    const login = await ctx.app.request('/api/auth/login', json('POST', { username: 'admin', password: 'correct-horse-battery' }));
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const patch = (body: object) => ctx.app.request('/api/settings', json('PATCH', body, { Cookie: cookie }));
    for (const bad of ['sablier:10000', 'http://127.0.0.1:1']) {
      const res = await patch({ sablierUrl: bad });
      assert.equal(res.status, 400);
      assert.match(await res.text(), /Sablier/);
    }
    assert.equal(ctx.db.getSettings().sablierUrl, '');
    assert.equal((await patch({ sablierUrl: '  ' })).status, 200);
    assert.equal(ctx.db.getSettings().sablierUrl, '');
  });

  it('refuses an unusable rehearsalDir with 400 and keeps the old one; remembers the dir a change leaves', async () => {
    const ctx = await setup();
    const login = await ctx.app.request('/api/auth/login', json('POST', { username: 'admin', password: 'correct-horse-battery' }));
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const patch = (body: unknown) => ctx.app.request('/api/settings', json('PATCH', body, { Cookie: cookie }));
    const first = fs.mkdtempSync(path.join(root, 'reh-a-'));
    const second = fs.mkdtempSync(path.join(root, 'reh-b-'));
    assert.equal((await patch({ rehearsalDir: first })).status, 200);
    for (const bad of ['relative/dir', path.join(root, 'missing'), 7]) {
      const res = await patch({ rehearsalDir: bad });
      assert.equal(res.status, 400, String(bad));
      assert.match(((await res.json()) as { error: string }).error, /absolute|not mounted|must be a string/);
    }
    const imp = await ctx.app.request('/api/config/import', json('POST', { settings: { rehearsalDir: 'relative/dir' } }, { Cookie: cookie }));
    assert.equal(imp.status, 400);
    assert.equal(ctx.db.getSettings().rehearsalDir, first);
    assert.deepEqual(ctx.db.previousRehearsalDirs(), []);
    assert.equal((await patch({ rehearsalDir: second })).status, 200);
    assert.equal((await patch({ rehearsalDir: '' })).status, 200, 'empty turns rehearsals off');
    assert.deepEqual(ctx.db.previousRehearsalDirs(), [first, second]);
  });
});
