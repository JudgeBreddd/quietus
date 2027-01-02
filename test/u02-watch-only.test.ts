import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import type { RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerApi } from '../src/server/docker.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { setupChecks } from '../src/server/setup-check.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/** One auto-all stack `app` on 1.0.0. `acts` names every Docker call that changes something. */
function rig(t: TestContext, watchOnly = true) {
  const dir = tmpDir(t, 'quietus-u02-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'app', 'services:\n  web:\n    image: example/app:1.0.0\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'), '', { watchOnly });
  db.upsertDiscoveredContainers([makeContainer({ name: 'app', stackName: 'app', serviceName: 'web', image: 'example/app:1.0.0', currentTag: '1.0.0', composeFile: composePath })]);
  db.updateStack('app', { tier: 'auto-all', tags: ['blue-green'], startupGraceSec: 1 });
  const acts: string[] = [];
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async (image) => {
      acts.push(`pull ${image}`);
      return 'pulled';
    },
    composeUp: async () => {
      acts.push('up');
      return 'up';
    },
    serviceShape: async () => new Map(),
    listContainers: async () => db.getStack('app')?.containers ?? [],
  });
  const cfg: RuntimeConfig = {
    port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader: '', dbPath: path.join(dir, 'quietus.db'),
  };
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl, {
    exec: async (_file, args) => {
      acts.push(`docker ${args[0]}`);
      return { stdout: '', stderr: '' };
    },
    selfRef: 'self',
  });
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const { app } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
  /** What WUD posts when the app has a new version; resolves when the update it started (if any) is over. */
  const event = async (tag: string) => {
    const res = await app.request('/api/webhooks/watcher/wud', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': db.getSettings().watcherWebhookSecret },
      body: JSON.stringify({ name: 'app', image: { name: 'example/app', tag: { value: '1.0.0' } }, result: { tag }, updateAvailable: true }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    for (let i = 0; i < 500 && locks.isStackLocked('app'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(locks.isStackLocked('app'), null, 'the update never finished');
  };
  const would = () => db.listWorkLogs(100).map((l) => l.summary).filter((s) => s.startsWith('Watch-only: would have'));
  return { dir, db, acts, updater, backups, worker, event, would };
}

describe('U02: watch-only', () => {
  it('a watcher event for an auto-all stack writes one "would have" row and runs nothing, however often it is seen', async (t) => {
    const r = rig(t);
    await r.event('1.1.0');
    await r.event('1.1.0');
    await r.updater.runDueWindowedUpdates();
    await r.updater.runDueWindowedUpdates();
    assert.deepEqual(r.acts, []);
    assert.deepEqual(r.would(), ['Watch-only: would have updated web to 1.1.0']);
    assert.equal(r.db.getStack('app')?.pendingUpdate?.newTag, '1.1.0', 'the update stays pending');
    assert.deepEqual(r.db.listQueue(10), [], 'no fix job for an update that did not run');
  });

  it('turning it off lets the waiting update run at the next scheduler tick', async (t) => {
    const r = rig(t);
    await r.event('1.1.0');
    r.db.updateSettings({ watchOnly: false });
    await r.updater.runDueWindowedUpdates();
    assert.ok(r.acts.includes('up'), `nothing ran: ${r.acts.join(', ')}`);
  });

  it("the owner's click still updates", async (t) => {
    const r = rig(t);
    const res = await r.updater.executeUpdate(r.db.getStack('app')!, 'web', '1.1.0', undefined, { clicked: true });
    assert.equal(res.ok, true, res.message);
    assert.ok(r.acts.includes('up'));
    assert.deepEqual(r.would(), []);
  });

  it('a failing stack queues no agent and is said once a day, whatever the reason reads like; the owner can still ask', (t) => {
    const r = rig(t);
    assert.equal(r.db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'Health failure (app): exited 1' }), null);
    assert.equal(r.db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'Docker event die on app' }), null);
    assert.deepEqual(r.would(), ['Watch-only: would have sent an agent to fix app']);
    assert.ok(r.db.enqueue({ stackName: 'app', kind: 'manual-task', summary: 'look at it' }), 'a manual task is queued');
    assert.ok(r.db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'fix it', actor: 'admin' }), "an admin's job is queued");
  });

  it('a job queued before the switch is cancelled, not run', async (t) => {
    const r = rig(t, false);
    const job = r.db.enqueue({ stackName: 'app', kind: 'health-fix', summary: 'Health failure (app): exited 1' })!;
    r.db.updateSettings({ watchOnly: true });
    await r.worker.tick();
    const after = r.db.listQueue(10).find((q) => q.id === job.id) ?? r.db.getQueueItem(job.id);
    assert.equal(after?.status, 'cancelled');
    assert.deepEqual(r.acts, []);
  });

  it('a due scheduled backup is said, not made, and is still due when watch-only goes off', async (t) => {
    const r = rig(t);
    r.db.updateStack('app', { backupSchedule: 'every-12h' });
    let made = 0;
    r.backups.createBackup = async () => {
      made += 1;
      return null;
    };
    await r.backups.runDueScheduledBackups();
    await r.backups.runDueScheduledBackups();
    assert.equal(made, 0);
    assert.deepEqual(r.would(), ['Watch-only: would have made the scheduled backup of app']);
    r.db.updateSettings({ watchOnly: false });
    await r.backups.runDueScheduledBackups();
    assert.equal(made, 1);
  });

  it('only a new database starts watch-only; one that exists keeps acting', (t) => {
    const dir = tmpDir(t, 'quietus-u02-db-');
    const fresh = path.join(dir, 'fresh.db');
    assert.equal(new QuietusDB(fresh, '', { watchOnly: true }).getSettings().watchOnly, true);
    const old = path.join(dir, 'old.db');
    const before = new QuietusDB(old);
    // As an older version wrote it: no such setting at all.
    before.sqlite.prepare("UPDATE settings SET value_json = json_remove(value_json, '$.watchOnly') WHERE key = 'main'").run();
    assert.equal(new QuietusDB(old, '', { watchOnly: true }).getSettings().watchOnly, false);
  });
});

describe('U02: the startup check', () => {
  const image = 'ghcr.io/judgebreddd/quietus-agent:latest';
  /** Everything right; each test breaks one thing. */
  async function check(t: TestContext, broken: { docker?: Partial<DockerApi>; stacksDir?: string; backupsDir?: (dir: string) => string; free?: number } = {}) {
    const dir = tmpDir(t, 'quietus-u02-check-');
    const db = new QuietusDB(path.join(dir, 'q.db'));
    const docker = new UnlockedFakeDocker({
      ping: async () => true,
      checkOwnStacksMount: async () => ({ ok: true }),
      listImages: async () => [{ id: 'sha256:1', repoTags: [image], sizeBytes: 1, createdAt: new Date(0).toISOString() }],
      ...broken.docker,
    });
    const checks = await setupChecks({ db, docker, stacksDir: broken.stacksDir ?? dir, backupsDir: broken.backupsDir?.(dir) ?? path.join(dir, 'backups'), freeBytes: () => broken.free ?? 50 * 1024 ** 3, agents: true });
    return { dir, checks, bad: checks.filter((c) => !c.ok) };
  }

  it('all right: four lines, none failed, and nothing left in the backups folder', async (t) => {
    const { dir, checks, bad } = await check(t);
    assert.deepEqual(checks.map((c) => c.id), ['docker', 'stacks', 'backups', 'agent-image']);
    assert.deepEqual(bad, []);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), []);
  });

  it('Docker down: one message, and no check that needs Docker repeats it', async (t) => {
    const { checks, bad } = await check(t, { docker: { ping: async () => false } });
    assert.deepEqual(checks.map((c) => c.id), ['docker', 'backups']);
    assert.match(bad[0]!.message, /cannot reach Docker/);
  });

  it('a stacks folder mounted at another path, and one that is not there', async (t) => {
    const other = await check(t, { docker: { checkOwnStacksMount: async () => ({ ok: false, message: 'mounted at /srv, not /stacks' }) } });
    assert.deepEqual(other.bad.map((c) => [c.id, c.message]), [['stacks', 'mounted at /srv, not /stacks']]);
    const gone = await check(t, { stacksDir: '/no/such/folder' });
    assert.match(gone.bad[0]!.message, /does not exist/);
  });

  it('a backups folder that cannot be written, and one that is full', async (t) => {
    const blocked = await check(t, {
      backupsDir: (dir) => {
        fs.writeFileSync(path.join(dir, 'file'), '');
        return path.join(dir, 'file', 'backups');
      },
    });
    assert.deepEqual(blocked.bad.map((c) => c.id), ['backups']);
    assert.match(blocked.bad[0]!.message, /cannot write/);
    const full = await check(t, { free: 100 * 1024 ** 2 });
    assert.match(full.bad[0]!.message, /almost full: 0\.1 GB free/);
  });

  it('no agent image: the command that gets it', async (t) => {
    const { bad } = await check(t, { docker: { listImages: async () => [] } });
    assert.deepEqual(bad.map((c) => c.id), ['agent-image']);
    assert.ok(bad[0]!.message.includes(`docker pull ${image}`));
  });
});
