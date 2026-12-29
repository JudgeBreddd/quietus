import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { RehearsalRunner, type RehearsalReport, type RehearseRequest } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';

// p13: an open-network rehearsal (the copy reaches the internet) starts only from the signed-in admin's own request.
// The spy records every start; its run never reaches Docker.

const DIGEST = `busybox@sha256:${'a'.repeat(64)}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-open-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

class SpyRunner extends RehearsalRunner {
  calls: RehearseRequest[] = [];
  dones: Promise<RehearsalReport>[] = [];
  override start(req: RehearseRequest): { id: string; done: Promise<RehearsalReport> } {
    this.calls.push(req);
    const started = super.start(req);
    this.dones.push(started.done);
    return started;
  }
  override async run(): Promise<RehearsalReport> {
    throw new Error('spy: no docker in this test');
  }
}

const json = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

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
  db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web' })]);
  const docker = new FakeDocker({ ping: async () => true });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const locks = new OperationLockManager();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const store = new RehearsalStore(db.sqlite);
  const spy = new SpyRunner({
    run: async () => {
      throw new Error('spy: no docker in this test');
    },
    db,
    store,
    locks,
    stacksDir,
    selfImage: async () => 'quietus:test',
    owner: 'test-owner',
  });
  const built = createApp({
    cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor, rehearsalRunner: spy,
    mountinfo: `1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 8:1 /host ${root} rw - ext4 /dev/sda1 rw\n`,
  });
  const login = await built.app.request('/api/auth/login', json('POST', { username: 'admin', password: 'correct-horse-battery' }));
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const rows = () => store.list('app');
  /** Waits for every run the spy started to be written back (its done promise), so the row read is the final one. */
  const settle = () => Promise.allSettled(spy.dones);
  return { ...built, db, worker, spy, cookie, rows, settle };
}

describe('open-network rehearsals start only from the signed-in admin (p13)', () => {
  it('no network in the request: the stored row says sealed', async () => {
    const ctx = await setup();
    const res = await ctx.app.request('/api/stacks/app/rehearse', json('POST', { service: 'web', newDigest: DIGEST }, { Cookie: ctx.cookie }));
    assert.equal(res.status, 202);
    const { id } = (await res.json()) as { id: string };
    await ctx.settle();
    const row = await ctx.app.request(`/api/stacks/app/rehearsals/${id}`, { headers: { Cookie: ctx.cookie } });
    assert.equal(((await row.json()) as { network: string }).network, 'sealed');
    assert.equal(ctx.spy.calls.length, 1);
  });

  it("network 'open' from the signed-in admin is stored as open", async () => {
    const ctx = await setup();
    const res = await ctx.app.request('/api/stacks/app/rehearse', json('POST', { service: 'web', newDigest: DIGEST, network: 'open' }, { Cookie: ctx.cookie }));
    assert.equal(res.status, 202);
    const { id } = (await res.json()) as { id: string };
    await ctx.settle();
    assert.equal(ctx.rows().find((r) => r.id === id)?.network, 'open');
    assert.deepEqual(ctx.spy.calls.map((c) => c.network), ['open']);
  });

  it('review P1-3: an agent session for a failed OPEN rehearsal, with the default set to open, still gets a sealed copy', async () => {
    const ctx = await setup();
    ctx.db.updateSettings({
      rehearsalNetworkDefault: 'open',
      providerChain: [{ id: 'stub', provider: 'claude', model: 'stub', effort: 'low', enabled: true, authMode: 'api-key', authPathOrEnv: '', sandboxImage: 'stub:1' }],
    });
    const res = await ctx.app.request('/api/stacks/app/rehearse', json('POST', { service: 'web', newDigest: DIGEST, network: 'open' }, { Cookie: ctx.cookie }));
    const { id } = (await res.json()) as { id: string };
    await ctx.settle();
    const failed = ctx.rows().find((r) => r.id === id);
    assert.equal(failed?.network, 'open');
    ctx.db.sqlite.prepare("UPDATE rehearsals SET result = 'failed' WHERE id = ?").run(id);
    const agent = await ctx.app.request(`/api/stacks/app/rehearsals/${id}/agent`, json('POST', {}, { Cookie: ctx.cookie }));
    assert.equal(agent.status, 202, await agent.clone().text());
    const started = (await agent.json()) as { id: string };
    await ctx.settle();
    assert.equal(ctx.spy.calls.length, 2);
    assert.ok(ctx.spy.calls[1]?.session, 'the second start is the agent session');
    assert.equal(ctx.rows().find((r) => r.id === started.id)?.network, 'sealed');
  });

  for (const who of ['operator API key (full access, operator API on)', 'agent token (live job)'] as const) {
    it(`the same open request with an ${who} is refused and nothing starts, on every route that takes a POST`, async () => {
      const ctx = await setup();
      let bearer: string;
      if (who.startsWith('operator')) {
        ctx.db.updateSettings({ operatorApiEnabled: true });
        bearer = ctx.db.createOperatorApiKey({ name: 'p13', scope: 'full-access', allowEnvAccess: false }).rawKey;
      } else {
        bearer = 'live-agent-token-for-the-open-check';
        Reflect.set(ctx.worker, 'activeToken', { token: bearer, stackName: 'app', queueId: 'q1' });
      }
      const headers = { Authorization: `Bearer ${bearer}` };
      const body = { service: 'web', newDigest: DIGEST, network: 'open' };
      const res = await ctx.app.request('/api/stacks/app/rehearse', json('POST', body, headers));
      assert.ok([401, 403].includes(res.status), `rehearse answered ${res.status}`);
      // Every other POST route, with the same body and credential: none of them may reach the runner, and every
      // rehearsal or recipe route refuses the credential outright.
      const posts = ctx.routes().filter((r) => r.method === 'POST' || r.method === 'ALL');
      assert.ok(posts.length > 0, 'no POST routes listed');
      const rehearsal = posts.filter((r) => /rehears|recipe/.test(r.path));
      assert.ok(rehearsal.length > 0, 'no rehearsal POST routes listed');
      for (const route of posts) {
        const r = await ctx.app.request(route.path.replace(/:name\b/, 'app').replace(/:[A-Za-z0-9_]+/g, 'qtest'), json('POST', body, headers));
        if (rehearsal.includes(route)) assert.ok([401, 403].includes(r.status), `${route.path} answered ${r.status}`);
      }
      await ctx.settle();
      assert.deepEqual(ctx.spy.calls, [], 'a rehearsal started');
      assert.deepEqual(ctx.rows(), [], 'a rehearsal row was written');
    });
  }

  it('no other code path can start a rehearsal: one runner, one start call, mounted only on the session API', () => {
    const src = path.resolve(import.meta.dirname, '../src/server');
    const files = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'));
    const hits = (re: RegExp) =>
      files.flatMap((f) => (fs.readFileSync(path.join(src, f), 'utf8').match(re) ?? []).map(() => f));
    // The scheduler, the watcher webhook, WUD sync, recipe proofs and the agent rehearsal API hold no runner. C05 part 2:
    // the agent sessions start one (a copy kept for the agent), only from the owner route or the updater's ladder.
    assert.deepEqual(hits(/new RehearsalRunner\(/g), ['app.ts']);
    assert.deepEqual(hits(/\brunner\.start\(/g).sort(), ['agent-session.ts', path.join('rehearsal', 'routes.ts')]);
    assert.deepEqual(hits(/\brunner\.run\(/g), []);
    assert.deepEqual(hits(/\bcreateRehearsalRoutes\(/g).sort(), ['app.ts', path.join('rehearsal', 'routes.ts')]);
    // Code only (comments removed), so a comment naming the runner does not move the count.
    const app = fs.readFileSync(path.join(src, 'app.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.match(app, /uiApi\.route\('\/', createRehearsalRoutes\(/);
    // 5: C05 part 2 hands it to AgentSessions (the fifth use). 6: a move borrows its health wait (settle) and nothing else.
    assert.match(app, /settle: \(names, services, maxS\) => rehearsalRunner\.settle\(names, services, maxS\)/);
    assert.equal((app.match(/\brehearsalRunner\b/g) ?? []).length, 6, 'the runner is handed somewhere new');
  });
});
