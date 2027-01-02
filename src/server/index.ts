import { createAdaptorServer, serve } from '@hono/node-server';
import fs from 'node:fs';
import type net from 'node:net';
import { wireAskAgent } from './agent-session.js';
import { createApp } from './app.js';
import { fileGuardNote, reportForeignOverrides } from './guard.js';
import { schedulersOff, startBackground } from './background.js';
import { BackupManager } from './backups.js';
import { dataSnapshot } from './data-check.js';
import { loadConfig } from './config.js';
import { QuietusDB } from './db.js';
import { DockerClient, selfProbe } from './docker.js';
import { IdempotencyCache, OperationLockManager } from './locks.js';
import { door } from './link/door.js';
import { joinKey, LinkHelper } from './link/helper.js';
import { OwnUpdate } from './link/update.js';
import { MachineStore } from './link/machines.js';
import { LinkMain } from './link/main.js';
import { HealthMonitor } from './monitor.js';
import { WorkQueueWorker } from './queue.js';
import { dockerCli } from './rehearsal/helper.js';
import { RecipeStore } from './rehearsal/recipe.js';
import { liveProof } from './rehearsal/runner.js';
import { runAs } from './request-scope.js';
import { SANDBOX_API_ALIAS } from './sandbox.js';
import { EventHub } from './sse.js';
import { stopper } from './stop.js';
import { StackUpdater } from './updater.js';

// P15-0: read before anything else, so a mistyped QUIETUS_SCHEDULERS stops the start before any boot work.
const off = schedulersOff();
const cfg = loadConfig();
// A helper works for a main Quietus elsewhere: no screen, no login of any kind, and only the link may ask it anything.
const join = joinKey(process.env, cfg.dataDir);
if (join) cfg.trustProxyHeader = '';
const db = new QuietusDB(cfg.dbPath, cfg.trustProxyHeader, { watchOnly: true });
const docker = new DockerClient(cfg.dockerSocket, () => db.listStacks(), {
  declared: db,
  note: fileGuardNote(db),
  trustedWriters: () => db.getSettings().trustedWriters,
});
// C01-ui final: the stack locks go in before anything (scheduler, boot sweep, a route) can start a stack; unwired, every up refuses.
const locks = new OperationLockManager();
docker.setStackLocks(locks);
// C02 fix round, ROOT B: a stored compose override outside its stack's folder is ignored from now on; say so once per boot.
for (const name of reportForeignOverrides(db, cfg.stacksDir)) console.warn(`[quietus] ignoring the compose override of ${name}: it is outside its folder`);
void docker.checkOwnStacksMount(cfg.stacksDir).then((r) => (r.ok ? r.warning && console.warn(`[quietus] ${r.warning}`) : console.error(`[quietus] ${r.message}`)));
// C05 round 3 P2-5: read every protected stack's compose config once now, so a broken one shows in its work log at startup.
void docker.checkProtectedConfigs(cfg.stacksDir).catch((e: unknown) => console.error(`[quietus] could not read the protected stacks' compose configs: ${e instanceof Error ? e.message : String(e)}`));
const backups = new BackupManager(db, docker, cfg.backupsDir);
backups.noteEveryMountOnce();
const updater = new StackUpdater(db, docker, backups, cfg.stacksDir, undefined, locks);
updater.publicUrl = cfg.publicUrl;
backups.alert = (s, reason) => updater.escalate({ stackName: s.name, tier: s.tier, apiTier: s.apiTier, reason, uiUrl: cfg.publicUrl }, 'backup-failed').catch(() => undefined);
// Spec a9: before an auto-update the stack's latest recipe decides (stale, unsupported or costly = the owner's call).
updater.useRecipes({
  store: new RecipeStore(db.sqlite),
  liveProof: (stack, service, from) => liveProof(dockerCli, cfg.stacksDir, stack, service, db.getSettings().rehearsalSecretNames, from),
  policy: () => db.getSettings().costlyRecipePolicy ?? 'wait',
  dataCheck: (stack) => dataSnapshot(docker, stack),
});
const events = new EventHub();
const idempotency = new IdempotencyCache();
// The sandbox reaches Quietus by this alias on its own per-run network (sandbox.ts), never through the host.
const internalApiUrl = `http://${SANDBOX_API_ALIAS}:${cfg.port}`;
const worker = new WorkQueueWorker(db, docker, updater, events, internalApiUrl, cfg.publicUrl);
const monitor = new HealthMonitor(db, docker, updater, () => events.broadcast('state', { at: Date.now() }), cfg.stacksDir);

const link = join ? undefined : new LinkMain(new MachineStore(db.sqlite), cfg.dataDir);
const { app, refreshStatsCache, syncWudFromApi, checkFloatingTags, briefings, agentSessions, recipes, moves, moveScheduler, fleet } = createApp({ cfg, db, docker, backups, updater, events, locks, idempotency, worker, monitor, ...(link ? { link } : { helper: true }) });
// C05 step 4: the failure ladder asks an agent on a copy, only with `agentOnFailedUpdate` on and a provider that can run.
wireAskAgent(updater, agentSessions, recipes, db);

const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string };
// Before anything can begin: while a helper is being replaced by a newer version, it starts nothing. Nothing asks for an update yet.
const ownUpdate = join ? new OwnUpdate({ docker, run: dockerCli, locks, backups, db, dataDir: cfg.dataDir, backupsDir: cfg.backupsDir, version, self: selfProbe().selfId }) : null;
ownUpdate?.atBoot();

// 0.3.0, first of all: an app a stop cut off in the middle of its move. Its lock is taken now, the work goes on behind the page.
const movesWhole = moves.recover().catch((e: unknown) => console.error(`[quietus] moves: ${e instanceof Error ? e.message : String(e)}`));

const stop = stopper({
  locks,
  quiet: () => {
    worker.stop();
    monitor.stop();
    backups.stopScheduler();
    updater.stopWindowScheduler();
  },
  busy: () => backups.busy,
  exit: () => process.exit(0),
});
// As the first process of its container Node gets no default for these, so Docker waited 10 seconds and killed it.
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// Before anything can start an update: queue updates a stop cut off (once each, R02).
updater.reportInterruptedUpdates();
// Every startup sweep and timer is started here, or none of them with QUIETUS_SCHEDULERS=off (read first thing, above).
await startBackground({
  stacksDir: cfg.stacksDir,
  windowTickMs: cfg.windowTickMs,
  db,
  docker,
  locks,
  monitor,
  worker,
  helper: join !== null,
  backups,
  updater,
  run: dockerCli,
  changed: () => events.broadcast('state', { at: Date.now() }),
  refreshStatsCache,
  syncWud: () => runAs('watcher:wud', () => syncWudFromApi(undefined, false)),
  checkFloatingTags,
  briefingTick: () => briefings.tick(),
  movesWhole,
  moveTick: () => moveScheduler.tick(),
  moveDaily: async () => {
    moveScheduler.longWaits();
    await moves.daily();
  },
  ...(fleet ? { machineTick: () => fleet.lookAll() } : {}),
}, off);

const listening = (info: net.AddressInfo) => console.log(`Quietus listening on http://${info.address}:${info.port} | Silence is the baseline.`);
if (join) {
  // For Docker's health check, and only from inside the container.
  serve({ fetch: app.fetch, port: cfg.port, hostname: '127.0.0.1' });
  void new LinkHelper({ key: join, dataDir: cfg.dataDir, version, fetch: app.fetch, changed: () => events.broadcast('state', { at: Date.now() }), linked: (on) => ownUpdate?.linked(on) }).dial();
} else if (link) {
  // Without it the other machines show as off; this one's own work goes on.
  if (link.store.list().length) await link.open().catch((e: unknown) => console.error(`[quietus] link: no other machine can connect: ${e instanceof Error ? e.message : String(e)}`));
  const server = createAdaptorServer({ fetch: app.fetch }) as net.Server;
  link.joining = door(server, link.take).joining;
  server.listen(cfg.port, cfg.host, () => listening(server.address() as net.AddressInfo));
}
