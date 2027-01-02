import { getConnInfo } from '@hono/node-server/conninfo';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { MeResponse, OverviewResponse, QueueResponse, SettingsResponse, SetupCheckResponse, StackFilesResponse, StackResponse, StacksResponse } from '../shared/api.js';
import { AGENT_SETTINGS } from '../shared/types.js';
import type { ContainerRecord, FleetStatsSnapshot, ProviderEntry, HostImageInfo, HostImageStatus, OrphanVolumeInfo, PendingUpdate, StackImageInfo, StackRecord, WatcherKind } from '../shared/types.js';
import { createAgentApiRouter } from './agent-api.js';
import { createAgentRehearsalRouter } from './agent-rehearsal-api.js';
import { AgentSessions, type SandboxRunner, usableProviders } from './agent-session.js';
import { clearSessionCookie, hashPassword, loginClient, loginPace, LoginThrottle, requireAuth, resolveAuthenticatedUser, setSessionCookie, verifyPassword } from './auth.js';
import { BackupManager, clearHold } from './backups.js';
import { Briefings } from './briefing.js';
import {
  createValidatedStack,
  ForeignVolumesError,
  listComposeReferencedImages,
  listFileBackups,
  listStackFiles,
  previewOrApplyComposeLabels,
  readJailedStackFile,
  resolveStackComposePath,
  StackExistsError,
  saveStackFileChecked,
} from './compose.js';
import { ComposeNotStartedError, type ComposeTarget, ForeignVolumesRefusedError, RecipeUpRefusedError, StackBusyError, stackComposeTarget } from './compose-args.js';
import type { RuntimeConfig } from './config.js';
import { loginFolderMissing, pendingFor, QuietusDB, SECRET_SETTINGS } from './db.js';
import { helperGate, linkLevel } from './levels.js';
import { Fleet, fleetRoutes } from './link/fleet.js';
import type { LinkMain } from './link/main.js';
import { ownRoutes } from './link/own.js';
import { machineRoutes, passRoutes } from './link/routes.js';
import { ALERT_CHANNELS } from '../shared/alert-channels.js';
import { pingHeartbeat } from './monitor.js';
import { sendTestAlert } from './notify.js';
import { logActions } from './action-log.js';
import { reclaimedBytes } from './digest.js';
import { runAs } from './request-scope.js';
import type { DockerApi } from './docker.js';
import { enforceGuard, fileGuardNote, type GuardAction, guardStack, isProtected, LIFECYCLE_ACTION, logRefusal, protectedJobReason, updateStackGuarded } from './guard.js';
import { IdempotencyCache, OperationConflictError, OperationLockManager } from './locks.js';
import { HealthMonitor } from './monitor.js';
import { BodyRefusedError, parseImportDoc, parseSettingsPatch } from './body-schemas.js';
import { createOperatorApiRouter, withoutSecrets } from './operator-api.js';
import { WorkQueueWorker } from './queue.js';
import { dockerCli } from './rehearsal/helper.js';
import { RecipeStore } from './rehearsal/recipe.js';
import { createRehearsalRoutes } from './rehearsal/routes.js';
import { MoveManager } from './moves/manager.js';
import { createAgentMoveRouter } from './moves/agent-api.js';
import { moveNotes } from './moves/notes.js';
import { MoveScheduler, wantsMove } from './moves/scheduler.js';
import { moveMessages } from './moves/messages.js';
import { MoveStore } from './moves/store.js';
import { releaseLink, restoredBackup } from './moves/facts.js';
import { LOCK_KEY, RehearsalRunner, checkRehearsalDir, defaultSelfImage } from './rehearsal/runner.js';
import { RehearsalStore } from './rehearsal/store.js';
import { sablierUrlRefusal } from './sablier.js';
import { instanceId, SANDBOX_API_ALIAS, sandboxDataDir } from './sandbox.js';
import { PushAlerts, type PushOptions, type PushRefusal } from './push.js';
import { setupChecks } from './setup-check.js';
import { EventHub } from './sse.js';
import { mountClient } from './static.js';
import { buildComposeFromPatterns, extractHousePatterns } from './templates.js';
import { heldMessage, isFailedUpdate } from '../shared/failed-update.js';
import { enqueueUpdateFix, StackUpdater } from './updater.js';
import { versionTagFor } from './version-tag.js';
import { activeSkip, fixBeforeMajor, readTag, type ReadTag, stillSkipped, tagMoves, withSkip, withSkipEnded } from './skips.js';
import { checkContainerFloating, type FloatingCheck, imageFloats, type ImageRef, indexDigests, indexVersion, limitConcurrency, parseImageRef, recordFloatingChecks, remoteDigest, type RemoteDigest } from './registry.js';
import { databaseHold } from './database-guard.js';
import { containerDbKind } from './rehearsal/mounts.js';
import { decideUpdateAction, detectInstalledWatchers, fetchReleaseNotesPreview, fetchWudUpdates, isWithinUpdateWindow, type NormalizedWatcherEvent, parseWatcherPayload, type UpdateActionDecision } from './watchers.js';
import { redactSecrets } from '../shared/redact.js';
import { stackRedactor } from './known-secrets.js';
import { whyOf } from './why.js';

/** Characters of a command's output shown to the owner; the end is kept. */
const EXEC_OUTPUT_MAX = 100_000;


const skipBody = z.object({
  serviceName: z.string().min(1).max(200),
  newTag: z.string().min(1).max(200),
  reason: z.string().trim().min(1).max(1000),
  // Today counts, whatever the browser's time zone.
  reviewOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => Date.parse(d) > Date.now() - 2 * 86_400_000),
});

export interface AppDeps {
  cfg: RuntimeConfig;
  db: QuietusDB;
  docker: DockerApi;
  backups: BackupManager;
  updater: StackUpdater;
  events: EventHub;
  locks: OperationLockManager;
  idempotency: IdempotencyCache;
  worker: WorkQueueWorker;
  monitor: HealthMonitor;
  /** Tests inject a runner with a fake docker. */
  rehearsalRunner?: RehearsalRunner;
  /** Tests inject the sandbox an update briefing runs in. */
  briefingSandbox?: SandboxRunner;
  /** Tests inject the /proc/self/mountinfo the rehearsal dir check reads (a test sandbox's /tmp is its own overlay). */
  mountinfo?: string;
  /** Tests inject a stand-in push company, and a wait that does not wait. */
  push?: PushOptions;
  /** The built client folder; unset = dist/client under the working folder. The browser tests build into a temp folder. */
  clientDist?: string;
  /** This Quietus is a helper: no screen, and it answers only the link (levels.ts). */
  helper?: boolean;
  /** The machines this main Quietus works with. */
  link?: LinkMain;
}

type HostImage = Awaited<ReturnType<DockerApi['listImages']>>[number];

/**
 * Builds the Hono app and registers every route. Starts nothing: no timer, listener or Docker call
 * runs here (index.ts starts those), so a test can build it and call `app.request` directly.
 */
export function createApp(deps: AppDeps) {
  const { cfg, db, docker, backups, updater, events, locks, idempotency, worker, monitor } = deps;
  // R05: no compose up/restart or container start reaches a held stack, whichever route (UI, operator, agent, updater) asks.
  docker.setHoldCheck((name) => {
    const hold = db.getStack(name)?.hold;
    return hold ? heldMessage(name, hold) : null;
  });
  // C01-ui P2: every compose up of a stack (deploy, file save, bulk label recreate, operator API) runs under its lock.
  docker.setStackLocks(locks);
  const push = new PushAlerts(db, deps.push);
  updater.push = push;
  worker.push = push;

  // Background 60s cache for container CPU / RAM / volume stats so UI loads stay instant
  let cachedStats: FleetStatsSnapshot = { updatedAt: new Date(0).toISOString(), byContainer: {}, byStack: {} };
  let statsPolling = false;
  async function refreshStatsCache(): Promise<void> {
    if (statsPolling) return;
    statsPolling = true;
    try {
      const allContainers = db.listStacks().flatMap((s) => s.containers);
      if (allContainers.length > 0) {
        cachedStats = await docker.collectStatsSnapshot(allContainers);
      }
    } catch {
      // Keep previous snapshot on transient error
    } finally {
      statsPolling = false;
    }
  }

  /** U02: in watch-only nothing runs when the window opens, so the line must not promise it. */
  const deferredDetails = (windowTag: string | null) =>
    db.getSettings().watchOnly
      ? `Pending update stored. Watch-only is on, so nothing runs by itself when local machine time enters ${windowTag}.`
      : `Pending update stored; Quietus will execute automatically when local machine time enters ${windowTag}.`;

  const app = new Hono();
  if (deps.helper) app.use('*', helperGate());

  // Public health check
  app.get('/api/health', async (c) => {
    const dockerOk = await docker.ping();
    return c.json({
      ok: true,
      service: 'quietus',
      tagline: 'Silence is the baseline.',
      dockerConnected: dockerOk,
      setupRequired: !db.hasAdminUser(),
    });
  });

  // Auth endpoints
  app.get('/api/auth/me', (c) => {
    const setupRequired = !db.hasAdminUser();
    const user = setupRequired ? null : resolveAuthenticatedUser(c, db);
    const body: MeResponse = { setupRequired, authenticated: Boolean(user), username: user };
    return c.json(body);
  });

  app.post('/api/auth/setup', async (c) => {
    if (db.hasAdminUser()) return c.json({ error: 'already-initialized' }, 409);
    const schema = z.object({ username: z.string().min(2).max(64), password: z.string().min(8).max(128) });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-credentials' }, 400);
    const hash = await hashPassword(parsed.data.password);
    const created = db.createAdminUserIfEmpty(parsed.data.username, hash);
    if (!created) return c.json({ error: 'already-initialized' }, 409);
    const token = db.createSession(parsed.data.username);
    setSessionCookie(c, token);
    return c.json({ ok: true, username: parsed.data.username });
  });

  const loginThrottle = new LoginThrottle();
  /** Usernames with a slowed attempt waiting right now (at most one each). */
  const slowedNames = new Set<string>();
  app.post('/api/auth/login', async (c) => {
    const schema = z.object({ username: z.string().min(1).max(256), password: z.string().min(1) });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-credentials' }, 400);
    let socket = 'unknown';
    try {
      socket = getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      // No Node socket (app.request in tests): one shared address.
    }
    const addr = loginClient(c, socket, cfg.trustProxyHops ?? 0);
    const name = parsed.data.username.trim().toLowerCase();
    // One hard key: the address covers every username it tries (an address and username pair would add nothing).
    const hard = [`ip:${addr}`];
    const soft = `user:${name}`;
    const tooMany = (ms: number) => {
      const seconds = Math.ceil(ms / 1000);
      c.header('Retry-After', String(seconds));
      return c.json({ error: `Too many failed logins. Try again in ${seconds} seconds.` }, 429);
    };
    const waitMs = loginThrottle.lockedFor(hard);
    if (waitMs > 0) return tooMany(waitMs);
    const slowMs = loginThrottle.slowFor(soft);
    // Round 2: a slowed username lets one attempt through at a time; the rest are refused at once, so parallel guesses
    // from many addresses cannot all wait out the slow-down together.
    if (slowMs > 0) {
      if (slowedNames.has(soft)) return tooMany(slowMs);
      slowedNames.add(soft);
    }
    // Counted as a failure before anything awaits, so a burst of parallel guesses cannot all slip past the lock.
    loginThrottle.fail(hard, soft);
    try {
      if (slowMs > 0) await loginPace.sleep(slowMs);
      const user = db.getUserByUsername(parsed.data.username);
      if (!user || !(await verifyPassword(parsed.data.password, user.password_hash))) {
        return c.json({ error: 'invalid-credentials' }, 401);
      }
      loginThrottle.succeed([...hard, soft]);
      const token = db.createSession(user.username);
      setSessionCookie(c, token);
      return c.json({ ok: true, username: user.username });
    } finally {
      if (slowMs > 0) slowedNames.delete(soft);
    }
  });

  app.post('/api/auth/logout', (c) => {
    const token = getCookie(c, 'quietus_session');
    if (token) db.deleteSession(token);
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  // R21: a watcher sending the RIGHT secret in the URL while that is off is a setup that silently stopped working (an
  // upgrade turned the URL secret off). Say so: a work-log row and a console warning at most once an hour, and the last
  // time for the Settings notice. A wrong secret stays silent.
  let urlSecretRefusedAt: number | null = null;
  let urlSecretLoggedAt = -Infinity;
  const noteUrlSecretRefused = () => {
    urlSecretRefusedAt = Date.now();
    if (urlSecretRefusedAt - urlSecretLoggedAt < 60 * 60_000) return;
    urlSecretLoggedAt = urlSecretRefusedAt;
    const fix = 'Send it in the X-Quietus-Secret header (or Authorization: Bearer), or turn on "Accept the secret in the URL" in Settings.';
    console.warn(`[quietus] A watcher sent the right webhook secret in the URL (?secret=), which is turned off, so it was refused. ${fix}`);
    db.addWorkLog({ queueId: null, stackName: 'system', actor: 'quietus', provider: null, outcome: 'info', summary: 'Refused a watcher webhook: the secret came in the URL, which is turned off', details: fix });
  };

  // Pluggable detect-only watcher webhook (authenticated via shared watcher secret)
  // U05: what a delivery sets off, an auto-update that goes on after the answer too, is logged as this watcher's.
  app.post('/api/webhooks/watcher/:kind', (c, next) => runAs(`watcher:${c.req.param('kind')}`, next), async (c) => {
    const kind = c.req.param('kind') as WatcherKind;
    if (!['wud', 'diun', 'custom'].includes(kind)) return c.json({ error: 'unknown-watcher' }, 400);
    const settings = db.getSettings();
    const expected = settings.watcherWebhookSecret?.trim() ?? '';
    if (!expected) {
      return c.json({ error: 'webhook-secret-not-configured' }, 403);
    }
    // R21: the secret goes in a header (X-Quietus-Secret, or Authorization: Bearer for WUD's HTTP trigger). A URL secret
    // lands in proxy and access logs, so ?secret= counts only while webhookSecretInQuery is on. Any presented candidate
    // that matches is accepted (a proxy may add its own Authorization header in front of a valid ?secret=).
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1]?.trim();
    const querySecret = c.req.query('secret');
    const headers = [c.req.header('X-Quietus-Secret'), bearer].filter((v) => v !== undefined);
    const isSecret = (v: string) => {
      const a = Buffer.from(v);
      const b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    };
    const candidates = settings.webhookSecretInQuery && querySecret !== undefined ? [...headers, querySecret] : headers;
    if (!candidates.some(isSecret)) {
      if (querySecret !== undefined && !settings.webhookSecretInQuery && isSecret(querySecret)) noteUrlSecretRefused();
      if (headers.length === 0 && querySecret !== undefined && !settings.webhookSecretInQuery) {
        return c.json(
          { error: 'webhook-secret-in-url-off', message: 'Send the secret in the X-Quietus-Secret header, or turn on "Accept the secret in the URL" in Settings.' },
          401,
        );
      }
      return c.json({ error: 'invalid-webhook-secret' }, 401);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const sent = parseWatcherPayload(kind, body, db.getSettings().floatingTags);
    if (!sent) return c.json({ error: 'unparseable-watcher-payload' }, 400);

    const stack = db.listStacks().find(
      (s) => s.name === sent.containerName || s.containers.some((ct) => ct.name === sent.containerName),
    );
    if (!stack) return c.json({ ok: true, action: 'ignored-unknown-container', container: sent.containerName });

    const ctn = stack.containers.find((ct) => ct.name === sent.containerName) ?? stack.containers[0];
    const serviceName = ctn?.serviceName ?? stack.name;
    const ev = await withRegistryDigest(sent, ctn?.image ?? sent.image, stack.name, serviceName);
    if (await skippedByOwner(stack, serviceName, ctn?.image ?? ev.image, ev.newTag)) {
      return c.json({ ok: true, stack: stack.name, decision: 'skipped-by-owner', tag: ev.newTag });
    }
    if (fixBeforeMajor(pendingFor(db.getStack(stack.name), serviceName), ev)) {
      return c.json({ ok: true, stack: stack.name, decision: 'waits-for-smaller-update', tag: ev.newTag });
    }

    db.updateStack(stack.name, {
      pendingUpdate: {
        serviceName,
        containerName: ev.containerName,
        currentTag: ev.currentTag,
        newTag: ev.newTag,
        semverDiff: ev.semverDiff,
        watcher: ev.watcher,
        detectedAt: new Date().toISOString(),
        ...(ev.digest ? { digest: ev.digest } : {}),
      },
    });

    if (isFailedUpdate(db.getStack(stack.name) ?? stack, { serviceName, tag: ev.newTag, digest: ev.digest })) {
      // R02: this tag already failed and rolled back; only a newer tag or a manual update tries again.
      return c.json({ ok: true, stack: stack.name, decision: 'ignored-failed-tag', tag: ev.newTag });
    }
    const decision = decideUpdateAction(stack, ev);
    const held = decision === 'auto-update' ? guardStack(stack, 'auto-update', 'watcher') : { ok: true as const };
    if (!held.ok) {
      // C02: the pending update stays stored for a human click; logged once per pending update, not per delivery.
      const prev = pendingFor(stack, serviceName);
      const sameUpdate = prev && prev.containerName === ev.containerName && prev.newTag === ev.newTag && (prev.digest ?? null) === (ev.digest ?? null);
      if (!sameUpdate) logRefusal(db, stack, 'auto-update', 'watcher', `${held.reason}; ${ev.currentTag} -> ${ev.newTag} stays pending`);
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, stack: stack.name, decision: 'held-protected', semverDiff: ev.semverDiff });
    }
    if (decision === 'auto-update') {
      const win = isWithinUpdateWindow(stack.tags);
      if (!win.allowed) {
        db.addWorkLog({
          queueId: null,
          stackName: stack.name,
          actor: 'quietus',
          provider: null,
          outcome: 'info',
          summary: `Deferred auto-update ${ev.currentTag} -> ${ev.newTag} until update window (${win.windowTag})`,
          details: deferredDetails(win.windowTag),
        });
      } else if (locks.isStackLocked(stack.name)) {
        return c.json({ ok: true, stack: stack.name, decision: 'deduplicated-in-flight', semverDiff: ev.semverDiff });
      } else {
        void locks
          .withStackLock(stack.name, 'auto-update', () => updater.executeUpdate(stack, serviceName, ev.newTag, ev.digest))
          .then((res) => {
            // A recipe hold is not a failure, and a ladder alert is the last word (enqueueUpdateFix).
            enqueueUpdateFix(db, res, {
              actor: 'watcher',
              stackName: stack.name,
              containerName: ev.containerName,
              kind: 'health-fix',
              summary: `Auto-update ${ev.currentTag} -> ${ev.newTag} failed: ${res.message}`,
              payload: { ...ev, error: res.message },
            });
            events.broadcast('state', { at: Date.now() });
          })
          .catch((err) => {
            if (err instanceof OperationConflictError) return;
            db.addWorkLog({
              queueId: null,
              stackName: stack.name,
              actor: 'quietus',
              provider: null,
              outcome: 'error',
              summary: `Auto-update ${ev.currentTag} -> ${ev.newTag} failed before applying`,
              details: err instanceof Error ? err.message : String(err),
            });
            events.broadcast('state', { at: Date.now() });
          });
      }
    } else if (forAgent(decision)) {
      db.queueAgentUpdate(stack.name, serviceName, ev);
    }

    events.broadcast('state', { at: Date.now() });
    return c.json({ ok: true, stack: stack.name, decision, semverDiff: ev.semverDiff });
  });

  // Scoped agent API (bearer-token per active sandbox run)
  app.use('/api/agent/*', (_c, next) => runAs('agent', next));
  app.route('/api/agent', createAgentApiRouter({ db, docker, backups, updater, worker, events, stacksDir: cfg.stacksDir, locks }));
  // C05: a rehearsal token's API, one copy's containers only; apart from /api/agent so no live route ever sees it.
  // C05 part 2: the agent sessions are built with the rehearsal runner below; the router reads them when a request comes.
  let agentSessions: AgentSessions | undefined;
  app.route('/api/agent-rehearsal', createAgentRehearsalRouter({ db, docker, worker, stacksDir: cfg.stacksDir, sessions: () => agentSessions }));
  // 0.3.0: an agent that looks for a move; the same kind of token, its own two containers.
  let moves: MoveManager | undefined;
  let moveScheduler: MoveScheduler | undefined;
  /** With moves off (no rehearsal folder) a database's new major goes to the agent, as before 0.3.0. */
  const forAgent = (d: UpdateActionDecision): boolean => d === 'queue-agent' || (d === 'move' && (!moveScheduler || moveScheduler.off() !== null));
  app.route('/api/agent-move', createAgentMoveRouter({ worker, sessions: () => moves?.sessions }));

  // External Operator API (disabled by default; SHA-256 scoped API keys)
  app.route('/api/v1', createOperatorApiRouter({ db, docker, events, stacksDir: cfg.stacksDir, locks }));

  // Protected operator dashboard API
  const uiApi = new Hono();
  uiApi.use('*', requireAuth(db));
  // C02 round 3: a typed name in the URL is refused, not ignored, so a caller learns where it goes.
  uiApi.use('*', async (c, next) => {
    if (![...new URL(c.req.url).searchParams.keys()].some((k) => k.toLowerCase() === 'confirmname')) return next();
    return c.json({ error: 'The typed stack name goes in the X-Confirm-Name header or the JSON body (confirmName), never the URL: URLs end up in proxy and browser logs. Nothing was done.' }, 400);
  });

  // Before the work log: the machine that does it writes it down.
  if (deps.link) uiApi.route('/', passRoutes(deps.link));

  uiApi.use('*', logActions(db, '/api', (c) => String(c.get('user'))));
  if (deps.link) uiApi.route('/', machineRoutes(deps.link));
  if (deps.helper) uiApi.route('/', ownRoutes({ docker, locks, backups }));
  const fleet = deps.link && new Fleet(deps.link, db.sqlite, () => ({ stacks: stacksForUi(), queue: db.listQueue(100) }), () => events.broadcast('machines', { at: Date.now() }));
  if (fleet) uiApi.route('/', fleetRoutes(fleet));

  /**
   * C02: the typed stack name, from the `X-Confirm-Name` header (any route, DELETE included) or the JSON body's
   * `confirmName`. Never the query string: URLs end up in proxy and browser logs.
   */
  async function confirmNameOf(c: Context): Promise<string | undefined> {
    const h = c.req.header('X-Confirm-Name');
    if (h) return h;
    const body = (await c.req.json().catch(() => null)) as { confirmName?: unknown } | null;
    return typeof body?.confirmName === 'string' ? body.confirmName : undefined;
  }
  /** C02: null when the admin may go ahead, else the refusal response (already in the work log). */
  async function adminGuard(c: Context, stack: StackRecord, action: GuardAction, typed?: string) {
    const refused = enforceGuard(db, stack, action, 'admin', typed ?? (await confirmNameOf(c)));
    return refused ? c.json(refused.body, refused.status) : null;
  }

  uiApi.get('/overview', (c) => {
    const body: OverviewResponse = {
      metrics: { ...db.getOverviewMetrics(), backupPileUp: backups.pileUp() },
      unassigned: stacksFor(c, db.listStacks().filter((s) => s.tier === 'unassigned')),
      activeQueue: db.listQueue(10),
      recentLogs: db.listWorkLogs(15),
      backups: db.listBackups(),
    };
    return c.json(body);
  });

  /**
   * 0.2.2: one digest per image. For a new image under the same tag WUD names this machine's platform digest, and the
   * registry check names the tag's (the index of all platforms): the same image looked like two updates, and one that was
   * installed looked new. The registry's answer is used for both. When it gives none, the digest already known for this
   * tag stands (the waiting update's, or a failed one's): the watcher's own would make the same image look new.
   */
  async function withRegistryDigest(ev: NormalizedWatcherEvent, image: string, stackName: string, serviceName: string): Promise<NormalizedWatcherEvent> {
    if (!ev.digest || ev.currentTag !== ev.newTag || ev.watcher === 'custom') return ev;
    const r = await remoteDigest({ ...parseImageRef(image), tag: ev.newTag }).catch((err: unknown): RemoteDigest => ({ error: String(err) }));
    const stack = db.getStack(stackName);
    const failed = stack?.failedUpdates?.filter((f) => f.serviceName === serviceName && f.tag === ev.newTag && f.digest) ?? [];
    if (!('digest' in r)) {
      const held = pendingFor(stack, serviceName);
      const known = (held?.newTag === ev.newTag && held.containerName === ev.containerName ? held.digest : undefined) ?? failed.at(-1)?.digest;
      return known ? { ...ev, digest: known } : ev;
    }
    // A failure recorded by the watcher's digest is the same image: it keeps blocking under the registry's.
    if (r.digest !== ev.digest && failed.some((f) => f.digest === ev.digest)) {
      db.updateStack(stackName, { failedUpdates: stack!.failedUpdates!.map((f) => (failed.includes(f) && f.digest === ev.digest ? { ...f, digest: r.digest } : f)) });
    }
    return { ...ev, digest: r.digest };
  }

  /**
   * 0.2.2: whether the owner skipped this update. One that moved on (19.1 behind the tag of a skipped 19.0) ends its skip,
   * so the update is offered again with the reason beside it. Every path that stores a watcher's update asks this first.
   */
  async function skippedByOwner(stack: StackRecord, serviceName: string, image: string, newTag: string, read: ReadTag = readTag): Promise<boolean> {
    const skip = activeSkip(stack, serviceName, newTag);
    if (!skip) return false;
    if (await stillSkipped(skip, image, db.getSettings().floatingTags, read)) return true;
    // Read again: the owner may have ended or renewed it during the lookup.
    const now = db.getStack(stack.name);
    if (activeSkip(now ?? stack, serviceName, newTag)?.skippedAt !== skip.skippedAt) return true;
    db.updateStack(stack.name, { skippedUpdates: withSkipEnded(now?.skippedUpdates ?? [], serviceName, newTag, 'newer-version') });
    return false;
  }

  // C03: every container says whether it runs a floating tag (the row's note), by the registry check's own decision.
  // 0.2.2: an open page follows an operation as it starts, moves on and ends. One that stopped containers for its backup
  // looks at Docker again when it ends, so none is shown as crashed from a look taken while it was down.
  locks.onChange = (_stack, { ended, stopped }) => {
    events.broadcast('state', { at: Date.now() });
    if (ended && stopped.length) void monitor.syncAndCheck().then(() => events.broadcast('state', { at: Date.now() }));
  };

  /** Every way to start an agent asks here. None can run on a helper, whatever its settings say. */
  const providers = (): ProviderEntry[] => (deps.helper ? [] : usableProviders(db.getSettings()));

  // 0.2.2: an agent reads up on an update for the owner. One at a time, and never beside another agent's run.
  const briefings = new Briefings({
    db,
    providers,
    docker,
    stacksDir: cfg.stacksDir,
    apiBaseUrl: `http://${SANDBOX_API_ALIAS}:${cfg.port}`,
    busy: () => {
      if (db.listQueue(20).some((q) => q.status === 'running')) return 'An agent is working on an update. Try again when it has finished.';
      return locks.isGlobalLocked(LOCK_KEY) ? 'A rehearsal is running. Try again when it has finished.' : null;
    },
    changed: () => events.broadcast('state', { at: Date.now() }),
    ...(deps.briefingSandbox ? { runSandbox: deps.briefingSandbox } : {}),
  });

  /** Over the link below "Everything", a stack goes without what can hold a secret. Every answer that carries one goes through here. */
  const stacksFor = (c: Context, stacks: StackRecord[]): StackRecord[] => ((linkLevel(c) ?? 'everything') === 'everything' ? stacks : stacks.map(withoutSecrets));

  function stacksForUi(): StackRecord[] {
    const tags = db.getSettings().floatingTags;
    const lastUpdates = db.lastUpdates();
    return db.listStacks().map((s) => {
      const activity = locks.activity(s.name);
      const lastUpdate = lastUpdates.get(s.name);
      const briefingNow = briefings.now(s.name);
      // c04-ui round 2 P3: the button's label (Review and approve) reads this; the click's 409 decides.
      const pendingUpdates = (s.pendingUpdates ?? []).map((p) => {
        const held = databaseHold(s, p);
        const wait = moveScheduler?.wait(s, p);
        return { ...p, ...(updater.recipeCosts(s.name, p.serviceName) ? { recipeCosts: true } : {}), ...(held ? { databaseHold: held } : {}), ...(wait ? { wait } : {}), ...(moveScheduler ? { mark: moveScheduler.mark(s, p, updater.recipeWaits(s, p.serviceName)) } : {}), ...(moveScheduler && !moveScheduler.off() && wantsMove(s, p) ? { move: true } : {}) };
      });
      return {
        ...s,
        containers: s.containers.map((ctn) => ({ ...ctn, floating: imageFloats(ctn.image, tags), database: containerDbKind(ctn) !== null })),
        pendingUpdates,
        pendingUpdate: pendingUpdates[0] ?? s.pendingUpdate,
        ...(activity ? { activity } : {}),
        ...(lastUpdate ? { lastUpdate } : {}),
        ...(briefingNow ? { briefingNow } : {}),
      };
    });
  }

  uiApi.get('/stacks', (c) => {
    const body: StacksResponse = { stacks: stacksFor(c, stacksForUi()) };
    return c.json(body);
  });

  uiApi.get('/stats', (c) => c.json({ stats: cachedStats }));

  uiApi.post('/stats/refresh', async (c) => {
    await refreshStatsCache();
    return c.json({ ok: true, stats: cachedStats });
  });

  uiApi.post('/stacks/sync', async (c) => {
    await monitor.syncAndCheck();
    db.addWorkLog({
      queueId: null,
      stackName: 'system',
      actor: 'quietus',
      provider: null,
      outcome: 'info',
      summary: `Synced Docker fleet (${db.listStacks().length} stacks discovered)`,
      details: null,
    });
    return c.json({ ok: true, stacks: stacksFor(c, stacksForUi()) });
  });

  uiApi.patch('/stacks/:name', async (c) => {
    const name = c.req.param('name');
    const before = db.getStack(name);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // R09: updateStackGuarded refuses a body that is not an object or carries a field the admin may not set (400).
    const res = updateStackGuarded(db, cfg.stacksDir, name, body, 'admin', await confirmNameOf(c));
    if (!res.ok) return c.json(res.body, res.status);
    const updated = res.stack;
    const changes: string[] = [];
    if (before && body.tier && before.tier !== updated.tier) changes.push(`tier ${before.tier} → ${updated.tier}`);
    if (before && body.apiTier && before.apiTier !== updated.apiTier) changes.push(`API ${before.apiTier} → ${updated.apiTier}`);
    if (before && body.backupSchedule && before.backupSchedule !== updated.backupSchedule) {
      changes.push(`backup schedule ${before.backupSchedule} → ${updated.backupSchedule}`);
    }
    if (body.tags) changes.push(`tags [${updated.tags.join(', ')}]`);
    if (changes.length > 0) {
      db.addWorkLog({
        queueId: null,
        stackName: name,
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Updated ${name}: ${changes.join(', ')}`,
        details: null,
      });
    }
    events.broadcast('state', { at: Date.now() });
    const reply: StackResponse = { stack: updated };
    return c.json(reply);
  });

  uiApi.get('/stacks/:name/logs', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const tail = Number(c.req.query('tail') || 120);
    const logs: Record<string, string> = {};
    for (const ct of stack.containers) {
      logs[ct.name] = await docker.getContainerLogs(ct.name, tail).catch((e) => `Error: ${String(e)}`);
    }
    return c.json({ logs });
  });

  uiApi.get('/stacks/:name/backups', (c) => {
    return c.json({ backups: db.listBackups(c.req.param('name')) });
  });

  uiApi.post('/stacks/:name/backup', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    try {
      // The keep count holds for a backup asked for by hand too: the oldest restore point goes, as after a scheduled one.
      const record = await locks.withStackLock(stack.name, 'backup', async () => {
        const rec = await backups.createBackup(stack, stack.containers[0]?.currentTag ?? 'manual');
        if (rec) await backups.pruneRetention(stack);
        return rec;
      });
      if (!record) {
        return c.json({ error: 'Nothing to back up: this stack has no database and no writable folder mount to save (skipped ones are named in the work log).' }, 400);
      }
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, backup: record });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.post('/stacks/:name/backups/:id/restore', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const no = await adminGuard(c, stack, 'restore');
    if (no) return no;
    try {
      await locks.withStackLock(stack.name, 'restore', () => backups.restoreBackup(stack, c.req.param('id')));
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // R07 round 3 P3-2: a forget Quietus gave up on is tried again (a snapshot forgotten by hand since drops its record).
  uiApi.post('/stacks/:name/backups/:id/forget-retry', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    try {
      const removed = await locks.withStackLock(stack.name, 'backup', () => backups.retryForget(stack, c.req.param('id')));
      if (removed === null) return c.json({ error: 'backup-not-found' }, 404);
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, removed });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.get('/stacks/:name/release-notes', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    // Review r1: the notes of the service asked about (each service keeps its own pending update, R14).
    const service = c.req.query('service');
    const pending = service ? pendingFor(stack, service) : stack.pendingUpdate;
    const targetCtn =
      (service ? stack.containers.find((x) => x.serviceName === service) : null) ??
      (pending ? stack.containers.find((x) => x.name === pending.containerName) : null) ??
      stack.containers[0];
    if (!targetCtn) return c.json({ error: 'no-containers' }, 400);
    const preview = await fetchReleaseNotesPreview(
      targetCtn.image,
      pending?.newTag ?? targetCtn.currentTag,
      targetCtn.labels?.['org.opencontainers.image.source'],
    );
    return c.json({ preview });
  });

  // 0.2.2: starts a briefing; the answer comes minutes later, as a state event. It reads only, so no typed name is asked.
  uiApi.post('/stacks/:name/briefing', async (c) => {
    const name = c.req.param('name');
    if (!db.getStack(name)) return c.json({ error: 'stack-not-found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { serviceName?: unknown };
    if (typeof body.serviceName !== 'string') return c.json({ error: 'Send serviceName.' }, 400);
    const r = briefings.start(name, body.serviceName, 'owner');
    return 'error' in r ? c.json({ error: r.error }, 409) : c.json({ ok: true }, 202);
  });

  async function pingProbeUrl(url: string): Promise<{ ok: boolean; status: number | null; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5_000) });
      const latencyMs = Date.now() - start;
      // 2xx, 3xx, or 401/403 (auth-protected login pages) all prove the app is alive and serving HTTP
      const ok = res.status < 400 || res.status === 401 || res.status === 403;
      return {
        ok,
        status: res.status,
        latencyMs,
        ...(ok ? {} : { error: `HTTP ${res.status}` }),
      };
    } catch (err) {
      return {
        ok: false,
        status: null,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  uiApi.post('/stacks/:name/probe/test', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { url?: string };
    const url = (body.url ?? stack.httpProbeUrl ?? '').trim();
    if (!url) return c.json({ ok: false, status: null, latencyMs: 0, url: '', error: 'No HTTP probe URL set.' }, 400);
    const res = await pingProbeUrl(url);
    return c.json({ ...res, url });
  });

  uiApi.post('/stacks/:name/probe/detect', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);

    // Extract host from QUIETUS_PUBLIC_URL (e.g. 192.168.1.50) so probes work from inside Quietus's container
    let probeHost = 'host.docker.internal';
    try {
      const pub = new URL(cfg.publicUrl);
      if (pub.hostname && pub.hostname !== '127.0.0.1' && pub.hostname !== 'localhost') {
        probeHost = pub.hostname;
      }
    } catch {
      // keep default
    }

    // Collect published host ports from running containers (skipping DB ports like 5432, 3306, 6379, 27017)
    const DB_PORTS = new Set([5432, 3306, 6379, 27017, 11211, 9042]);
    const ports = new Set<number>();
    for (const ct of stack.containers) {
      if (ct.state !== 'running') continue;
      for (const p of ct.ports) {
        const m = p.match(/^(\d+)(?:->|:)/);
        const port = m ? Number(m[1]) : 0;
        if (port > 0 && port <= 65535 && !DB_PORTS.has(port)) ports.add(port);
      }
    }

    if (ports.size === 0) {
      return c.json({
        found: false,
        url: null,
        error: 'No running containers with published HTTP ports found on this stack.',
        tried: [],
      });
    }

    const paths = ['/healthcheck', '/health', '/api/health', '/ping', '/'];
    const tried: string[] = [];
    for (const port of ports) {
      for (const p of paths) {
        const candidate = `http://${probeHost}:${port}${p}`;
        tried.push(candidate);
        const res = await pingProbeUrl(candidate);
        if (res.ok) {
          return c.json({ found: true, url: candidate, status: res.status, latencyMs: res.latencyMs, tried });
        }
      }
    }

    return c.json({
      found: false,
      url: null,
      error: `Tried ${tried.length} endpoint(s) across port(s) ${Array.from(ports).join(', ')} with no HTTP response.`,
      tried,
    });
  });

  uiApi.post('/stacks/bulk-policy', async (c) => {
    const schema = z.object({
      stackNames: z.array(z.string().min(1)).min(1),
      tier: z.enum(['unassigned', 'auto-all', 'auto-minor', 'agent-only', 'pinned']).optional(),
      apiTier: z.enum(['L0', 'L1', 'L2', 'L3']).optional(),
      backupSchedule: z.enum(['off', 'every-12h', 'daily-03', 'weekly-sun-03']).optional(),
      addTags: z.array(z.string().min(1)).optional(),
      removeTags: z.array(z.string().min(1)).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);

    let updated = 0;
    const skipped: Array<{ name: string; reason: string }> = [];
    for (const name of parsed.data.stackNames) {
      const cur = db.getStack(name);
      if (!cur) continue;
      // C02: bulk never removes `protected`; that takes the stack's own typed-name box.
      if (parsed.data.removeTags?.some((t) => t.trim() === 'protected') && cur.tags.includes('protected')) {
        const reason = 'bulk policy never removes protected; remove it on the stack itself';
        logRefusal(db, cur, 'tag-remove-protected', 'admin', reason);
        skipped.push({ name, reason });
      }
      // R07 round 3 P1-2: nor changes a protected stack's backup:skip= tags (they decide what a backup leaves out).
      const skipTag = (t: string) => t.trim().startsWith('backup:skip=');
      const keepSkips = isProtected(cur) && [...(parsed.data.addTags ?? []), ...(parsed.data.removeTags ?? [])].some(skipTag);
      if (keepSkips) {
        const reason = 'bulk policy never changes the backup:skip= tags of a protected stack; change them on the stack itself';
        logRefusal(db, cur, 'file-write', 'admin', reason);
        skipped.push({ name, reason });
      }
      const patch: Record<string, unknown> = {};
      if (parsed.data.tier) patch.tier = parsed.data.tier;
      if (parsed.data.apiTier) patch.apiTier = parsed.data.apiTier;
      if (parsed.data.backupSchedule) patch.backupSchedule = parsed.data.backupSchedule;
      if ((parsed.data.addTags && parsed.data.addTags.length > 0) || (parsed.data.removeTags && parsed.data.removeTags.length > 0)) {
        const nextTags = new Set(cur.tags);
        for (const t of parsed.data.addTags ?? []) if (!(keepSkips && skipTag(t))) nextTags.add(t.trim());
        for (const t of parsed.data.removeTags ?? []) if (t.trim() !== 'protected' && !(keepSkips && skipTag(t))) nextTags.delete(t.trim());
        patch.tags = Array.from(nextTags);
      }
      if (Object.keys(patch).length > 0) {
        const res = updateStackGuarded(db, cfg.stacksDir, name, patch, 'admin');
        if (res.ok) updated += 1;
        else skipped.push({ name, reason: String(res.body.error) });
      }
    }
    const summaryParts: string[] = [];
    if (parsed.data.tier) summaryParts.push(`tier=${parsed.data.tier}`);
    if (parsed.data.apiTier) summaryParts.push(`API=${parsed.data.apiTier}`);
    if (parsed.data.backupSchedule) summaryParts.push(`backup=${parsed.data.backupSchedule}`);
    if (parsed.data.addTags?.length) summaryParts.push(`+tags[${parsed.data.addTags.join(',')}]`);
    if (parsed.data.removeTags?.length) summaryParts.push(`-tags[${parsed.data.removeTags.join(',')}]`);
    db.addWorkLog({
      queueId: null,
      stackName: 'host',
      actor: 'user',
      provider: null,
      outcome: 'info',
      summary: `Bulk policy applied to ${updated} stack(s): ${summaryParts.join(', ') || 'no changes'}`,
      details: `Stacks: ${parsed.data.stackNames.join(', ')}`,
    });
    events.broadcast('state', { at: Date.now() });
    return c.json({ ok: true, updated, skipped });
  });

  uiApi.post('/stacks/:name/update', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { serviceName?: string; newTag?: string; force?: boolean; approvedRecipeId?: unknown };
    // Review r1: with more than one service waiting, the call must say which (the UI always does).
    if (!body.serviceName && (stack.pendingUpdates?.length ?? 0) > 1) {
      return c.json({ error: 'serviceName-required', message: `${stack.name} has pending updates for more than one service; send serviceName.` }, 400);
    }
    const serviceName = body.serviceName ?? stack.pendingUpdate?.serviceName ?? stack.containers[0]?.serviceName;
    // R14: this service's own pending update (each service keeps one).
    const pending = serviceName ? pendingFor(stack, serviceName) : null;
    const newTag = body.newTag ?? pending?.newTag;
    if (!serviceName || !newTag) return c.json({ error: 'serviceName-and-newTag-required' }, 400);
    const approvedRecipeId = typeof body.approvedRecipeId === 'string' ? body.approvedRecipeId : undefined;
    const digest = pending?.newTag === newTag ? pending.digest : undefined;
    // Route out-of-policy updates (e.g. major update on auto-minor, or agent-only stacks) to the agent queue instead of blind tag swap
    let toAgent = false;
    if (!body.force && pending) {
      const decision = decideUpdateAction(stack, {
        containerName: pending.containerName,
        image: '',
        currentTag: pending.currentTag,
        newTag,
        semverDiff: pending.semverDiff,
        watcher: pending.watcher,
      });
      // R13 sends an unclassified update on auto-minor to the agent only when nobody asked: the owner's click is the
      // decision it waits for, so the click applies it (a floating tag's by digest, C03), as before R13.
      // U04: the same on auto-all, for a database whose tags do not say; one whose tags prove a new major is not.
      const unclassifiedClick =
        (stack.tier === 'auto-minor' || stack.tier === 'auto-all') && pending.semverDiff === 'unknown' && databaseHold(stack, { ...pending, newTag }) !== 'major';
      toAgent = (forAgent(decision) && !unclassifiedClick) || (pending.semverDiff === 'major' && stack.tier !== 'auto-all');
    }
    // 0.2.2: a click swaps the image, which a database's new major does not survive, so no click installs one, whatever
    // the policy; and no agent works on a protected stack, so sending it there is refused, not "routed".
    const dbMajor = Boolean(pending) && databaseHold(stack, { ...pending!, newTag }) === 'major';
    // 0.3.0: it is moved instead. A protected app asks for its name, and a backup of it that was restored once.
    if (pending && !stack.hold && wantsMove(stack, { ...pending, newTag }) && moveScheduler && !moveScheduler.off()) {
      const no = await adminGuard(c, stack, 'update');
      if (no) return no;
      const why = moveScheduler.start(stack, { ...pending, newTag });
      if (why) return c.json({ error: why }, 409);
      return c.json({ ok: true, moving: true, message: `Quietus tries moving ${serviceName} to ${newTag} on a copy first. ${stack.name} is stopped only for the real move.` });
    }
    if (!stack.hold && dbMajor && !toAgent) {
      return c.json({ error: `${serviceName} is a database, and ${newTag} is a new major version: its data has to be moved, not only its image. Quietus does not install it with a click.` }, 409);
    }
    if (!stack.hold && toAgent && isProtected(stack)) {
      return c.json({ error: `${protectedJobReason(stack.name)}. ${dbMajor ? 'A new major version of a database needs its data moved, so it waits.' : 'Use Update Now to install it yourself.'}` }, 409);
    }
    // C04 UI review P1-1: a recipe with a cost runs only once the owner approved that version; asked before the typed
    // name, so a protected stack goes approval screen, then name, once. executeUpdate asks again inside the lock.
    if (!stack.hold && !toAgent) {
      const recipeId = await updater.approvalNeeded(stack, serviceName, digest, approvedRecipeId);
      if (recipeId) return c.json({ error: `recipe ${recipeId} has a cost: approve it to run it`, needsApproval: true, recipeId }, 409);
    }
    const no = await adminGuard(c, stack, 'update');
    if (no) return no;
    if (stack.hold) return c.json({ error: heldMessage(stack.name, stack.hold) }, 409);

    if (pending && toAgent) {
      const item = db.enqueue({
        actor: 'admin',
        stackName: stack.name,
        containerName: pending.containerName,
        kind: 'manual-task',
        summary: `Operator requested ${pending.semverDiff.toUpperCase()} update ${pending.currentTag} -> ${newTag} (${serviceName}). Review release notes & migration safety before applying.`,
        payload: { ...pending, serviceName },
      });
      if (item) events.broadcast('queue', item);
      return c.json({
        ok: true,
        queuedAgent: true,
        message: `Routed ${pending.semverDiff} update (${pending.currentTag} -> ${newTag}) to the sandboxed agent because ${databaseHold(stack, { ...pending, newTag }) ? 'it can move a database to a new major version' : `it is outside ${stack.tier} auto-update policy`}.`,
      });
    }

    // R11: the owner's Update click starts the service (compose up): its containers, and the marks of containers already
    // gone (after a down there are none to match by service), are no longer "stopped by you". Cleared before the update,
    // whose health wait would skip them; put back when the click is held and starts nothing.
    const marks = db.getStack(stack.name)?.operatorStopped ?? {};
    const unmark = Object.keys(marks).filter((n) => (stack.containers.find((x) => x.name === n)?.serviceName ?? serviceName) === serviceName);
    try {
      const res = await locks.withStackLock(stack.name, 'update', () => {
        db.clearOperatorStopped(stack.name, unmark);
        // The owner's click: releases the D5 wait, and a proven recipe replays; any other recipe refuses (409, reason).
        return updater.executeUpdate(stack, serviceName, newTag, digest, { clicked: true, approvedRecipeId });
      });
      if (res.needsApproval || res.held) for (const n of unmark) db.markOperatorStopped(stack.name, [n], marks[n]);
      if (res.needsApproval) return c.json({ error: res.held, needsApproval: true, recipeId: res.needsApproval }, 409);
      if (res.held) return c.json({ error: res.held, held: true }, 409);
      events.broadcast('state', { at: Date.now() });
      return c.json(res, res.ok ? 200 : 500);
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  /** The version tag that holds the image this floating service runs now, asked of the registry; or the plain reason there is none. */
  async function runningVersionTag(ctn: ContainerRecord): Promise<{ tag: string } | { reason: string }> {
    const { floatingTags } = db.getSettings();
    if (!imageFloats(ctn.image, floatingTags)) return { reason: `${ctn.serviceName} already runs a version tag.` };
    const ref = parseImageRef(ctn.image);
    const own = (await docker.imageRepoDigests(ctn.name).catch(() => [] as string[])).map(parseImageRef).filter((d) => d.digest && d.registry === ref.registry && d.repo === ref.repo);
    const running = [...new Set([...(ref.digest ? [ref.digest] : []), ...own.map((d) => d.digest as string)])];
    return versionTagFor(ref, running, await docker.imageVersion(ctn.name).catch(() => null), floatingTags);
  }

  // 0.2.2: which version tag a `latest` service could switch to without changing what it runs. Read-only.
  uiApi.get('/stacks/:name/version-tag', async (c) => {
    const ctn = db.getStack(c.req.param('name'))?.containers.find((x) => x.serviceName === c.req.query('service'));
    if (!ctn) return c.json({ error: 'service-not-found' }, 404);
    return c.json(await runningVersionTag(ctn));
  });

  // The switch is an ordinary clicked update to that tag: backup, health check, rollback. The tag is looked up again here,
  // so nothing but the running version can be put in this way.
  uiApi.post('/stacks/:name/version-tag', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    const body = (await c.req.json().catch(() => ({}))) as { serviceName?: unknown; tag?: unknown };
    const ctn = stack?.containers.find((x) => x.serviceName === body.serviceName);
    if (!stack || !ctn) return c.json({ error: 'service-not-found' }, 404);
    const no = await adminGuard(c, stack, 'update');
    if (no) return no;
    if (stack.hold) return c.json({ error: heldMessage(stack.name, stack.hold) }, 409);
    const found = await runningVersionTag(ctn);
    if (!('tag' in found)) return c.json({ error: found.reason }, 409);
    if (found.tag !== body.tag) return c.json({ error: `${ctn.serviceName} now matches ${found.tag}, not ${String(body.tag)}. Nothing was changed; look again.` }, 409);
    try {
      const res = await locks.withStackLock(stack.name, 'update', () => updater.executeUpdate(stack, ctn.serviceName, found.tag, undefined, { clicked: true }));
      events.broadcast('state', { at: Date.now() });
      if (res.held) return c.json({ error: res.held, held: true }, 409);
      if (!res.ok) return c.json({ error: res.message }, 500);
      return c.json({ ok: true, message: `${ctn.serviceName} now runs ${found.tag}, the same image as before. New versions are offered by their number.` });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, err instanceof OperationConflictError ? 409 : 500);
    }
  });

  // 0.2.2: the owner skips the update a service waits for, with a reason and a date to look at it again. It only hides
  // the update; nothing on the stack changes, so a protected stack asks for no typed name.
  uiApi.post('/stacks/:name/skip', async (c) => {
    const name = c.req.param('name');
    const parsed = skipBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Send serviceName, newTag, a reason and a review date (YYYY-MM-DD) that is not in the past.' }, 400);
    const { serviceName, newTag, reason, reviewOn } = parsed.data;
    const waiting = () => {
      const p = pendingFor(db.getStack(name), serviceName);
      return p?.newTag === newTag ? p : null;
    };
    const stack = db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    if (!waiting()) return c.json({ error: `No update of ${serviceName} to ${newTag} is waiting.` }, 409);
    const busy = () => (locks.isStackLocked(name) ? c.json({ error: `${name} is busy; skip the update when that has finished.` }, 409) : null);
    const no = busy();
    if (no) return no;
    const image = stack.containers.find((x) => x.serviceName === serviceName)?.image;
    const moving = tagMoves(waiting()!, db.getSettings().floatingTags);
    const held = moving && image ? await readTag(image, newTag) : {};
    // The lookup took a moment: the update may have changed or started meanwhile.
    const update = waiting();
    if (!update) return c.json({ error: `The waiting update of ${serviceName} changed; look at it again.` }, 409);
    const late = busy();
    if (late) return late;
    const skip = { update, reason, reviewOn, skippedAt: new Date().toISOString(), ...held };
    const now = db.getStack(name)!;
    db.updateStack(name, {
      skippedUpdates: withSkip(now.skippedUpdates ?? [], skip),
      pendingUpdates: (now.pendingUpdates ?? []).filter((p) => p.serviceName !== serviceName),
    });
    db.cancelUpdateJobs(name, serviceName, newTag);
    db.addWorkLog({ queueId: null, stackName: name, actor: 'user', provider: null, outcome: 'info', summary: `Skipped the update of ${serviceName} from ${update.currentTag} to ${held.version ?? newTag} until ${reviewOn}`, details: reason });
    events.broadcast('state', { at: Date.now() });
    // The skipped jump may have hidden a smaller update under the running tag: look now, not at the next round.
    void checkFloatingTags().catch(() => undefined);
    const unread = moving && !held.digest;
    return c.json({ ok: true, version: held.version ?? null, message: unread ? `Skipped. Quietus could not read which version is behind ${newTag}, so everything under that tag stays hidden until you offer it again.` : `Skipped ${held.version ?? newTag}. A newer version is offered as usual.` });
  });

  uiApi.post('/stacks/:name/skip/end', async (c) => {
    const name = c.req.param('name');
    const body = (await c.req.json().catch(() => ({}))) as { serviceName?: unknown; newTag?: unknown };
    const stack = db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const skip = typeof body.serviceName === 'string' && typeof body.newTag === 'string' ? activeSkip(stack, body.serviceName, body.newTag) : undefined;
    if (!skip) return c.json({ error: 'That update is not skipped.' }, 409);
    const { serviceName, newTag } = skip.update;
    const other = pendingFor(stack, serviceName);
    db.updateStack(name, {
      skippedUpdates: withSkipEnded(stack.skippedUpdates ?? [], serviceName, newTag, 'owner'),
      ...(other ? {} : { pendingUpdate: { ...skip.update, detectedAt: new Date().toISOString() } }),
    });
    db.addWorkLog({ queueId: null, stackName: name, actor: 'user', provider: null, outcome: 'info', summary: `Offering the skipped update of ${serviceName} to ${newTag} again`, details: `It was skipped because: ${skip.reason}` });
    events.broadcast('state', { at: Date.now() });
    return c.json({ ok: true, message: other ? `${newTag} is offered again after the waiting update of ${serviceName}.` : `${newTag} is offered again.` });
  });

  // R05: an operator clears the hold a failed rollback or restore set, after checking the stack by hand. With
  // `{ start: true }` it then starts the stack: the one way a held stack is started, and only by clearing the hold first.
  uiApi.post('/stacks/:name/hold/clear', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    // Clearing a hold lets the stack start again: on a protected stack the admin types its name, with or without start.
    const no = await adminGuard(c, stack, 'compose-up');
    if (no) return no;
    const body = (await c.req.json().catch(() => ({}))) as { start?: unknown };
    let warning = '';
    // Under the stack lock: a restore running now shows a hold too, and that one is not an operator's to clear.
    try {
      await locks.withStackLock(stack.name, 'hold-clear', async () => {
        const hold = db.getStack(stack.name)?.hold;
        if (!hold) return;
        const failed = await clearHold(db, docker, stack.name);
        if (failed.length) warning = `Hold cleared, but these restart policies could not be given back (set them by hand): ${failed.join('; ')}`;
        db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'user', provider: null, outcome: 'info', summary: `Hold cleared by an operator`, details: [hold.reason, warning].filter(Boolean).join('\n') });
      });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: `${err.activeOp} in progress for ${stack.name}; the hold is not cleared while it runs`, code: 'stack-busy' }, 409);
      throw err;
    }
    let output = '';
    if (body.start === true) {
      const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
      if (!composePath) return c.json({ error: 'Hold cleared, but the compose file was not found, so the stack was not started' }, 404);
      try {
        output = await locks.withStackLock(stack.name, 'compose-up', () => docker.composeUp(stackComposeTarget(cfg.stacksDir, stack, composePath)));
        await monitor.syncAndCheck();
        db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'user', provider: null, outcome: 'info', summary: `Started ${stack.name} after clearing its hold`, details: output.slice(0, 1500) || null });
      } catch (err) {
        events.broadcast('state', { at: Date.now() });
        const msg = `Hold cleared, but starting the stack failed: ${err instanceof Error ? err.message : String(err)}`;
        return c.json({ error: msg }, err instanceof OperationConflictError || err instanceof ComposeNotStartedError ? 409 : 500);
      }
    }
    events.broadcast('state', { at: Date.now() });
    return c.json({ ok: true, output, ...(warning ? { warning } : {}) });
  });

  // Create & optionally deploy a new Compose stack (+ New Stack)
  uiApi.post('/stacks', async (c) => {
    const schema = z.object({
      name: z.string().min(1),
      composeYaml: z.string().min(1),
      envText: z.string().optional(),
      deploy: z.boolean().default(true),
      confirmVolumes: z.array(z.string().min(1)).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    try {
      const target = await createValidatedStack(docker, cfg.stacksDir, parsed.data.name, parsed.data.composeYaml, parsed.data.envText, {
        confirmVolumes: parsed.data.confirmVolumes ?? [],
        protectedStacks: db.listStacks().filter(isProtected),
        declared: db,
        note: fileGuardNote(db),
        trustedWriters: db.getSettings().trustedWriters,
      });
      // r01b: stored before `up`, so a Down, deploy=false or a failed start keeps the operator's confirmation.
      db.confirmForeignVolumes(parsed.data.name, target.confirmedVolumes ?? [], 'replace');
      // C01 round 4 P3-2: a new stack of an old name inherits no recipe and no last-ran image.
      db.forgetStackImagesAndRecipes(parsed.data.name);
      const output = parsed.data.deploy ? await docker.composeUp(target) : 'Stack files created.';
      await monitor.syncAndCheck();
      db.addWorkLog({
        queueId: null,
        stackName: parsed.data.name,
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Created ${parsed.data.deploy ? 'and deployed ' : ''}new stack ${parsed.data.name}`,
        details: output.slice(0, 1500) || null,
      });
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, composePath: target.composeFile, output, warnings: target.warnings });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err), ...(err instanceof ForeignVolumesError ? { code: err.code, volumes: err.volumes } : {}) },
        err instanceof StackExistsError || err instanceof StackBusyError ? 409 : 400,
      );
    }
  });

  // Full Compose stack lifecycle (Up, Stop, Down, Restart, Pull, Clean Orphans) with self-protection
  uiApi.post('/stacks/:name/lifecycle/:op', async (c) => {
    const name = c.req.param('name');
    const op = c.req.param('op');
    const stack = db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const isSelf = stack.name === 'quietus' || stack.containers.some((ct) => ct.name === 'quietus');
    if (isSelf && (op === 'down' || op === 'stop' || op === 'recreate')) {
      return c.json({ error: `Self-protection: cannot run Compose ${op} on Quietus itself.` }, 400);
    }
    const lifecycleAction = LIFECYCLE_ACTION[op];
    if (lifecycleAction) {
      const no = await adminGuard(c, stack, lifecycleAction);
      if (no) return no;
    }
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'Compose file not found in /stacks for this stack' }, 404);
    // r01b: Up and Clean orphans (both start the stack) may carry the operator's answer to a foreign-volumes refusal.
    const starts = op === 'up' || op === 'recreate' || op === 'clean-orphans';
    const body = starts ? ((await c.req.json().catch(() => ({}))) as { confirmVolumes?: unknown }) : {};
    const confirmVolumes = Array.isArray(body.confirmVolumes) ? body.confirmVolumes.filter((v): v is string => typeof v === 'string' && v !== '') : [];
    const target: ComposeTarget = { ...stackComposeTarget(cfg.stacksDir, stack, composePath), ...(confirmVolumes.length ? { confirmVolumes } : {}) };

    try {
      const output = await locks.withStackLock(name, `compose-${op}`, async () => {
        if (starts) {
          const out = op === 'clean-orphans' ? await docker.composeCleanOrphans(target) : op === 'recreate' ? await docker.composeUp(target, undefined, { recreate: true }) : await docker.composeUp(target);
          // Only the names a refusal listed and the answer matched (never other names sent with the request).
          db.confirmForeignVolumes(name, target.acceptedVolumes ?? []);
          return out;
        }
        if (op === 'stop') return docker.composeStop(target);
        if (op === 'down') return docker.composeDown(target);
        if (op === 'restart') return docker.composeRestart(target);
        if (op === 'pull') return docker.composePull(target);
        throw new Error('unknown-lifecycle-op');
      });
      // R11: the operator's stop marks every container, left alone by the monitor until it starts; a start clears them.
      if (op === 'stop' || op === 'down') db.markOperatorStopped(name, stack.containers.map((x) => x.name));
      else if (op !== 'pull') db.clearOperatorStopped(name);

      await monitor.syncAndCheck();
      db.addWorkLog({
        queueId: null,
        stackName: name,
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Ran compose ${op} on ${name}`,
        details: output.slice(0, 1500) || null,
      });
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, op, output });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof Error && err.message === 'unknown-lifecycle-op') return c.json({ error: 'unknown-lifecycle-op' }, 400);
      if (err instanceof ForeignVolumesRefusedError) return c.json({ error: err.message, code: err.code, volumes: err.volumes }, 409);
      if (err instanceof ComposeNotStartedError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Why it is broken: each container's networks and host ports, read from Docker now, and who holds a port it wants.
  uiApi.get('/stacks/:name/why', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    try {
      const all = await docker.listContainers();
      const mine = all.filter((ct) => ct.stackName === stack.name);
      return c.json({ containers: await Promise.all(mine.map(async (ct) => whyOf(ct, await docker.inspectContainer(ct.id), all))) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // The owner's own command in a container (the agent has its allowlist). Registered before /:op, which would take it.
  uiApi.post('/stacks/:name/containers/:containerName/exec', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const ct = stack.containers.find((x) => x.name === c.req.param('containerName'));
    if (!ct) return c.json({ error: 'container-not-found' }, 404);
    const parsed = z.object({ command: z.string().trim().min(1).max(4000) }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Type a command first (4000 characters at most).' }, 400);
    const no = await adminGuard(c, stack, 'exec');
    if (no) return no;
    const { command } = parsed.data;
    const tail = (text: string) => (text.length > EXEC_OUTPUT_MAX ? `[first part left out]\n${text.slice(-EXEC_OUTPUT_MAX)}` : text);
    try {
      const res = await locks.withStackLock(stack.name, 'container-exec', async () => {
        try {
          return { exitCode: 0, ...(await docker.execInContainer(ct.name, ['sh', '-c', command])) };
        } catch (err) {
          const e = err as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
          // Docker or the command said no: its own exit code and words are the answer, not a failure of Quietus.
          if (typeof e.code === 'number') return { exitCode: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
          if (e.killed) return { exitCode: null, stdout: e.stdout ?? '', stderr: `${e.stderr ?? ''}\nNo answer after 2 minutes, so Quietus stopped waiting. The command may still be running in ${ct.name}.`.trim() };
          throw err;
        }
      });
      const known = await stackRedactor({ db, docker, stacksDir: cfg.stacksDir }, stack.name);
      db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'user', provider: null, outcome: 'info', summary: `Ran a command in ${ct.name} (exit ${res.exitCode ?? 'unknown'})`, details: redactSecrets(known(command)).slice(0, 500) });
      return c.json({ exitCode: res.exitCode, stdout: tail(res.stdout), stderr: tail(res.stderr) });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Single-container Start / Stop / Restart inside a stack (with self-protection)
  uiApi.post('/stacks/:name/containers/:containerName/:op', async (c) => {
    const name = c.req.param('name');
    const containerName = c.req.param('containerName');
    const op = c.req.param('op');
    if (op !== 'start' && op !== 'stop' && op !== 'restart') {
      return c.json({ error: 'unknown-container-op' }, 400);
    }
    const stack = db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const ct = stack.containers.find((x) => x.name === containerName);
    if (!ct) return c.json({ error: 'container-not-found' }, 404);
    if (ct.name === 'quietus' && op === 'stop') {
      return c.json({ error: 'Self-protection: cannot stop Quietus from inside Quietus.' }, 400);
    }
    if (op !== 'start') {
      const no = await adminGuard(c, stack, op);
      if (no) return no;
    }
    try {
      const output = await locks.withStackLock(name, `container-${op}`, () => docker.containerLifecycle(ct.name, op));
      // R11: only this container is marked (or cleared); its siblings are still healed.
      if (op === 'stop') db.markOperatorStopped(name, [ct.name]);
      else db.clearOperatorStopped(name, [ct.name]);
      await monitor.syncAndCheck();
      db.addWorkLog({
        queueId: null,
        stackName: name,
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Ran docker ${op} on container ${ct.name}`,
        details: output.slice(0, 500) || null,
      });
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, output });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof ComposeNotStartedError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Guarded full stack purge (compose down + optional -v named volumes and/or --rmi all)
  uiApi.post('/stacks/:name/purge', async (c) => {
    const name = c.req.param('name');
    const stack = db.getStack(name);
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const isSelf = stack.name === 'quietus' || stack.containers.some((ct) => ct.name === 'quietus');
    if (isSelf) {
      return c.json({ error: 'Self-protection: cannot purge Quietus itself.' }, 400);
    }
    const schema = z.object({
      removeVolumes: z.boolean().default(false),
      removeImages: z.boolean().default(false),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const no = await adminGuard(c, stack, 'purge');
    if (no) return no;
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'Compose file not found in /stacks for this stack' }, 404);
    try {
      const output = await locks.withStackLock(name, 'purge', () => docker.composePurge(stackComposeTarget(cfg.stacksDir, stack, composePath), parsed.data));
      await monitor.syncAndCheck();
      db.addWorkLog({
        queueId: null,
        stackName: name,
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Purged stack ${name} (volumes: ${parsed.data.removeVolumes ? 'removed' : 'kept'}, images: ${parsed.data.removeImages ? 'removed' : 'kept'})`,
        details: output.slice(0, 1500) || null,
      });
      events.broadcast('state', { at: Date.now() });
      return c.json({ ok: true, output });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Jailed Stack Config File Browser & Editor
  uiApi.get('/stacks/:name/files', (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ files: [], stackDir: null } satisfies StackFilesResponse);
    const stackDir = path.dirname(composePath);
    const body: StackFilesResponse = { files: listStackFiles(stackDir), stackDir };
    return c.json(body);
  });

  uiApi.get('/stacks/:name/file', (c) => {
    const relPath = c.req.query('path') ?? '';
    if (!relPath) return c.json({ error: 'path-required' }, 400);
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    try {
      const content = readJailedStackFile(path.dirname(composePath), relPath);
      return c.json({ path: relPath, content });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.get('/stacks/:name/file/history', (c) => {
    const relPath = c.req.query('path') ?? '';
    if (!relPath) return c.json({ error: 'path-required' }, 400);
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ backups: [] });
    try {
      return c.json({ backups: listFileBackups(path.dirname(composePath), relPath) });
    } catch {
      return c.json({ backups: [] });
    }
  });

  uiApi.post('/stacks/:name/file/restore', async (c) => {
    const schema = z.object({ path: z.string().min(1), backupRelPath: z.string().min(1) });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const no = await adminGuard(c, stack, 'restore');
    if (no) return no;
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const stackDir = path.dirname(composePath);
    try {
      const content = await locks.withStackLock(stack.name, 'file-restore', async () => {
        const text = readJailedStackFile(stackDir, parsed.data.backupRelPath);
        // R23: as a save: a backup the compose check refuses leaves the folder as it was.
        const saved = await saveStackFileChecked(stackDir, parsed.data.path, text, () =>
          docker.composeConfigValidate(stackComposeTarget(cfg.stacksDir, stack, composePath)),
        );
        db.addWorkLog({
          queueId: null,
          stackName: stack.name,
          actor: 'user',
          provider: null,
          outcome: 'info',
          summary: `Restored ${parsed.data.path} from ${parsed.data.backupRelPath}`,
          details: saved.backupPath ? `Previous version backed up to ${path.basename(saved.backupPath)}` : null,
        });
        return text;
      });
      return c.json({ ok: true, content });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.put('/stacks/:name/file', async (c) => {
    const schema = z.object({ path: z.string().min(1), content: z.string(), recreate: z.boolean().default(false) });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const no = await adminGuard(c, stack, 'file-write');
    if (no) return no;
    const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return c.json({ error: 'compose-not-found' }, 404);
    const stackDir = path.dirname(composePath);
    try {
      // R23: the save holds the stack's lock (a running update, restore or other save: 409), and a save the compose
      // check refuses leaves the folder as it was.
      return await locks.withStackLock(stack.name, 'file-save', async () => {
        const saved = await saveStackFileChecked(stackDir, parsed.data.path, parsed.data.content, () =>
          docker.composeConfigValidate(stackComposeTarget(cfg.stacksDir, stack, composePath)),
        );
        let output = '';
        if (parsed.data.recreate) {
          output = await docker.composeUp(stackComposeTarget(cfg.stacksDir, stack, composePath));
          await monitor.syncAndCheck();
        }
        db.addWorkLog({
          queueId: null,
          stackName: stack.name,
          actor: 'user',
          provider: null,
          outcome: 'info',
          summary: `Edited ${parsed.data.path} in ${stack.name}${parsed.data.recreate ? ' and recreated stack' : ''}`,
          details: saved.backupPath ? `Backup: ${path.basename(saved.backupPath)}` : null,
        });
        events.broadcast('state', { at: Date.now() });
        return c.json({ ok: true, backupPath: saved.backupPath, output });
      });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      // C01 round 3: the file is saved; only the recreate was refused (a recipe guards the image change).
      if (err instanceof RecipeUpRefusedError) return c.json({ error: `Saved ${parsed.data.path}, not recreated: ${err.message}`, code: err.code }, 409);
      // A refused recreate (a held stack, R05) ran nothing; the file is saved.
      if (err instanceof ComposeNotStartedError) return c.json({ error: `Saved, but not recreated: ${err.message}` }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Attached images for a stack + safe removal of unused tags
  uiApi.get('/stacks/:name/images', async (c) => {
    const stack = db.getStack(c.req.param('name'));
    if (!stack) return c.json({ error: 'stack-not-found' }, 404);
    const [allImages, hostUsage] = await Promise.all([
      docker.listImages().catch(() => []),
      docker.listImageUsage().catch(() => new Map<string, string[]>()),
    ]);
    const stackRepos = new Set(
      stack.containers.map((ct) => {
        const noDigest = ct.image.split('@sha256:')[0] ?? ct.image;
        const idx = noDigest.lastIndexOf(':');
        const slash = noDigest.lastIndexOf('/');
        return idx > slash ? noDigest.slice(0, idx) : noDigest;
      }),
    );
    const stackContainerNames = new Set(stack.containers.map((ct) => ct.name));

    const attached: StackImageInfo[] = [];
    for (const img of allImages) {
      const matchesRepo = img.repoTags.some((t) => {
        const idx = t.lastIndexOf(':');
        const repo = idx > 0 ? t.slice(0, idx) : t;
        return stackRepos.has(repo);
      });
      const hostUsers = hostUsage.get(img.id) ?? [];
      const stackTagUsers = stack.containers
        .filter((ct) => img.repoTags.some((t) => ct.image === t || ct.image.startsWith(t + '@')))
        .map((ct) => ct.name);
      const inUseBy = Array.from(new Set([...hostUsers, ...stackTagUsers]));
      const usedByThisStack = inUseBy.some((n) => stackContainerNames.has(n));
      if (matchesRepo || usedByThisStack) {
        // R22 round 1: an unused image the delete route would refuse says why, so the list shows Reserved, not Delete.
        const pinned = db.getSettings().pinnedImages ?? [];
        const kept = inUseBy.length > 0 ? null : [...img.repoTags, img.id, img.id.replace(/^sha256:/, '')].some((t) => pinned.includes(t)) ? 'Pinned by operator' : serviceKeep(img.id);
        attached.push({ ...img, inUseBy, reservedReason: kept });
      }
    }
    return c.json({ images: attached });
  });

  /**
   * C02 fix round, P3: every stack whose containers use the image `ref` names (a repo:tag, a bare repo meaning
   * :latest, a full id or an id prefix with or without `sha256:`), resolved to the image id first so a short id or
   * another tag of the same image cannot skip a protected stack. null when Docker cannot list images: then nothing
   * is removed.
   */
  async function imageOwners(ref: string) {
    const [images, usage] = await Promise.all([docker.listImages(), docker.listImageUsage()]).catch(() => [null, null] as const);
    if (!images || !usage) return null;
    return resolveImage(ref, images, usage);
  }

  function resolveImage(ref: string, images: HostImage[], usage: Map<string, string[]>) {
    const bare = ref.replace(/^sha256:/, '');
    const asTag = ref.includes(':') || ref.includes('@') ? ref : `${ref}:latest`;
    // repo@sha256:… (or repo:tag@sha256:…, where Docker goes by the digest) resolves through the image's RepoDigests.
    const at = ref.indexOf('@');
    const byDigest = at > 0 ? `${ref.slice(0, at).replace(/:[^/:]*$/, '')}${ref.slice(at)}` : null;
    const img = images.find(
      (i) =>
        i.repoTags.includes(ref) ||
        i.repoTags.includes(asTag) ||
        (byDigest !== null && (i.repoDigests ?? []).includes(byDigest)) ||
        (/^[0-9a-f]{4,64}$/.test(bare) && i.id.replace(/^sha256:/, '').startsWith(bare)),
    );
    const tags = new Set([ref, asTag, ...(img?.repoTags ?? [])]);
    const users = img ? (usage.get(img.id) ?? []) : [];
    const owners = db.listStacks().filter((s) =>
      s.containers.some((ct) => users.includes(ct.name) || [...tags].some((t) => ct.image === t || ct.image.startsWith(`${t}@`))),
    );
    return { img, tags, users, owners };
  }

  /**
   * R22: why an image must stay, or null. One check for both delete routes and the dangling prune: pinned (by a tag or
   * its id), in use (a container of any state, or a stack record naming it), or a service's current or previous image
   * (serviceKeep: what a rollback starts).
   */
  function imageKeepReason(ref: string, found: ReturnType<typeof resolveImage>): { code: string; error: string } | null {
    const { img, tags, users, owners } = found;
    const pinned = new Set(db.getSettings().pinnedImages ?? []);
    const ids = img ? [img.id, img.id.replace(/^sha256:/, '')] : [];
    if ([...tags, ...ids].some((t) => pinned.has(t))) return { code: 'image-pinned', error: `${ref} is pinned. Unpin it first to delete it.` };
    if (users.length > 0 || owners.length > 0) {
      const who = [...new Set([...users, ...owners.map((s) => s.name)])].join(', ');
      return { code: 'image-in-use', error: `${ref} is in use (${who}). Remove or update what uses it first.` };
    }
    const kept = img ? serviceKeep(img.id) : null;
    return kept ? { code: 'image-previous', error: `${ref} is ${kept} Nothing was removed.` } : null;
  }

  /**
   * R22 round 1: the image id some service runs or last ran, or ran before its last successful update (both recorded
   * per service, see QuietusDB.keptServiceImages), as a sentence that names whose it is and when it is released; else null.
   */
  function serviceKeep(imageId: string): string | null {
    const kept = db.keptServiceImages().filter((k) => k.imageId === imageId);
    const prev = kept.find((k) => k.previous);
    if (prev) return `${prev.stack}/${prev.service}'s previous image, kept so a rollback can start it. It is released after ${prev.stack}'s next successful update, or when the stack is deleted.`;
    const last = kept[0];
    if (last) return `${last.stack}/${last.service}'s last-run image, kept so it can start again. It is released once ${last.stack}/${last.service} runs another image, or when the stack is deleted.`;
    return null;
  }

  /**
   * The refusal for deleting `ref`, or null. R22 round 1: the keep check comes first, so a kept image is never a typed
   * name away from a refusal. An image any stack uses is kept (image-in-use), so past that check no owning stack is
   * left to confirm: only `also`, the URL's stack on the stack route, still needs its typed name when protected. The
   * host route (no `also`) has no typed-name step at all.
   */
  async function imageRemoveGuard(c: Context, ref: string, also?: StackRecord) {
    const found = await imageOwners(ref);
    if (!found) return c.json({ error: 'Docker could not list images, so Quietus cannot tell which stacks use this one. Nothing was removed.' }, 502);
    const keep = imageKeepReason(ref, found);
    if (keep) return c.json(keep, 409);
    return also ? guardEach(c, [also], 'image-remove') : null;
  }

  /** Each stack's typed-name guard for `action`, the names comma-separated in X-Confirm-Name; the first refusal or null. */
  async function guardEach(c: Context, stacks: readonly StackRecord[], action: GuardAction) {
    const typed = new Set((await confirmNameOf(c))?.split(',').map((n) => n.trim()) ?? []);
    // C05 round 2 (P3-4): with several protected names to type, the dialog says which one this is ("1 of 2").
    const named = stacks.filter((s) => isProtected(s));
    for (const s of stacks) {
      const refused = enforceGuard(db, s, action, 'admin', typed.has(s.name) ? s.name : '');
      if (!refused) continue;
      const step = refused.body.code === 'confirm-name' && named.length > 1 ? { step: named.indexOf(s) + 1, of: named.length } : {};
      return c.json({ ...refused.body, ...step }, refused.status);
    }
    return null;
  }

  /**
   * C05 (c02 review P2-3): a protected stack with retentionCount 0 keeps the default count, so lowering the default
   * deletes its restore points at the next prune: each such stack's typed-name backup-policy confirm, like its own count.
   */
  async function defaultRetentionGuard(c: Context, settings: unknown) {
    const r = (settings as { defaultRetentionCount?: unknown } | null | undefined)?.defaultRetentionCount;
    if (r === undefined || (typeof r === 'number' && r >= db.getSettings().defaultRetentionCount)) return null;
    return guardEach(c, db.listStacks().filter((s) => isProtected(s) && !s.retentionCount), 'backup-policy');
  }

  uiApi.delete('/stacks/:name/images/:ref', async (c) => {
    const ref = decodeURIComponent(c.req.param('ref'));
    const no = await imageRemoveGuard(c, ref, db.getStack(c.req.param('name')));
    if (no) return no;
    try {
      const output = await docker.removeImage(ref);
      db.addWorkLog({
        queueId: null,
        stackName: c.req.param('name'),
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Removed unused image ${ref}`,
        details: output.slice(0, 500) || null,
      });
      return c.json({ ok: true, output });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Host-wide Docker images classified into: dangling | unused-tagged | reserved | in-use
  uiApi.get('/images', async (c) => {
    const [allImages, hostUsage] = await Promise.all([
      docker.listImages().catch(() => []),
      docker.listImageUsage().catch(() => new Map<string, string[]>()),
    ]);
    const composeRefs = listComposeReferencedImages(cfg.stacksDir);
    const settings = db.getSettings();
    const sandboxImages = new Set(settings.providerChain.map((p) => p.sandboxImage).filter(Boolean));
    const pinnedSet = new Set(settings.pinnedImages ?? []);

    const items: HostImageInfo[] = allImages.map((img) => {
      const inUseBy = hostUsage.get(img.id) ?? [];
      const referencedByStacks = Array.from(
        new Set(
          composeRefs
            .filter((ref) =>
              img.repoTags.some((tag) => {
                if (tag === ref.image) return true;
                // Handle compose files with ${TAG} variables by matching repo name
                if (ref.image.includes('${')) {
                  const colon = tag.lastIndexOf(':');
                  const slash = tag.lastIndexOf('/');
                  const tagRepo = colon > slash ? tag.slice(0, colon) : tag;
                  return tagRepo === ref.repo;
                }
                return false;
              }),
            )
            .map((r) => r.stackName),
        ),
      );
      const isQuietusSandbox = img.repoTags.some(
        (tag) => sandboxImages.has(tag) || tag.startsWith('quietus-agent:') || tag.includes('/quietus-agent:'),
      );
      const isPinned = img.repoTags.some((tag) => pinnedSet.has(tag)) || pinnedSet.has(img.id);
      // R22 round 1: the same keep fact the delete routes refuse with, so the list never offers a Delete that 409s.
      const kept = serviceKeep(img.id);

      let status: HostImageStatus = img.repoTags.length === 0 ? 'dangling' : 'unused-tagged';
      let reservedReason: string | null = null;

      if (inUseBy.length > 0) {
        status = 'in-use';
      } else if (isQuietusSandbox) {
        status = 'reserved';
        reservedReason = 'Quietus agent sandbox';
      } else if (referencedByStacks.length > 0) {
        status = 'reserved';
        reservedReason = `Downed stack: ${referencedByStacks.join(', ')}`;
      } else if (isPinned) {
        status = 'reserved';
        reservedReason = 'Pinned by operator';
      } else if (kept) {
        status = 'reserved';
        reservedReason = kept;
      }

      return {
        ...img,
        inUseBy,
        status,
        referencedByStacks,
        reservedReason,
        pinned: isPinned,
      };
    });

    // Sort dangling first, then unused-tagged, then reserved, then in-use; largest first within each bucket
    const rank: Record<HostImageStatus, number> = { dangling: 0, 'unused-tagged': 1, reserved: 2, 'in-use': 3 };
    items.sort((a, b) => rank[a.status] - rank[b.status] || b.sizeBytes - a.sizeBytes);
    return c.json({ images: items });
  });

  uiApi.post('/images/pin', async (c) => {
    const schema = z.object({ ref: z.string().min(1), pinned: z.boolean() });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const settings = db.getSettings();
    const current = new Set(settings.pinnedImages ?? []);
    if (parsed.data.pinned) current.add(parsed.data.ref);
    else current.delete(parsed.data.ref);
    db.updateSettings({ pinnedImages: Array.from(current) });
    return c.json({ ok: true, pinnedImages: Array.from(current) });
  });

  uiApi.post('/images/prune-dangling', async (c) => {
    // R22 round 1: an update between its pull and its health check has a previous image nothing records yet; prune
    // waits for every stack operation to finish, checked on entry and again right before Docker removes anything.
    // ponytail: an update that starts in the moment between that second check and the removal (or during a one-by-one
    // removal) is not covered; a shared lock key would be. The window is one Docker call long.
    const busyMessage = (busy: string[]) =>
      `${busy.join(', ')} ${busy.length === 1 ? 'has' : 'have'} an operation running (an update keeps its old image until its health check passes). Nothing was removed; prune again when it finishes.`;
    const busy = locks.heldStacks();
    if (busy.length > 0) return c.json({ error: busyMessage(busy) }, 409);
    try {
      // R22: a dangling layer can still be pinned or a stack's previous image (a floating tag moved off it). When one is,
      // the others are removed one by one and the kept ones named; otherwise one `docker image prune`, as before.
      const result = await locks.withGlobalLock('prune-dangling', 'prune-dangling', async () => {
        const [images, usage] = await Promise.all([docker.listImages(), docker.listImageUsage()]);
        const reasons = images.filter((i) => i.repoTags.length === 0).map((i) => ({ img: i, keep: imageKeepReason(i.id, resolveImage(i.id, images, usage)) }));
        // An in-use layer is one Docker's prune skips by itself, so only pinned and previous ones change the plan.
        const keptIds = reasons.filter((r) => r.keep && r.keep.code !== 'image-in-use').map((r) => r.img.id);
        const busyNow = locks.heldStacks();
        if (busyNow.length > 0) return { busy: busyNow };
        if (keptIds.length === 0) return { output: await docker.pruneDanglingImages(), kept: keptIds };
        const lines: string[] = [];
        for (const { img } of reasons.filter((r) => !r.keep)) {
          lines.push(await docker.removeImage(img.id).catch((err: unknown) => `${img.id}: ${err instanceof Error ? err.message : String(err)}`));
        }
        lines.push(`Kept ${keptIds.length} protected layer(s): ${keptIds.join(', ')}`);
        return { output: lines.join('\n'), kept: keptIds };
      });
      if (result.busy) return c.json({ error: busyMessage(result.busy) }, 409);
      const { output = '', kept = [] } = result;
      db.addWorkLog({
        queueId: null,
        stackName: 'host',
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: kept.length ? `Pruned dangling (<none>) Docker layers, kept ${kept.length} pinned or previous` : 'Pruned all dangling (<none>) Docker build layers',
        details: output.slice(0, 1000) || null,
        tally: `reclaimed:${reclaimedBytes(output)}`,
      });
      return c.json({ ok: true, output, kept });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.delete('/images/:ref', async (c) => {
    const ref = decodeURIComponent(c.req.param('ref'));
    // C02: every protected stack using this image must have its name typed (one name per request).
    const no = await imageRemoveGuard(c, ref);
    if (no) return no;
    try {
      const output = await docker.removeImage(ref);
      db.addWorkLog({
        queueId: null,
        stackName: 'host',
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Removed unused host image ${ref}`,
        details: output.slice(0, 500) || null,
      });
      return c.json({ ok: true, output });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.get('/volumes/orphans', async (c) => {
    try {
      return c.json({ volumes: await docker.listOrphanVolumes() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  /**
   * Removes the orphan volumes the page showed, by name. Each is checked against a fresh list first, so a named volume,
   * or one a container took since, is refused and not removed.
   */
  uiApi.post('/volumes/orphans/remove', async (c) => {
    const parsed = z.object({ names: z.array(z.string().min(1)).min(1) }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const busy = locks.heldStacks();
    if (busy.length > 0) return c.json({ error: `${busy.join(', ')} ${busy.length === 1 ? 'has' : 'have'} an operation running. Nothing was removed; try again when it finishes.` }, 409);
    try {
      const { removed, failed } = await locks.withGlobalLock('remove-orphan-volumes', 'remove-orphan-volumes', async () => {
        const orphans = new Map((await docker.listOrphanVolumes()).map((v) => [v.name, v]));
        const removed: OrphanVolumeInfo[] = [];
        const failed: Array<{ name: string; error: string }> = [];
        for (const name of new Set(parsed.data.names)) {
          const volume = orphans.get(name);
          if (!volume) {
            failed.push({ name, error: 'Not an unused anonymous volume; kept.' });
            continue;
          }
          try {
            await docker.removeVolume(name);
            removed.push(volume);
          } catch (err) {
            failed.push({ name, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return { removed, failed };
      });
      if (removed.length > 0) {
        db.addWorkLog({
          queueId: null,
          stackName: 'host',
          actor: 'user',
          provider: null,
          outcome: 'info',
          summary: `Removed ${removed.length} unused anonymous volume(s)`,
          details: removed.map((v) => `${v.name} (${v.sizeBytes} bytes)`).join('\n'),
          tally: `reclaimed:${removed.reduce((n, v) => n + Math.max(0, v.sizeBytes), 0)}`,
        });
      }
      return c.json({ ok: failed.length === 0, removed: removed.map((v) => v.name), failed });
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  // Find next free host port across all discovered Docker containers
  uiApi.get('/ports/free', (c) => {
    const fromRaw = Number(c.req.query('from') ?? '3000');
    const startPort = Number.isFinite(fromRaw) && fromRaw >= 1024 && fromRaw <= 65000 ? Math.floor(fromRaw) : 3000;
    const used = new Set<number>();
    for (const s of db.listStacks()) {
      for (const ct of s.containers) {
        for (const p of ct.ports) {
          const hostPart = p.split(':')[0];
          const num = Number(hostPart);
          if (Number.isInteger(num) && num > 0 && num <= 65535) used.add(num);
        }
      }
    }
    let candidate = startPort;
    while (used.has(candidate) && candidate < 65535) {
      candidate += 1;
    }
    return c.json({
      freePort: candidate,
      usedPorts: Array.from(used).sort((a, b) => a - b),
    });
  });

  // User-owned Compose Label Macros (save/delete + preview/apply across selected stacks)
  uiApi.get('/label-macros', (c) => c.json({ macros: db.listLabelMacros() }));

  uiApi.post('/label-macros', async (c) => {
    const schema = z.object({
      id: z.string().optional(),
      name: z.string().min(1).max(80),
      action: z.enum(['set', 'remove']),
      entries: z.array(z.string().min(1)).min(1),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const macro = await idempotency.run('POST:/label-macros', c.req.header('Idempotency-Key'), () => db.saveLabelMacro(parsed.data));
    return c.json({ ok: true, macro });
  });

  uiApi.delete('/label-macros/:id', (c) => {
    db.deleteLabelMacro(c.req.param('id'));
    return c.json({ ok: true });
  });

  uiApi.post('/label-macros/run', async (c) => {
    const schema = z.object({
      action: z.enum(['set', 'remove']),
      entries: z.array(z.string().min(1)).min(1),
      targets: z.array(z.object({ stackName: z.string().min(1), services: z.array(z.string()).optional() })).min(1),
      dryRun: z.boolean().default(true),
      recreate: z.boolean().default(false),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);

    if (!parsed.data.dryRun && locks.isGlobalLocked('label-macros-run')) {
      return c.json({ error: 'A bulk label macro apply is already running. Wait for it to finish and try again.' }, 409);
    }
    const runBody = async () => {
      const results = [];
      let changedStacks = 0;

      for (const t of parsed.data.targets) {
      const stack = db.getStack(t.stackName);
      if (!stack) {
        results.push({ stackName: t.stackName, composePath: '', availableServices: [], targetedServices: [], changed: false, added: [], removed: [], error: 'Stack not found' });
        continue;
      }
      const composePath = resolveStackComposePath(cfg.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
      if (!composePath) {
        results.push({ stackName: t.stackName, composePath: '', availableServices: [], targetedServices: [], changed: false, added: [], removed: [], error: 'No docker-compose.yml found under /stacks' });
        continue;
      }
      // C02: a protected stack is skipped in a bulk apply (no typed name for many stacks); a preview is a read.
      const refused = parsed.data.dryRun ? null : enforceGuard(db, stack, parsed.data.recreate ? 'label-recreate' : 'file-write', 'admin');
      if (refused) {
        results.push({ stackName: t.stackName, composePath, availableServices: [], targetedServices: [], changed: false, added: [], removed: [], error: refused.body.error });
        continue;
      }
      // R23: an apply edits the compose file, so it holds the stack's lock; a busy stack is that row's error.
      const run = async () => {
        const res = previewOrApplyComposeLabels({
          composePath,
          stackName: stack.name,
          action: parsed.data.action,
          entries: parsed.data.entries,
          targetServices: t.services,
          apply: !parsed.data.dryRun,
        });
        if (!parsed.data.dryRun && res.changed && !res.error) {
          const valid = await docker.composeConfigValidate(stackComposeTarget(cfg.stacksDir, stack, composePath));
          if (!valid.ok) {
            if (res.backupPath) {
              fs.copyFileSync(res.backupPath, composePath);
              // A refused apply leaves the folder as it was: the copy it took goes too, like the save routes.
              fs.rmSync(res.backupPath, { force: true });
              delete res.backupPath;
            }
            res.error = `Compose validation failed (reverted): ${valid.error}`;
            res.changed = false;
          } else {
            changedStacks += 1;
            if (parsed.data.recreate) {
              try {
                await docker.composeUp(stackComposeTarget(cfg.stacksDir, stack, composePath));
              } catch (err) {
                res.error = `Saved, but recreate failed: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          }
        }
        return res;
      };
      try {
        results.push(parsed.data.dryRun ? await run() : await locks.withStackLock(stack.name, 'label-apply', run));
      } catch (err) {
        if (!(err instanceof OperationConflictError)) throw err;
        results.push({ stackName: t.stackName, composePath, availableServices: [], targetedServices: [], changed: false, added: [], removed: [], error: err.message });
      }
    }

    if (!parsed.data.dryRun && changedStacks > 0) {
      await monitor.syncAndCheck();
      db.addWorkLog({
        queueId: null,
        stackName: 'host',
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Applied label macro (${parsed.data.action}: ${parsed.data.entries.join(', ')}) to ${changedStacks} stack(s)`,
        details: parsed.data.recreate ? 'Recreated modified stacks.' : 'Saved compose files with .bak snapshots.',
      });
      events.broadcast('state', { at: Date.now() });
    }

      return { ok: true, dryRun: parsed.data.dryRun, changedStacks, results };
    };

    try {
      const out = parsed.data.dryRun
        ? await runBody()
        : await locks.withGlobalLock('label-macros-run', 'label-macros-run', runBody);
      return c.json(out);
    } catch (err) {
      if (err instanceof OperationConflictError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // User-owned Compose templates + "Generate from My Stacks"
  uiApi.get('/templates', (c) => c.json({ templates: db.listTemplates() }));

  uiApi.post('/templates/generate', (c) => {
    const patterns = extractHousePatterns(cfg.stacksDir);
    const webYaml = buildComposeFromPatterns(patterns, true);
    const bgYaml = buildComposeFromPatterns(patterns, false);
    const web = db.saveTemplate({
      name: 'House Web App (Generated)',
      description: `Extracted from ${patterns.scannedStacks} existing stacks (networks: ${patterns.externalNetworks.join(', ') || 'default'}, restart: ${patterns.restartPolicy}).`,
      composeYaml: webYaml,
      envTemplate: 'APP_PORT=8080\n',
    });
    const bg = db.saveTemplate({
      name: 'House Background Service (Generated)',
      description: `Extracted from ${patterns.scannedStacks} existing stacks (no ingress labels, restart: ${patterns.restartPolicy}).`,
      composeYaml: bgYaml,
      envTemplate: '',
    });
    return c.json({ ok: true, patterns, templates: [web, bg] });
  });

  uiApi.post('/templates', async (c) => {
    const schema = z.object({
      id: z.string().optional(),
      name: z.string().min(1),
      description: z.string().default(''),
      composeYaml: z.string().min(1),
      envTemplate: z.string().optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const template = await idempotency.run('POST:/templates', c.req.header('Idempotency-Key'), () => db.saveTemplate(parsed.data));
    return c.json({ ok: true, template });
  });

  uiApi.delete('/templates/:id', (c) => {
    db.deleteTemplate(c.req.param('id'));
    return c.json({ ok: true });
  });

  /**
   * Review r1: the service already runs what WUD reports (it was applied, and WUD has not rescanned yet). Decided from
   * state, so a restart forgets nothing and a hand rollback is offered again. A new image under the same tag counts as
   * running when the running image carries the reported digest; with no digest to compare it does not.
   */
  async function alreadyRunning(ctn: ContainerRecord | undefined, ev: NormalizedWatcherEvent, sentDigest = ev.digest): Promise<boolean> {
    if (!ctn || ctn.currentTag !== ev.newTag) return false;
    if (ev.currentTag !== ev.newTag) return true;
    if (!ev.digest) return false;
    const digests = await docker.imageRepoDigests(ctn.name).catch(() => [] as string[]);
    // The watcher's own digest counts too: an image pinned by it before 0.2.2 carries only that one.
    return digests.some((d) => d.endsWith(`@${ev.digest}`) || d.endsWith(`@${sentDigest}`));
  }

  // WUD REST API Pull-Sync (shared by manual "Sync Now" button + automatic 15-minute background poll)
  let wudSyncRunning = false;
  async function syncWudFromApi(customUrl?: string, logWhenUnchanged = true): Promise<{ found: number; matched: number; newlyDetected: number }> {
    if (wudSyncRunning) return { found: 0, matched: 0, newlyDetected: 0 };
    const settings = db.getSettings();
    const url = (customUrl || settings.wudApiUrl).trim();
    if (!url) return { found: 0, matched: 0, newlyDetected: 0 };
    wudSyncRunning = true;
    try {
      const { updates, unchecked, empty } = await fetchWudUpdates(url, settings.floatingTags);
      const reported = new Set(updates.map((u) => u.containerName));
      // R14: the new auto-updates of each stack, run one after another under one stack lock after the loop.
      const toRun = new Map<string, Array<{ serviceName: string; ev: (typeof updates)[number] }>>();
      let matched = 0;
      let newlyDetected = 0;

      for (const sent of updates) {
        const stack = db.listStacks().find(
          (s) => s.name === sent.containerName || s.containers.some((ct) => ct.name === sent.containerName),
        );
        if (!stack) continue;
        matched++;
        const ctn = stack.containers.find((ct) => ct.name === sent.containerName) ?? stack.containers[0];
        const serviceName = ctn?.serviceName ?? stack.name;
        const ev = await withRegistryDigest(sent, ctn?.image ?? sent.image, stack.name, serviceName);
        if (await skippedByOwner(stack, serviceName, ctn?.image ?? ev.image, ev.newTag)) continue;
        // R14: each service keeps its own pending update; only a new (service, tag) is decided on.
        const held = pendingFor(db.getStack(stack.name), serviceName);
        if (fixBeforeMajor(held, ev)) continue;
        // A new digest under the same tag (a floating tag rebuilt) is a new update too, compared within one container.
        const isNewTag =
          !held ||
          held.containerName !== ev.containerName ||
          held.newTag !== ev.newTag ||
          Boolean(ev.digest && held.digest && ev.digest !== held.digest && sent.digest !== held.digest);
        // Applied (its pending update cleared) while WUD still reports it: nothing to do.
        if (isNewTag && (await alreadyRunning(stack.containers.find((ct) => ct.name === ev.containerName), ev, sent.digest))) continue;

        const updatedStack = db.updateStack(stack.name, {
          pendingUpdate: {
            serviceName,
            containerName: ev.containerName,
            currentTag: ev.currentTag,
            newTag: ev.newTag,
            semverDiff: ev.semverDiff,
            watcher: 'wud',
            detectedAt: !isNewTag && held ? held.detectedAt : new Date().toISOString(),
            ...(ev.digest ? { digest: ev.digest } : {}),
          },
        });

        const notFailed = updatedStack ? !isFailedUpdate(updatedStack, { serviceName, tag: ev.newTag, digest: ev.digest }) : false;
        // Agent-only: asked on every sync until a queue item for this service and tag exists, not only when the tag is
        // new: db.enqueue folds this into another service's pending item (one active item per stack and kind), which
        // would otherwise lose it.
        if (updatedStack && notFailed && !isNewTag && forAgent(decideUpdateAction(updatedStack, ev))) {
          db.queueAgentUpdate(updatedStack.name, serviceName, ev);
        }
        if (isNewTag && updatedStack && notFailed) {
          newlyDetected++;
          // Follow the stack's configured policy (unassigned -> notify-only, pinned -> ignore)
          const decision = decideUpdateAction(updatedStack, ev);
          const guard = decision === 'auto-update' ? guardStack(updatedStack, 'auto-update', 'watcher') : { ok: true as const };
          if (!guard.ok) {
            // C02: logged once per new tag; the pending update waits for a human click.
            logRefusal(db, updatedStack, 'auto-update', 'watcher', `${guard.reason}; ${ev.currentTag} -> ${ev.newTag} stays pending`);
          } else if (decision === 'auto-update') {
            const win = isWithinUpdateWindow(updatedStack.tags);
            if (!win.allowed) {
              db.addWorkLog({
                queueId: null,
                stackName: updatedStack.name,
                actor: 'quietus',
                provider: null,
                outcome: 'info',
                summary: `Deferred auto-update ${ev.currentTag} -> ${ev.newTag} until update window (${win.windowTag})`,
                details: deferredDetails(win.windowTag),
              });
            } else {
              toRun.set(updatedStack.name, [...(toRun.get(updatedStack.name) ?? []), { serviceName, ev }]);
            }
          } else if (forAgent(decision)) {
            db.queueAgentUpdate(updatedStack.name, serviceName, ev);
          }
        }
      }

      // R14: a stack another operation holds keeps its pending updates; the scheduler tick (runDueWindowedUpdates) runs them.
      for (const [name, items] of toRun) {
        if (locks.isStackLocked(name)) continue;
        void locks
          .withStackLock(name, 'auto-update', async () => {
            for (const { serviceName, ev } of items) {
              const stack = db.getStack(name);
              if (!stack) return;
              // One before it on the same image moved this one too, or failed for both.
              if (pendingFor(stack, serviceName)?.newTag !== ev.newTag || isFailedUpdate(stack, { serviceName, tag: ev.newTag, digest: ev.digest })) continue;
              const res = await updater.executeUpdate(stack, serviceName, ev.newTag, ev.digest).catch((err: unknown) => {
                db.addWorkLog({
                  queueId: null,
                  stackName: name,
                  actor: 'quietus',
                  provider: null,
                  outcome: 'error',
                  summary: `Auto-update ${ev.currentTag} -> ${ev.newTag} failed before applying`,
                  details: err instanceof Error ? err.message : String(err),
                });
                return null;
              });
              if (!res) continue;
              // A recipe hold is not a failure, and a ladder alert is the last word (enqueueUpdateFix).
              enqueueUpdateFix(db, res, {
                actor: 'watcher',
                stackName: name,
                containerName: ev.containerName,
                kind: 'health-fix',
                summary: `Auto-update ${ev.currentTag} -> ${ev.newTag} failed: ${res.message}`,
                payload: { ...ev, error: res.message },
              });
            }
          })
          .then(() => events.broadcast('state', { at: Date.now() }))
          .catch((err) => {
            // Another operation took the stack first: the pending updates wait for the scheduler tick.
            if (!(err instanceof OperationConflictError)) console.error(`[quietus] WUD auto-update of ${name}: ${err instanceof Error ? err.message : String(err)}`);
          });
      }

      // Clear stale WUD pending updates once a container is up to date (WUD no longer reports it), per service.
      for (const stack of db.listStacks()) {
        const list = stack.pendingUpdates ?? [];
        // 0.2.2: a container WUD could not check keeps its row, unless it runs that version by now; a WUD that lists
        // nothing has not scanned yet, so nothing is cleared. One that Sablier put to sleep is not checked either: WUD
        // looks at running containers only, and an app that sleeps through its night window would never get its update.
        const asleep = db.asleep(stack.name);
        const unknown = (p: PendingUpdate) =>
          empty || ((unchecked.has(p.containerName) || asleep.includes(p.containerName)) && (p.newTag === p.currentTag || stack.containers.find((ct) => ct.name === p.containerName)?.currentTag !== p.newTag));
        const keep = list.filter((p) => p.watcher !== 'wud' || reported.has(p.containerName) || unknown(p));
        if (keep.length !== list.length) db.updateStack(stack.name, { pendingUpdates: keep });
      }

      if (logWhenUnchanged || newlyDetected > 0) {
        db.addWorkLog({
          queueId: null,
          stackName: 'system',
          actor: 'quietus',
          provider: null,
          outcome: 'info',
          summary: `Pulled ${updates.length} available update(s) from WUD API (${matched} matched managed stacks)`,
          details: newlyDetected > 0 ? `${newlyDetected} newly detected update(s).` : null,
        });
      }
      events.broadcast('state', { at: Date.now() });
      return { found: updates.length, matched, newlyDetected };
    } finally {
      wudSyncRunning = false;
    }
  }

  // C03: Quietus's own check of floating tags against their registries (read-only HEADs, one per image and tag).
  // It records a pending update with the remote digest, which every caller applies by repo@digest; one with no digest
  // is held for every caller, the owner's click included (c03-registry-hold.test.ts).
  const floatingSeen = new Set<string>();
  // Index digests by manifest digest: what a digest names never changes, so the answer is kept (a failure is not).
  const floatingIndexes = new Map<string, string[]>();
  let floatingRun: Promise<FloatingCheck[]> | null = null;
  function checkFloatingTags(): Promise<FloatingCheck[]> {
    floatingRun ??= (async () => {
      const lookups = new Map<string, Promise<RemoteDigest>>();
      // At most 4 registry lookups at once, whatever the number of images.
      const limited = limitConcurrency(4);
      const deps = {
        floatingTags: db.getSettings().floatingTags,
        repoDigests: (name: string) => docker.imageRepoDigests(name),
        remoteDigest: (ref: ImageRef) => {
          let p = lookups.get(ref.key);
          if (!p) lookups.set(ref.key, (p = limited(() => remoteDigest(ref))));
          return p;
        },
        indexDigests: async (ref: ImageRef, digest: string) => {
          const key = `${ref.apiHost}/${ref.repo}@${digest}`;
          const kept = floatingIndexes.get(key);
          if (kept) return kept;
          const r = await limited(() => indexDigests(ref, digest));
          if (Array.isArray(r)) {
            // ponytail: one entry per index digest seen behind a pin; cleared past 500 instead of an LRU.
            if (floatingIndexes.size >= 500) floatingIndexes.clear();
            floatingIndexes.set(key, r);
          }
          return r;
        },
      };
      const checks = await Promise.all(db.listStacks().flatMap((s) => s.containers.map((ctn) => checkContainerFloating(ctn, deps))));
      const skipped = new Set<FloatingCheck>();
      await Promise.all(
        checks.map(async (ch) => {
          const stack = ch.state === 'floating-behind' ? db.getStack(ch.stackName) : undefined;
          // The digest is the one this round read; only its version may still have to be asked.
          const read: ReadTag = async (image) => ({ digest: ch.remoteDigest, version: (ch.remoteDigest && (await limited(() => indexVersion(parseImageRef(image), ch.remoteDigest!)))) || undefined });
          if (stack && (await skippedByOwner(stack, ch.serviceName, ch.image, ch.tag, read))) skipped.add(ch);
        }),
      );
      recordFloatingChecks(db, checks, floatingSeen, (name) => locks.isStackLocked(name) !== null, (ch) => skipped.has(ch));
      events.broadcast('state', { at: Date.now() });
      return checks;
    })().finally(() => {
      floatingRun = null;
    });
    return floatingRun;
  }

  uiApi.post('/updates/check-floating', async (c) => c.json({ checks: await checkFloatingTags() }));

  uiApi.post('/watchers/wud/sync', async (c) => {
    const settings = db.getSettings();
    const body = (await c.req.json().catch(() => ({}))) as { url?: string };
    const url = (body.url || settings.wudApiUrl).trim();
    if (!url) return c.json({ error: 'Set WUD API URL first (e.g. http://wud:3000)' }, 400);
    try {
      const res = await syncWudFromApi(url, true);
      return c.json({ ok: true, found: res.found, matched: res.matched });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  });

  // External Operator API Key Management
  uiApi.get('/operator-keys', (c) => c.json({ keys: db.listOperatorApiKeys() }));

  uiApi.post('/operator-keys', async (c) => {
    const schema = z.object({
      name: z.string().min(1).max(64),
      scope: z.enum(['read', 'tags-and-tiers', 'lifecycle-ops', 'full-access']),
      allowEnvAccess: z.boolean().default(false),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const created = await idempotency.run('POST:/operator-keys', c.req.header('Idempotency-Key'), () => {
      const res = db.createOperatorApiKey(parsed.data);
      db.addWorkLog({
        queueId: null,
        stackName: 'system',
        actor: 'user',
        provider: null,
        outcome: 'info',
        summary: `Created Operator API key "${res.record.name}" (scope: ${res.record.scope})`,
        details: null,
      });
      return res;
    });
    return c.json({ ok: true, ...created });
  });

  uiApi.post('/operator-keys/:id/revoke', (c) => {
    db.revokeOperatorApiKey(c.req.param('id'));
    return c.json({ ok: true });
  });

  uiApi.get('/queue', (c) => {
    const body: QueueResponse = { queue: db.listQueue(100), workLogs: db.listWorkLogs(100) };
    return c.json(body);
  });

  uiApi.post('/queue', async (c) => {
    const schema = z.object({
      stackName: z.string().min(1),
      kind: z.enum(['health-fix', 'major-update', 'manual-task']).default('manual-task'),
      summary: z.string().min(1),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid-body' }, 400);
    const item = db.enqueue({ ...parsed.data, actor: 'admin' });
    if (!item) {
      const hold = db.getStack(parsed.data.stackName)?.hold;
      return c.json({ error: hold ? heldMessage(parsed.data.stackName, hold) : 'not-queued' }, 409);
    }
    events.broadcast('queue', item);
    // C02 fix round, P2: a protected stack gets no agent job; enqueue stored it cancelled with the reason.
    if (item.status === 'cancelled' && item.lastError === protectedJobReason(parsed.data.stackName)) {
      return c.json({ error: item.lastError, code: 'protected', reason: item.lastError, stack: parsed.data.stackName, action: 'agent-job', item }, 403);
    }
    return c.json({ ok: true, item });
  });

  uiApi.post('/queue/:id/cancel', async (c) => {
    await worker.cancel(c.req.param('id'));
    events.broadcast('queue', { cancelled: c.req.param('id') });
    return c.json({ ok: true });
  });

  /** p17 X12: an escalated job is answered once: Retry (a fresh job, the old one closed) or Dismiss (closed, logged). */
  const escalatedItem = (id: string) => {
    const item = db.getQueueItem(id);
    if (!item) return { error: 'not-found' as const, status: 404 as const };
    if (item.status !== 'escalated') return { error: 'not-escalated' as const, status: 409 as const };
    return { item };
  };

  // Dismiss all: every escalated job closed at once, each with its work-log row as a single Dismiss writes.
  uiApi.post('/queue/dismiss-escalated', (c) => {
    const items = db.listQueue(10_000).filter((q) => q.status === 'escalated');
    const at = new Date().toISOString();
    for (const item of items) {
      db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: at });
      db.addWorkLog({ queueId: item.id, stackName: item.stackName, actor: 'user', provider: null, outcome: 'info', summary: `Dismissed the escalated ${item.kind} job for ${item.stackName} (Dismiss all)`, details: item.lastError });
    }
    if (items.length) events.broadcast('queue', { dismissed: items.map((q) => q.id) });
    return c.json({ ok: true, dismissed: items.length });
  });

  uiApi.post('/queue/:id/dismiss', (c) => {
    const found = escalatedItem(c.req.param('id'));
    if (!found.item) return c.json({ error: found.error }, found.status);
    const { item } = found;
    db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
    db.addWorkLog({ queueId: item.id, stackName: item.stackName, actor: 'user', provider: null, outcome: 'info', summary: `Dismissed the escalated ${item.kind} job for ${item.stackName}`, details: item.lastError });
    events.broadcast('queue', { dismissed: item.id });
    return c.json({ ok: true });
  });

  uiApi.post('/queue/:id/retry', (c) => {
    const found = escalatedItem(c.req.param('id'));
    if (!found.item) return c.json({ error: found.error }, found.status);
    const { item } = found;
    const fresh = db.enqueue({ stackName: item.stackName, containerName: item.containerName, kind: item.kind, summary: item.summary, payload: item.payload, actor: 'admin' });
    if (!fresh) {
      const hold = db.getStack(item.stackName)?.hold;
      return c.json({ error: hold ? heldMessage(item.stackName, hold) : 'not-queued' }, 409);
    }
    if (fresh.status === 'cancelled' && fresh.lastError === protectedJobReason(item.stackName)) {
      return c.json({ error: fresh.lastError, code: 'protected', reason: fresh.lastError, stack: item.stackName, action: 'agent-job', item: fresh }, 403);
    }
    db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString() });
    // R15: the 24-hour limit may have put the new job off; say so, in the reply and in the work log.
    const deferred = fresh.status === 'deferred';
    const when = deferred && fresh.deferredUntil ? ` until ${fresh.deferredUntil}` : '';
    db.addWorkLog({
      queueId: fresh.id,
      stackName: item.stackName,
      actor: 'user',
      provider: null,
      outcome: 'info',
      summary: deferred ? `Retried the escalated ${item.kind} job for ${item.stackName}; deferred${when} by the 24-hour attempt limit` : `Retried the escalated ${item.kind} job for ${item.stackName}`,
      details: item.lastError,
    });
    events.broadcast('queue', fresh);
    return c.json({ ok: true, item: fresh, deferred });
  });

  // U02: read again on every open, so a fixed mount or a downloaded image shows at once.
  uiApi.get('/setup-check', async (c) => {
    const body: SetupCheckResponse = { checks: await setupChecks({ db, docker, stacksDir: cfg.stacksDir, backupsDir: cfg.backupsDir, freeBytes: backups.freeBytes, agents: !deps.helper }) };
    return c.json(body);
  });

  /** Over the link a secret setting leaves empty, and `hiddenSettings` names the ones that are set. */
  const settingsFor = <T extends object>(c: Context, s: T): T & { hiddenSettings?: string[] } => {
    if (!linkLevel(c)) return s;
    const hidden = Object.entries(s).filter(([k, v]) => SECRET_SETTINGS.has(k) && v);
    return { ...s, ...Object.fromEntries(hidden.map(([k, v]) => [k, typeof v === 'string' ? '' : null])), hiddenSettings: hidden.map(([k]) => k) };
  };

  /**
   * What comes back over the link: a secret was shown as empty, so an empty one was not changed. Null removes it. A
   * channel's last result is this machine's own and is never taken from there.
   */
  const withoutHidden = (c: Context, sent: unknown): unknown =>
    linkLevel(c) && sent && typeof sent === 'object' && !Array.isArray(sent)
      ? Object.fromEntries(
          Object.entries(sent)
            .filter(([k, v]) => k !== 'hiddenSettings' && !(SECRET_SETTINGS.has(k) && (v === '' || k.endsWith('Status'))))
            .map(([k, v]) => [k, SECRET_SETTINGS.has(k) && v === null ? '' : v]),
        )
      : sent;

  uiApi.get('/settings', (c) => {
    const body: SettingsResponse = { settings: settingsFor(c, db.getSettings()) };
    return c.json(body);
  });

  /** Spec § a8 at save time: a rehearsal dir is refused when it is saved, not first when a rehearsal runs. Empty = off. */
  const rehearsalDirRefusal = async (s: unknown): Promise<string | null> => {
    const d = s && typeof s === 'object' ? (s as { rehearsalDir?: unknown }).rehearsalDir : undefined;
    if (d === undefined || d === '') return null;
    if (typeof d !== 'string') return 'rehearsalDir must be a string';
    return checkRehearsalDir(d, cfg.stacksDir, deps.mountinfo);
  };

  uiApi.get('/watchers/url-secret-refused', (c) => c.json({ at: urlSecretRefusedAt === null ? null : new Date(urlSecretRefusedAt).toISOString() }));

  uiApi.get('/watchers/detected', (c) => {
    const containers = db.listStacks().flatMap((s) => s.containers);
    return c.json({ detected: detectInstalledWatchers(containers) });
  });

  uiApi.patch('/settings', async (c) => {
    const raw = withoutHidden(c, (await c.req.json().catch(() => ({}))) as unknown);
    // R09: only known settings with the right shape; the 400 names the field and never repeats what was sent.
    const checked = parseSettingsPatch(raw, db.getSettings());
    if (!checked.ok && checked.refusal.code !== 'invalid-field') return c.json(checked.refusal, 400);
    const body = (checked.ok ? checked.patch : raw) as Record<string, unknown>;
    if (typeof body.sablierUrl === 'string') body.sablierUrl = body.sablierUrl.trim();
    const bad = (await rehearsalDirRefusal(body)) ?? (typeof body.sablierUrl === 'string' && body.sablierUrl ? await sablierUrlRefusal(body.sablierUrl) : null);
    if (bad) return c.json({ error: bad }, 400);
    if ('restoreAllowedReaders' in body) {
      const r = body.restoreAllowedReaders;
      if (!Array.isArray(r) || !r.every((n) => typeof n === 'string')) return c.json({ error: 'restoreAllowedReaders must be a list of container names' }, 400);
      body.restoreAllowedReaders = [...new Set(r.map((n: string) => n.trim()).filter(Boolean))];
    }
    if ('backupMountMaxGb' in body) {
      const g = body.backupMountMaxGb;
      if (typeof g !== 'number' || !Number.isFinite(g) || g < 0) return c.json({ error: 'backupMountMaxGb must be a number of GB, 0 or more (0 = no limit)' }, 400);
    }
    if ('floatingTags' in body) {
      const f = body.floatingTags;
      const tags = Array.isArray(f) && f.every((n) => typeof n === 'string') ? [...new Set(f.map((n: string) => n.trim()).filter(Boolean))] : null;
      // Docker's tag grammar: no spaces, no @digest, no colon.
      if (!tags || !tags.every((n) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(n))) return c.json({ error: 'floatingTags must be a list of plain image tags (letters, digits, _ . -)' }, 400);
      body.floatingTags = tags;
    }
    if ('costlyRecipePolicy' in body && body.costlyRecipePolicy !== 'wait' && body.costlyRecipePolicy !== 'warn') {
      return c.json({ error: 'costlyRecipePolicy must be wait or warn' }, 400);
    }
    if ('rehearsalMaxAgeH' in body) {
      const h = body.rehearsalMaxAgeH;
      if (typeof h !== 'number' || !Number.isFinite(h) || h <= 0) return c.json({ error: 'rehearsalMaxAgeH must be a number of hours above 0' }, 400);
    }
    if ('ladderStopPatterns' in body) {
      const l = body.ladderStopPatterns;
      if (!Array.isArray(l) || !l.every((n) => typeof n === 'string')) return c.json({ error: 'ladderStopPatterns must be a list of patterns' }, 400);
      body.ladderStopPatterns = [...new Set(l.map((n: string) => n.trim()).filter(Boolean))];
    }
    // C05 review P2/P3: the agent session limits and the automatic call's switch.
    if ('agentMaxAttempts' in body) {
      const n = body.agentMaxAttempts;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) return c.json({ error: 'agentMaxAttempts must be a whole number from 1 to 10' }, 400);
    }
    if ('agentMaxMinutes' in body) {
      const n = body.agentMaxMinutes;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 1 || n > 240) return c.json({ error: 'agentMaxMinutes must be a number of minutes from 1 to 240' }, 400);
    }
    if ('agentOnFailedUpdate' in body && typeof body.agentOnFailedUpdate !== 'boolean') return c.json({ error: 'agentOnFailedUpdate must be true or false' }, 400);
    // The per-setting checks above keep their own wording; any other wrong shape is refused here.
    if (!checked.ok) return c.json(checked.refusal, 400);
    // An enabled login provider Quietus cannot read fails every job one by one (and alerts each time): refused here instead.
    const missing = Array.isArray(body.providerChain) ? (body.providerChain as ProviderEntry[]).map(loginFolderMissing).find(Boolean) : null;
    if (missing) return c.json({ error: missing, field: 'providerChain' }, 400);
    const no = await defaultRetentionGuard(c, body);
    if (no) return no;
    const before = db.getSettings() as unknown as Record<string, unknown>;
    const settings = db.updateSettings(body);
    // U05: names only, a value can be a secret. A test's result is saved here too, and its test has its own row.
    const changed = Object.keys(body).filter((k) => !k.endsWith('Status') && JSON.stringify(before[k]) !== JSON.stringify((settings as unknown as Record<string, unknown>)[k]));
    if (changed.length) db.addWorkLog({ queueId: null, stackName: 'system', actor: 'user', provider: null, outcome: 'info', summary: `Changed settings: ${changed.join(', ')}`, details: null });
    events.broadcast('settings', { theme: settings.theme });
    return c.json({ settings: settingsFor(c, settings) });
  });

  uiApi.post('/notifications/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { target?: string };
    const heartbeat = body.target === 'heartbeat';
    const channel = ALERT_CHANNELS.find((ch) => ch.id === body.target) ?? ALERT_CHANNELS[0]!;
    const settings = db.getSettings();
    const name = heartbeat ? 'heartbeat' : channel.id;
    if (!(heartbeat ? settings.heartbeatUrl : settings[channel.url]).trim()) {
      const what = heartbeat ? 'the heartbeat URL' : { discord: 'a Discord webhook URL', generic: 'a generic webhook URL', ntfy: 'your ntfy topic URL', gotify: "your Gotify server's URL", apprise: 'your Apprise API URL' }[channel.id];
      const message = `Paste ${what} in the box above first, then press the test button.`;
      return c.json({ ok: false, message, error: message }, 400);
    }
    const { why, answered } = heartbeat ? await pingHeartbeat(settings.heartbeatUrl) : await sendTestAlert(channel, settings);
    const status = { ok: why === null, at: new Date().toISOString(), message: why ?? 'Delivered' };
    const updated = db.updateSettings({ [heartbeat ? 'heartbeatStatus' : channel.status]: status });
    db.addWorkLog({
      queueId: null,
      stackName: 'system',
      actor: 'quietus',
      provider: null,
      outcome: status.ok ? 'info' : 'error',
      summary: `Tested ${name}: ${status.message}`,
      details: why,
    });
    events.broadcast('state', { at: Date.now() });
    // What the address answered can hold its secret: over the link only whether it arrived.
    const shown = linkLevel(c) ? { ...status, message: status.ok ? 'Delivered' : "The test did not arrive. That machine's work log says why." } : status;
    return c.json({ ok: status.ok, status: shown, settings: settingsFor(c, updated) }, answered ? 200 : 502);
  });

  // U08: alerts to this phone or browser. Its address is a secret, so every call is a POST with it in the body, never the URL.
  const pushEndpoint = z.string().min(1).max(1024);
  const pushRoute = <T>(name: string, shape: z.ZodType<T>, act: (user: string, body: T) => object | Promise<object>) =>
    uiApi.post(`/push/${name}`, async (c: Context) => {
      const body = shape.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: `The request is not what /api/push/${name} takes. Nothing was changed.` }, 400);
      const answer: object & { status?: PushRefusal['status'] } = await act(String(c.get('user')), body.data);
      return c.json(answer, answer.status ?? 200);
    });
  pushRoute('state', z.strictObject({ endpoint: pushEndpoint.optional() }), (user, b) => push.state(user, b.endpoint));
  pushRoute(
    'save',
    z.strictObject({
      endpoint: pushEndpoint,
      keys: z.strictObject({ p256dh: z.string().max(100), auth: z.string().max(100) }).optional(),
      replaces: pushEndpoint.optional(),
      problems: z.boolean().optional(),
      approvals: z.boolean().optional(),
      successes: z.boolean().optional(),
    }),
    (user, b) => push.save(user, b),
  );
  pushRoute('off', z.strictObject({ endpoint: pushEndpoint }), (user, b) => push.off(user, b.endpoint));
  pushRoute('test', z.strictObject({ endpoint: pushEndpoint }), (user, b) => push.test(user, b.endpoint));
  pushRoute('look', z.strictObject({ what: z.string().min(1).max(200) }), (_user, b) => {
    push.look(b.what);
    return { ok: true };
  });

  uiApi.get('/config/export', (c) => {
    const all = db.exportConfig();
    return c.json({ ...all, settings: settingsFor(c, all.settings) });
  });

  /** The document to import. `left`: a helper leaves the agent settings out, because no agent runs there. */
  async function importBody(c: Context): Promise<{ body: Parameters<QuietusDB['importConfig']>[0]; left: string[] }> {
    const body = (await c.req.json().catch(() => ({}))) as Parameters<QuietusDB['importConfig']>[0];
    if (!body || typeof body !== 'object' || !('settings' in body)) return { body, left: [] };
    const settings = withoutHidden(c, body.settings);
    const left = deps.helper && settings && typeof settings === 'object' ? AGENT_SETTINGS.filter((k) => Reflect.has(settings, k)) : [];
    for (const k of left) Reflect.deleteProperty(settings as object, k);
    Object.assign(body, { settings });
    return { body, left };
  }

  // X13: a dry run of the import below. Same checks, same words, writes nothing; the import still asks the retention confirm itself.
  uiApi.post('/config/import/preview', async (c) => {
    const { body, left } = await importBody(c);
    try {
      parseImportDoc(body, db.getSettings(), (name) => db.getStack(name));
    } catch (err) {
      if (err instanceof BodyRefusedError) return c.json(err.refusal, 400);
      throw err;
    }
    const bad = await rehearsalDirRefusal(body.settings);
    if (bad) return c.json({ error: bad }, 400);
    try {
      const preview = db.previewImport(body);
      return c.json({ ...preview, droppedSettings: [...left, ...preview.droppedSettings] });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  uiApi.post('/config/import', async (c) => {
    const { body, left } = await importBody(c);
    // R09: the whole document is checked first; a refusal names the stack and the field, and nothing is written.
    try {
      parseImportDoc(body, db.getSettings(), (name) => db.getStack(name));
    } catch (err) {
      if (err instanceof BodyRefusedError) return c.json(err.refusal, 400);
      throw err;
    }
    const bad = await rehearsalDirRefusal(body.settings);
    if (bad) return c.json({ error: bad }, 400);
    const no = await defaultRetentionGuard(c, body.settings);
    if (no) return no;
    // C02: db.importConfig checks every tag first (400 on a bad one) and never removes `protected` or changes a
    // protected stack's guarded fields; the response names the stacks it kept that way.
    let kept: ReturnType<QuietusDB['importConfig']>;
    try {
      kept = db.importConfig(body);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    events.broadcast('state', { at: Date.now() });
    // droppedSettings: the names of the settings that were left out (names only): the agents' on a helper, and keys this version does not know.
    return c.json({ ok: true, ...kept, droppedSettings: [...left, ...kept.droppedSettings] });
  });

  uiApi.get('/events', (c) => {
    return streamSSE(c, async (stream) => {
      const unsub = events.subscribe((event, data) => {
        void stream.writeSSE({ event, data: JSON.stringify(data) });
      });
      stream.onAbort(() => unsub());
      await stream.writeSSE({ event: 'connected', data: JSON.stringify({ ok: true }) });
      while (!stream.aborted) {
        await stream.sleep(25_000);
        await stream.writeSSE({ event: 'ping', data: '{}' });
      }
    });
  });

  // Rehearsals (C01): same admin session. Building the runner starts nothing.
  const rehearsals = new RehearsalStore(db.sqlite);
  const recipes = new RecipeStore(db.sqlite);
  const rehearsalRunner =
    deps.rehearsalRunner ??
    new RehearsalRunner({
      run: dockerCli,
      db,
      store: rehearsals,
      recipes,
      locks,
      stacksDir: cfg.stacksDir,
      selfImage: () => defaultSelfImage(dockerCli),
      // Read on first use: building the app writes nothing to the data folder.
      get owner() {
        return instanceId(sandboxDataDir());
      },
    });
  // C05 part 2: an agent's sandbox calls Quietus by its alias on the sandbox network, as the queue worker's does.
  agentSessions = new AgentSessions({ runner: rehearsalRunner, worker, recipes, db, providers, apiBaseUrl: `http://${SANDBOX_API_ALIAS}:${cfg.port}` });
  const moveStore = new MoveStore(db.sqlite);
  const agentsFor = (clicked: boolean) => (clicked || db.getSettings().agentOnFailedUpdate ? providers() : []);
  const say = moveMessages({ updater, getStack: (n) => db.getStack(n) ?? undefined, uiUrl: cfg.publicUrl });
  moves = new MoveManager({
    checkFailed: say.checkFailed,
    recovered: say.recovered,
    run: dockerCli,
    settle: (names, services, maxS) => rehearsalRunner.settle(names, services, maxS),
    locks,
    store: moveStore,
    stacksDir: cfg.stacksDir,
    getStack: (n) => db.getStack(n) ?? undefined,
    listStacks: () => db.listStacks(),
    worker,
    settings: () => db.getSettings(),
    selfImage: () => defaultSelfImage(dockerCli),
    get owner() {
      return instanceId(sandboxDataDir());
    },
    apiBaseUrl: `http://${SANDBOX_API_ALIAS}:${cfg.port}`,
    releaseNotes: (s, service, from, to) => moveNotes(from, to, s.containers.find((x) => x.serviceName === service)?.labels['org.opencontainers.image.source']),
    log: (row, outcome, summary, details) => void db.addWorkLog({ queueId: null, stackName: row.stack, actor: 'quietus', provider: null, outcome: outcome === 'resolved' ? 'updated' : outcome, summary, details }),
  });
  moveScheduler = new MoveScheduler({
    manager: moves,
    store: moveStore,
    getStack: (n) => db.getStack(n) ?? undefined,
    listStacks: () => db.listStacks(),
    settings: () => db.getSettings(),
    agents: !deps.helper,
    providers: agentsFor,
    digest: (image) => remoteDigest(parseImageRef(image)),
    moved: (row) => {
      db.clearPendingUpdate(row.stack, row.service);
      // The old image cannot read the moved data: no one-click way back to it.
      db.setPreviousImage(row.stack, row.service, null);
      say.moved(row);
    },
    undone: say.undone,
    backupNot: (name) => restoredBackup(db.listBackups(name)),
    link: (s, p) => releaseLink(s.containers.find((x) => x.serviceName === p.serviceName), p.newTag),
    longWait: say.longWait,
    changed: () => events.broadcast('state', { at: Date.now() }),
  });
  // Every mutating rehearsal route asks C02's adminGuard first (protected-routes.test.ts runs the recipe rows).
  uiApi.route('/', createRehearsalRoutes({ runner: rehearsalRunner, store: rehearsals, recipes, locks, guard: adminGuard, agents: agentSessions, getStack: (n) => db.getStack(n), onError: (id, e) => console.error(`[quietus] rehearsal ${id}: ${(e as Error).message}`) }));

  app.route('/api', uiApi);

  // Serve built Vite/React frontend in production
  const clientDist = deps.clientDist ?? path.resolve(process.cwd(), 'dist/client');
  if (!deps.helper && fs.existsSync(clientDist)) mountClient(app, clientDist);

  /** Every registered handler and middleware (method ALL = `.use`), straight from Hono. */
  const routes = (): Array<{ method: string; path: string }> => app.routes.map((r) => ({ method: r.method, path: r.path }));
  return { app, routes, refreshStatsCache, syncWudFromApi, checkFloatingTags, briefings, agentSessions, recipes, loginThrottle, moves, moveScheduler, fleet };
}
