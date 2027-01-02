import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { type AppDeps, createApp } from '../../src/server/app.js';
import { BackupManager } from '../../src/server/backups.js';
import type { RuntimeConfig } from '../../src/server/config.js';
import { QuietusDB } from '../../src/server/db.js';
import type { DockerApi } from '../../src/server/docker.js';
import { MachineStore } from '../../src/server/link/machines.js';
import { LinkMain } from '../../src/server/link/main.js';
import { IdempotencyCache, OperationLockManager } from '../../src/server/locks.js';
import { HealthMonitor } from '../../src/server/monitor.js';
import { WorkQueueWorker } from '../../src/server/queue.js';
import { EventHub } from '../../src/server/sse.js';
import { StackUpdater } from '../../src/server/updater.js';
import { FakeDocker } from './fake-docker.js';
import { makeContainer } from './make-stack.js';
import { tmpDir } from './tmp.js';

/**
 * One whole Quietus with a stack (`app` unless named), over a Docker that only answers a ping: any other call is recorded and throws.
 * As a main one it has its link (`link`), as a helper none.
 */
export function wholeApp(t: TestContext, as: { helper?: boolean }, trustProxyHeader = '', stackName = 'app', times?: ConstructorParameters<typeof LinkMain>[2], answers: Partial<DockerApi> = {}, more: Partial<AppDeps> = {}) {
  const dir = tmpDir(t, 'quietus-whole-');
  const stacksDir = path.join(dir, 'stacks');
  fs.mkdirSync(path.join(stacksDir, stackName), { recursive: true });
  const composeFile = path.join(stacksDir, stackName, 'docker-compose.yml');
  fs.writeFileSync(composeFile, 'services:\n  web:\n    image: busybox\n');
  const cfg: RuntimeConfig = { port: 0, host: '127.0.0.1', dataDir: dir, stacksDir, backupsDir: path.join(dir, 'backups'), dockerSocket: path.join(dir, 'no.sock'), publicUrl: 'http://127.0.0.1:1', trustProxyHeader, dbPath: path.join(dir, 'q.db') };
  const db = new QuietusDB(cfg.dbPath, trustProxyHeader);
  db.upsertDiscoveredContainers([makeContainer({ name: `${stackName}-web`, stackName, serviceName: 'web', composeFile })]);
  db.updateSettings({ operatorApiEnabled: true });
  const docker = new FakeDocker({ ping: async () => true, ...answers });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, stacksDir, undefined, locks);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, stacksDir);
  const clientDist = path.join(dir, 'client');
  fs.mkdirSync(path.join(clientDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(clientDist, 'index.html'), 'the screen');
  const link = new LinkMain(new MachineStore(db.sqlite), dir, times);
  const built = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor, clientDist, ...(as.helper ? { helper: true } : { link }), ...more });
  return { dir, db, docker, built, events, link, locks, backups };
}
