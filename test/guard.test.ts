import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { type GuardAction, type GuardActor, guardStack } from '../src/server/guard.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// C02: the `protected` tag is enforced in code, in one guard, at every route and automatic path that changes a stack.

const ACTIONS: GuardAction[] = [
  'update', 'auto-update', 'compose-up', 'stop', 'down', 'restart', 'purge', 'restore', 'file-write',
  'image-remove', 'label-recreate', 'exec', 'tag-remove-protected', 'rehearse', 'backup', 'read',
];
const ACTORS: GuardActor[] = ['admin', 'operator', 'agent', 'scheduler', 'watcher'];

/** The spec's table for a protected stack, written out by hand: ok, 'name' (admin with the typed name), or 403. */
function expected(action: GuardAction, actor: GuardActor): 'ok' | 'name' | 403 {
  if (action === 'read' || action === 'backup' || action === 'rehearse') return 'ok';
  if (action === 'exec' || action === 'auto-update') return 403;
  if (action === 'restart') return actor === 'admin' || actor === 'operator' ? 'ok' : 403;
  return actor === 'admin' ? 'name' : 403;
}

describe('guardStack (C02)', () => {
  const vault = makeStack({ name: 'vault', tags: ['protected'] });
  const plain = makeStack({ name: 'plain', tags: ['blue-green'] });

  for (const action of ACTIONS) {
    for (const actor of ACTORS) {
      it(`protected: ${actor} ${action}`, () => {
        const want = expected(action, actor);
        const bare = guardStack(vault, action, actor);
        const typed = guardStack(vault, action, actor, 'vault');
        const wrong = guardStack(vault, action, actor, 'Vault');
        if (want === 'ok') {
          assert.deepEqual([bare.ok, typed.ok], [true, true]);
        } else if (want === 'name') {
          assert.deepEqual(bare, { ok: false, status: 409, reason: 'type the stack name to confirm' });
          assert.equal(wrong.ok ? 0 : wrong.status, 409, 'the name must match exactly');
          assert.equal(typed.ok, true);
        } else {
          assert.equal(bare.ok ? 200 : bare.status, 403);
          assert.equal(typed.ok ? 200 : typed.status, 403, 'a typed name does not lift a 403');
        }
      });
    }
  }

  it('unprotected stack is unchanged: every action is ok for every actor', () => {
    for (const action of ACTIONS) for (const actor of ACTORS) assert.equal(guardStack(plain, action, actor).ok, true, `${actor} ${action}`);
  });
});

/** The whole app over one protected stack `vault` (running, on disk), with a session, an operator key and an agent token. */
async function rig(t: TestContext) {
  const dir = tmpDir(t, 'quietus-guard-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'vault', 'services:\n  web:\n    image: nginx:1.25.0\n');
  const web = makeContainer({ name: 'vault-web', stackName: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: composePath });
  const docker = new FakeDocker({
    listContainers: async () => [web],
    restartContainer: async () => undefined,
    composeDown: async () => 'down',
    composeUp: async () => 'up',
    composePurge: async () => 'purged',
  });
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
  db.upsertDiscoveredContainers([web]);
  db.updateStack('vault', { tags: ['protected'], apiTier: 'L2' });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const { app } = createApp({ cfg, db, docker, backups, updater, events, locks: new OperationLockManager(), idempotency: new IdempotencyCache(), worker, monitor });
  Reflect.set(worker, 'activeToken', { token: 'agent-tok', stackName: 'vault', queueId: 'q1' });
  const { rawKey } = db.createOperatorApiKey({ name: 'c02', scope: 'full-access', allowEnvAccess: false });
  const session = { Cookie: `quietus_session=${db.createSession('admin')}` };
  const send = (method: string, url: string, auth: Record<string, string>, body?: unknown) =>
    app.request(url, { method, headers: { 'Content-Type': 'application/json', ...auth }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return {
    db,
    docker,
    ui: (method: string, url: string, body?: unknown) => send(method, url, session, body),
    hook: (method: string, url: string, body?: unknown) => send(method, url, { 'X-Quietus-Secret': 'hook-secret' }, body),
    operator: (method: string, url: string, body?: unknown) => send(method, url, { Authorization: `Bearer ${rawKey}` }, body),
    agent: (body: unknown) => send('POST', '/api/agent/action', { Authorization: 'Bearer agent-tok' }, body),
    refusals: () => db.listWorkLogs(100).filter((l) => l.stackName === 'vault' && /^Refused /.test(l.summary)),
  };
}

describe('protected stacks through the routes (C02)', () => {
  it('protected stack refuses agent restart', async (t) => {
    const r = await rig(t);
    const res = await r.agent({ stack: 'vault', action: 'stack.restart' });
    assert.equal(res.status, 403);
    assert.ok(!r.docker.called().includes('restartContainer'), 'nothing was restarted');
    assert.match(String(r.refusals()[0]?.summary), /restart .*\(agent\)/, 'the refusal is in the work log');
  });

  it('protected stack refuses agent exec and compose up', async (t) => {
    const r = await rig(t);
    assert.equal((await r.agent({ stack: 'vault', action: 'container.exec', params: { command: 'id' } })).status, 403);
    assert.equal((await r.agent({ stack: 'vault', action: 'compose.up' })).status, 403);
    assert.ok(!r.docker.called().includes('composeUp'));
  });

  it('protected stack needs typed name for admin down', async (t) => {
    const r = await rig(t);
    const bare = await r.ui('POST', '/api/stacks/vault/lifecycle/down');
    assert.equal(bare.status, 409);
    const refusal = (await bare.json()) as { code?: string; stack?: string; action?: string };
    assert.equal(refusal.code, 'confirm-name');
    assert.deepEqual([refusal.stack, refusal.action], ['vault', 'down'], 'the UI dialog names the stack and the action');
    assert.ok(!r.docker.called().includes('composeDown'), 'no down without the name');
    assert.equal((await r.ui('POST', '/api/stacks/vault/lifecycle/down', { confirmName: 'vault' })).status, 200);
    assert.ok(r.docker.called().includes('composeDown'));
  });

  it('operator down and tag removal on a protected stack are 403', async (t) => {
    const r = await rig(t);
    assert.equal((await r.operator('POST', '/api/v1/stacks/vault/down')).status, 403);
    assert.ok(!r.docker.called().includes('composeDown'));
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/vault', { tags: [] })).status, 403);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
  });

  it('purge without confirmName returns 409', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('POST', '/api/stacks/vault/purge', { removeVolumes: true })).status, 409);
    assert.ok(!r.docker.called().includes('composePurge'));
    assert.equal((await r.ui('POST', '/api/stacks/vault/purge', { removeVolumes: true, confirmName: 'vault' })).status, 200);
  });

  it('removing the protected tag in the UI needs the typed name', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { tags: ['blue-green'] })).status, 409);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { tags: ['blue-green'], confirmName: 'vault' })).status, 200);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['blue-green']);
  });

  it('bulk-policy cannot remove protected', async (t) => {
    const r = await rig(t);
    const res = await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['vault'], removeTags: ['protected'], addTags: ['backup:auto'] });
    assert.equal(res.status, 200);
    assert.ok(r.db.getStack('vault')?.tags.includes('protected'), 'still protected');
    const body = (await res.json()) as { skipped?: Array<{ name: string }> };
    assert.deepEqual(body.skipped?.map((s) => s.name), ['vault']);
  });

  it('config import keeps protected', async (t) => {
    const r = await rig(t);
    const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'vault', tags: ['blue-green'] }] });
    assert.equal(res.status, 200);
    assert.ok(r.db.getStack('vault')?.tags.includes('protected'));
    assert.deepEqual(((await res.json()) as { keptProtected?: string[] }).keptProtected, ['vault']);
  });

  it('a watcher webhook update on a protected auto-all stack is held pending, never run', async (t) => {
    const r = await rig(t);
    r.db.updateStack('vault', { tier: 'auto-all' });
    r.db.updateSettings({ watcherWebhookSecret: 'hook-secret' });
    const body = { name: 'vault-web', image: { tag: { value: '1.25.0' } }, result: { tag: '1.25.1' } };
    assert.equal((await r.ui('POST', '/api/webhooks/watcher/wud', body)).status, 401, 'no secret, no entry');
    const ok = await r.hook('POST', '/api/webhooks/watcher/wud', body);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { decision?: string }).decision, 'held-protected');
    await new Promise((res2) => setImmediate(res2));
    assert.ok(!r.docker.called().includes('composeUp'), 'no update ran');
    assert.equal(r.db.getStack('vault')?.pendingUpdate?.newTag, '1.25.1');
    assert.match(String(r.refusals()[0]?.summary), /auto-update .*\(watcher\)/);
  });

  it('an unprotected stack is unchanged: agent restart and admin down need no name', async (t) => {
    const r = await rig(t);
    r.db.updateStack('vault', { tags: [] }, { guardChecked: true });
    assert.equal((await r.agent({ stack: 'vault', action: 'stack.restart' })).status, 200);
    assert.equal((await r.ui('POST', '/api/stacks/vault/lifecycle/down')).status, 200);
    assert.equal(r.refusals().length, 0);
  });
});

describe('automatic updates on a protected stack (C02)', () => {
  it('scheduler auto-update on protected is refused and stays pending', async (t) => {
    const dir = tmpDir(t, 'quietus-guard-win-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'vault', 'services:\n  web:\n    image: nginx:1.25.0\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: composePath, startedAt: new Date().toISOString() }),
    ]);
    const pendingUpdate = {
      serviceName: 'web', containerName: 'vault', currentTag: '1.25.0', newTag: '1.25.1',
      semverDiff: 'patch' as const, watcher: 'wud' as const, detectedAt: new Date().toISOString(),
    };
    db.updateStack('vault', { tier: 'auto-all', tags: ['protected'], startupGraceSec: 1, pendingUpdate });
    let ups = 0;
    const docker = new FakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      pullImage: async () => 'pulled',
      composeUp: async () => {
        ups += 1;
        return 'up';
      },
      listContainers: async () => db.getStack('vault')!.containers,
    });
    const updater = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'backups')), stacksDir);
    assert.equal(await updater.runDueWindowedUpdates(), 0);
    assert.equal(ups, 0, 'composeUp was never called');
    assert.equal(db.getStack('vault')?.pendingUpdate?.newTag, '1.25.1', 'the update stays pending for a human');
    assert.ok(fs.readFileSync(composePath, 'utf8').includes('nginx:1.25.0'), 'the compose file is unchanged');
  });
});
