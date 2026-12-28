import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createApp } from '../../src/server/app.js';
import { hashPassword } from '../../src/server/auth.js';
import { BackupManager } from '../../src/server/backups.js';
import { createStackOnDisk } from '../../src/server/compose.js';
import type { RuntimeConfig } from '../../src/server/config.js';
import { QuietusDB } from '../../src/server/db.js';
import type { DockerApi } from '../../src/server/docker.js';
import { IdempotencyCache, OperationLockManager } from '../../src/server/locks.js';
import { HealthMonitor } from '../../src/server/monitor.js';
import { WorkQueueWorker } from '../../src/server/queue.js';
import { EventHub } from '../../src/server/sse.js';
import { StackUpdater } from '../../src/server/updater.js';
import { FakeDocker } from './fake-docker.js';
import { makeContainer } from './make-stack.js';
import { tmpDir } from './tmp.js';

/** Docker calls that only read; any other call on a refusal is a side effect (C02 fix round, ROOT C). */
export const DOCKER_READS: ReadonlySet<keyof DockerApi> = new Set<keyof DockerApi>([
  'ping', 'listContainers', 'listVolumes', 'listOrphanVolumes', 'listNetworks', 'inspectContainer', 'getContainerLogs', 'listImages',
  'listImageUsage', 'collectStatsSnapshot', 'composeConfigValidate', 'composeServiceImages', 'checkOwnStacksMount', 'selfView', 'resolveOnHost',
  'imageRepoDigests', 'imageVersion', 'listeningPorts', 'finishedAt',
]);

export const VAULT_IMAGE_ID = 'sha256:5a1ed0c0ffee5a1ed0c0ffee5a1ed0c0ffee5a1ed0c0ffee5a1ed0c0ffee5a1e';

/**
 * The whole app over one protected stack `vault` (running, on disk) and one plain stack `plain` (running, on disk),
 * with a session, a full-access operator key and an agent token for vault (apiTier L3: every agent action passes the
 * tier check, so the guard is what answers).
 */
export async function protectedRig(t: TestContext, dockerOverrides: Partial<DockerApi> = {}) {
  const dir = tmpDir(t, 'quietus-guard-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'vault', 'services:\n  web:\n    image: nginx:1.25.0\n');
  fs.writeFileSync(path.join(stacksDir, 'vault', 'docker-compose.yml.bak'), 'services:\n  web:\n    image: nginx:1.24.0\n');
  const plainPath = createStackOnDisk(stacksDir, 'plain', 'services:\n  app:\n    image: busybox:1.36\n');
  const web = makeContainer({ name: 'vault-web', stackName: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: composePath });
  const app = makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: 'busybox:1.36', currentTag: '1.36', composeFile: plainPath });
  const docker = new FakeDocker({
    listContainers: async () => [web, app],
    restartContainer: async () => undefined,
    composeDown: async () => 'down',
    composeUp: async () => 'up',
    composePurge: async () => 'purged',
    composeRestart: async () => 'restarted',
    composePull: async () => 'pulled',
    containerLifecycle: async () => 'ok',
    listVolumes: async () => [],
    listNetworks: async () => [],
    listImages: async () => [
      { id: VAULT_IMAGE_ID, repoTags: ['nginx:1.25.0'], sizeBytes: 1, createdAt: new Date(0).toISOString() },
      { id: 'sha256:b0b0', repoTags: ['busybox:1.36'], sizeBytes: 1, createdAt: new Date(0).toISOString() },
    ],
    listImageUsage: async () => new Map([[VAULT_IMAGE_ID, ['vault-web']], ['sha256:b0b0', ['plain-app']]]),
    ...dockerOverrides,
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
  db.upsertDiscoveredContainers([web, app]);
  db.updateStack('vault', { tags: ['protected'], apiTier: 'L3' });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir);
  const events = new EventHub();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  const monitor = new HealthMonitor(db, docker, updater, () => undefined, cfg.stacksDir);
  const locks = new OperationLockManager();
  const built = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency: new IdempotencyCache(), worker, monitor });
  Reflect.set(worker, 'activeToken', { token: 'agent-tok', stackName: 'vault', queueId: 'q1' });
  const { rawKey } = db.createOperatorApiKey({ name: 'c02', scope: 'full-access', allowEnvAccess: false });
  const session = { Cookie: `quietus_session=${db.createSession('admin')}` };
  const send = (method: string, url: string, auth: Record<string, string>, body?: unknown, headers: Record<string, string> = {}) =>
    built.app.request(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...auth, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** Every file under stacksDir with its content: a refusal leaves this unchanged. */
  const files = (): string =>
    JSON.stringify(
      fs
        .readdirSync(stacksDir, { recursive: true })
        .map(String)
        .sort()
        .map((f) => {
          const p = path.join(stacksDir, f);
          return [f, fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : ''];
        }),
    );
  return {
    dir,
    cfg,
    locks,
    stacksDir,
    composePath,
    plainPath,
    db,
    docker,
    monitor,
    worker,
    updater,
    built,
    files,
    /** Docker calls since the last reset that are not reads. */
    sideEffects: () => docker.called().filter((m) => !DOCKER_READS.has(m)),
    resetCalls: () => {
      docker.calls.length = 0;
    },
    ui: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => send(method, url, session, body, headers),
    operator: (method: string, url: string, body?: unknown) => send(method, url, { Authorization: `Bearer ${rawKey}` }, body),
    agent: (body: unknown) => send('POST', '/api/agent/action', { Authorization: 'Bearer agent-tok' }, body),
    refusals: () => db.listWorkLogs(100).filter((l) => l.stackName === 'vault' && /^Refused /.test(l.summary)),
  };
}
