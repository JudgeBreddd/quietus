import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/auth.js';
import { BackupManager } from '../src/server/backups.js';
import { loadConfig, type RuntimeConfig } from '../src/server/config.js';
import { QuietusDB } from '../src/server/db.js';
import { IdempotencyCache, OperationLockManager } from '../src/server/locks.js';
import { HealthMonitor } from '../src/server/monitor.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { tmpDir } from './helpers/tmp.js';

// R18: QUIETUS_TRUST_PROXY_HEADER is read at every boot and is the only source; removing it turns header trust off.

/** One boot of Quietus over the database in `dir`, with the proxy header variable as given ('' = not set). */
function boot(dir: string, trustProxyHeader: string) {
  const cfg: RuntimeConfig = {
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    stacksDir: path.join(dir, 'stacks'),
    backupsDir: path.join(dir, 'backups'),
    dockerSocket: path.join(dir, 'no-docker.sock'),
    publicUrl: 'http://127.0.0.1:1',
    trustProxyHeader,
    dbPath: path.join(dir, 'quietus.db'),
  };
  const db = new QuietusDB(cfg.dbPath, cfg.trustProxyHeader);
  const docker = new FakeDocker({ ping: async () => true });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const { app } = createApp({ cfg, db, docker, backups, updater, events, locks: new OperationLockManager(), idempotency: new IdempotencyCache(), worker, monitor });
  const asProxyUser = () => app.request('/api/stacks', { headers: { 'Remote-User': 'admin' } });
  return { db, app, asProxyUser, close: () => db.sqlite.close() };
}

async function installed(t: TestContext) {
  const dir = tmpDir(t, 'quietus-r18-');
  const first = boot(dir, 'Remote-User');
  first.db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
  return { dir, first };
}

describe('R18: the proxy header is trusted only while its variable is set', () => {
  it('boot with the variable: a request with the header is logged in', async (t) => {
    const { first } = await installed(t);
    assert.equal((await first.asProxyUser()).status, 200);
    first.close();
  });

  it('boot with the variable, then boot without: the same request is unauthenticated', async (t) => {
    const { dir, first } = await installed(t);
    first.close();
    const second = boot(dir, '');
    t.after(second.close);
    assert.equal((await second.asProxyUser()).status, 401);
    assert.equal(second.db.getSettings().trustProxyHeader, '');
  });

  it('boot again with another header name: that name is the one trusted', async (t) => {
    const { dir, first } = await installed(t);
    first.close();
    const second = boot(dir, 'X-Auth-User');
    t.after(second.close);
    assert.equal((await second.asProxyUser()).status, 401);
    assert.equal((await second.app.request('/api/stacks', { headers: { 'X-Auth-User': 'admin' } })).status, 200);
  });

  it('a settings save cannot turn header trust on', async (t) => {
    const dir = tmpDir(t, 'quietus-r18-');
    const q = boot(dir, '');
    t.after(q.close);
    q.db.createAdminUserIfEmpty('admin', await hashPassword('correct-horse-battery'));
    const session = { Cookie: `quietus_session=${q.db.createSession('admin')}`, 'Content-Type': 'application/json' };
    const res = await q.app.request('/api/settings', { method: 'PATCH', headers: session, body: JSON.stringify({ trustProxyHeader: 'Remote-User' }) });
    assert.ok(res.status < 500, `PATCH answered ${res.status}`);
    assert.equal((await q.asProxyUser()).status, 401);
    assert.equal(q.db.getSettings().trustProxyHeader, '');
  });

  it('a settings row written by the old code (header copied in) still loads, without the header', async (t) => {
    const dir = tmpDir(t, 'quietus-r18-');
    const dbPath = path.join(dir, 'quietus.db');
    // The old shape: the whole settings object under key 'main', trustProxyHeader copied in at first boot.
    const old = new DatabaseSync(dbPath);
    old.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
    old.prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)').run('main', JSON.stringify({ trustProxyHeader: 'Remote-User', maxBatchSize: 7, watcherWebhookSecret: 'old-secret' }));
    old.close();
    const q = boot(dir, '');
    t.after(q.close);
    const s = q.db.getSettings();
    assert.equal(s.trustProxyHeader, '');
    assert.equal(s.maxBatchSize, 7);
    assert.equal(s.watcherWebhookSecret, 'old-secret');
  });

  it('loadConfig logs one warning naming the risk when the variable is set', (t) => {
    const lines: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    const before = process.env.QUIETUS_TRUST_PROXY_HEADER;
    t.after(() => {
      if (before === undefined) delete process.env.QUIETUS_TRUST_PROXY_HEADER;
      else process.env.QUIETUS_TRUST_PROXY_HEADER = before;
    });
    process.env.QUIETUS_TRUST_PROXY_HEADER = 'Remote-User';
    assert.equal(loadConfig().trustProxyHeader, 'Remote-User');
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /Remote-User/);
    assert.match(lines[0] ?? '', /directly/);
    delete process.env.QUIETUS_TRUST_PROXY_HEADER;
    lines.length = 0;
    loadConfig();
    assert.deepEqual(lines, []);
  });
});
