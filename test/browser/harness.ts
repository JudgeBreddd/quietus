// T08: the browser test harness. A real Quietus app (createApp, a temp data dir, the typed FakeDocker) serving a real
// built client, driven by playwright-core in the cached Chromium. Only ever run in the dev space, at level `browser`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAdaptorServer } from '@hono/node-server';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core';
import { cachedChromium } from '../../scripts/chromium-path.mjs';
import type { SandboxRunner } from '../../src/server/agent-session.js';
import { createApp } from '../../src/server/app.js';
import { hashPassword } from '../../src/server/auth.js';
import { BackupManager } from '../../src/server/backups.js';
import type { RuntimeConfig } from '../../src/server/config.js';
import { QuietusDB } from '../../src/server/db.js';
import { RehearsalRunner } from '../../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../../src/server/rehearsal/store.js';
import { RecipeStore } from '../../src/server/rehearsal/recipe.js';
import type { DockerApi } from '../../src/server/docker.js';
import { door } from '../../src/server/link/door.js';
import { joinKey, LinkHelper } from '../../src/server/link/helper.js';
import { MachineStore } from '../../src/server/link/machines.js';
import { LinkMain } from '../../src/server/link/main.js';
import type { MachineLevel } from '../../src/shared/machine-levels.js';
import { IdempotencyCache, OperationLockManager } from '../../src/server/locks.js';
import { HealthMonitor } from '../../src/server/monitor.js';
import { WorkQueueWorker } from '../../src/server/queue.js';
import { EventHub } from '../../src/server/sse.js';
import { StackUpdater } from '../../src/server/updater.js';
import { FakeDocker } from '../helpers/fake-docker.js';
import { makeContainer } from '../helpers/make-stack.js';

export const ADMIN = { username: 'admin', password: 'correct-horse-battery' };
export const WIDTHS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
] as const;
/** X06: the phone and the tablet, where the layout changes. */
export const SMALL_WIDTHS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 768, height: 1024 },
] as const;
export type Width = (typeof WIDTHS)[number] | (typeof SMALL_WIDTHS)[number];
/** X06: one image name with no break points, to see that it wraps. */
export const LONG_IMAGE = 'registry.example.com/organisation-with-a-long-name/team-platform-services/an-extremely-long-image-name-without-any-break-points:1.36.0-alpine3.19.1-with-extra-build-metadata';

/** The built client, once per process: vite builds into a temp folder, never into dist/. */
let built: string | undefined;
export function buildClient(): string {
  if (built) return built;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-client-'));
  execFileSync(path.join(process.cwd(), 'node_modules', '.bin', 'vite'), ['build', '--outDir', out, '--emptyOutDir'], { stdio: 'pipe' });
  built = out;
  return out;
}

export interface Seeded {
  url: string;
  db: QuietusDB;
  docker: FakeDocker;
  /** The locks the app and its updater share, so a test can hold a stack as a running operation does. */
  locks: OperationLockManager;
  dir: string;
  /** Every request path the browser made to this server, in order (set by the harness's server wrapper). */
  requests: string[];
  /** Where each phone alert was sent; the push company is a stand-in that takes them all. */
  pushed: string[];
  /** Answers the update briefing that is running. */
  briefing: { answer: (stdout: string) => void };
  /** A session cookie for the admin, so a test can start logged in. */
  sessionToken: string;
  /** The machines of a main one. */
  link: LinkMain;
  /** The app itself, to run it as a helper. */
  fetch: (req: Request) => Response | Promise<Response>;
  /** What index.ts gives a helper's link: a state event to its open pages. */
  changed: () => void;
  close(): Promise<void>;
}

/** What one seeded app is, when a test names its own. */
export interface SeedApp {
  name: string;
  image: string;
  state?: 'running' | 'exited';
  update?: { newTag: string; semverDiff: 'patch' | 'minor' | 'major' };
}

/** The names of the 36 seeded stacks: stack-00 is Quietus itself, 01-02 are loose exited containers, odd ones are stateful. */
export const STACK_NAMES = Array.from({ length: 36 }, (_, i) => (i === 0 ? 'quietus' : i <= 2 ? `loose-${i}` : `stack-${String(i).padStart(2, '0')}`));

export interface StartOptions {
  /** No admin yet: the first-run setup form. Nothing else is seeded. */
  firstRun?: boolean;
  /** Overrides on the fake Docker (the harness gives every call the UI makes a quiet answer). */
  docker?: Partial<DockerApi>;
  /** It works for a main one (see `joinTo`). */
  helper?: boolean;
  /** These apps, each with an update level, instead of the 36. */
  apps?: SeedApp[];
}

export async function startServer(opts: StartOptions = {}): Promise<Seeded> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-browser-'));
  const stacksDir = path.join(dir, 'stacks');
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
  fs.mkdirSync(stacksDir, { recursive: true });
  const db = new QuietusDB(cfg.dbPath, cfg.trustProxyHeader);
  // What Docker reports: the seeded containers, so a sync (POST /api/stacks/sync, the 30 s monitor) changes nothing. An empty list would strip every stack of its containers and make it Stateless.
  let reported: ReturnType<typeof seed> = [];
  const docker = new FakeDocker({
    ping: async () => true,
    listContainers: async () => reported,
    listImages: async () => [],
    listOrphanVolumes: async () => ['c', 'd'].map((c) => ({ name: c.repeat(64), sizeBytes: 90_000_000, createdAt: new Date().toISOString() })),
    listImageUsage: async () => new Map<string, string[]>(),
    getContainerLogs: async (name: string) => `${name} | started\n${name} | listening on :80\n`,
    composeConfigValidate: async () => ({ ok: true }),
    checkOwnStacksMount: async () => ({ ok: true }),
    collectStatsSnapshot: async () => ({ updatedAt: new Date().toISOString(), byContainer: {}, byStack: {} }),
    ...opts.docker,
  });
  const backups = new BackupManager(db, docker, cfg.backupsDir);
  const locks = new OperationLockManager();
  const updater = new StackUpdater(db, docker, backups, cfg.stacksDir, undefined, locks);
  const events = new EventHub();
  const idempotency = new IdempotencyCache();
  const worker = new WorkQueueWorker(db, docker, updater, events, cfg.publicUrl, cfg.publicUrl);
  // The same broadcast the real server wires (index.ts), so a state event reaches the browser as it would in production.
  const monitor = new HealthMonitor(db, docker, updater, () => events.broadcast('state', { at: Date.now() }), cfg.stacksDir);
  // No test may reach the real docker binary: a rehearsal runner whose every CLI call throws.
  const rehearsalRunner = new RehearsalRunner({
    run: async () => {
      throw new Error('unexpected docker CLI call');
    },
    db,
    store: new RehearsalStore(db.sqlite),
    recipes: new RecipeStore(db.sqlite),
    locks,
    stacksDir: cfg.stacksDir,
    selfImage: async () => {
      throw new Error('unexpected docker CLI call');
    },
    logs: async () => {
      throw new Error('unexpected docker CLI call');
    },
    owner: 'browser-test',
  });
  // An update briefing's agent: it answers when the test says so.
  const briefing: Seeded['briefing'] = { answer: () => undefined };
  const briefingSandbox: SandboxRunner = async () => ({
    ok: true, providerId: 'claude/test', sessionId: 'briefing', stderr: '', providerError: false,
    stdout: await new Promise<string>((resolve) => (briefing.answer = resolve)),
  });
  const pushed: string[] = [];
  const push = { fetch: async (url: string | URL | Request) => (pushed.push(String(url)), new Response(null, { status: 201 })), sleep: async () => undefined };
  const link = new LinkMain(new MachineStore(db.sqlite), dir);
  const app = createApp({ ...(opts.helper ? { helper: true } : { link }), push, cfg, db, docker, backups, updater, events, locks, idempotency, worker, monitor, rehearsalRunner, briefingSandbox, clientDist: buildClient() });

  let sessionToken = '';
  if (!opts.firstRun) {
    db.createAdminUserIfEmpty(ADMIN.username, await hashPassword(ADMIN.password));
    sessionToken = db.createSession(ADMIN.username);
    reported = opts.apps ? seedApps(db, stacksDir, opts.apps) : seed(db, stacksDir);
  }

  const requests: string[] = [];
  const screen = createAdaptorServer({
    fetch: (req: Request) => {
      requests.push(new URL(req.url).pathname);
      return app.app.fetch(req);
    },
  });
  // Shared with the link, as index.ts does it.
  const server = screen as Server;
  link.joining = door(server, link.take).joining;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    db,
    docker,
    locks,
    dir,
    requests,
    pushed,
    briefing,
    sessionToken,
    link,
    fetch: (req) => app.app.fetch(req),
    changed: () => events.broadcast('state', { at: Date.now() }),
    close: async () => {
      link.close();
      if ('closeAllConnections' in screen) screen.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Connects a second Quietus (`startServer({ helper: true })`) to this one over the real link. `leave` cuts it, as a machine that goes off does. */
export async function joinTo(main: Seeded, helper: Seeded, name: string, level: MachineLevel = 'everything'): Promise<{ id: string; leave: () => void; back: () => Promise<void> }> {
  await main.link.setAddresses([new URL(main.url).host]);
  const { id, key } = await main.link.add(name, level);
  const parsed = joinKey({ QUIETUS_JOIN: key }, helper.dir);
  if (!parsed) throw new Error('no key');
  let end: LinkHelper;
  const back = async () => {
    end = new LinkHelper({ key: parsed, dataDir: helper.dir, version: '0.4.0', fetch: helper.fetch, changed: helper.changed });
    void end.dial();
    for (let i = 0; main.link.list().find((m) => m.id === id)?.state !== 'connected'; i++) {
      if (i > 200) throw new Error(`${name} never connected`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  await back();
  return { id, leave: () => end.close(), back };
}

function seedApps(db: QuietusDB, stacksDir: string, apps: SeedApp[]) {
  const containers = apps.map((a) => {
    const dirOf = path.join(stacksDir, a.name);
    fs.mkdirSync(dirOf, { recursive: true });
    const composeFile = path.join(dirOf, 'docker-compose.yml');
    fs.writeFileSync(composeFile, `services:\n  ${a.name}:\n    image: ${a.image}\n`);
    const state = a.state ?? 'running';
    return makeContainer({ name: a.name, stackName: a.name, serviceName: a.name, image: a.image, currentTag: a.image.split(':')[1] ?? 'latest', state, health: state === 'running' ? 'healthy' : 'none', exitCode: state === 'running' ? null : 1, composeFile });
  });
  db.upsertDiscoveredContainers(containers, containers.map((c) => ({ name: c.stackName, composeFile: c.composeFile as string })));
  for (const a of apps)
    db.updateStack(a.name, {
      tier: 'auto-minor',
      ...(a.update ? { pendingUpdate: { serviceName: a.name, containerName: a.name, currentTag: a.image.split(':')[1] ?? 'latest', watcher: 'wud', detectedAt: new Date().toISOString(), ...a.update } } : {}),
    });
  return containers;
}

/** 36 stacks (mixed stateful and stateless, Quietus itself, two loose exited containers), one escalated queue item, one pending update, one backup. */
function seed(db: QuietusDB, stacksDir: string) {
  const containers = STACK_NAMES.map((name, i) => {
    const dirOf = path.join(stacksDir, name);
    fs.mkdirSync(dirOf, { recursive: true });
    const composeFile = path.join(dirOf, 'docker-compose.yml');
    fs.writeFileSync(composeFile, `services:\n  ${name}:\n    image: busybox:1.36\n`);
    fs.writeFileSync(path.join(dirOf, '.env'), 'TZ=UTC\n');
    const loose = i === 1 || i === 2;
    const stateful = !loose && i % 2 === 1;
    return makeContainer({
      name,
      stackName: name,
      serviceName: name,
      image: i === 34 ? LONG_IMAGE : stateful ? 'postgres:16' : 'busybox:1.36',
      currentTag: stateful ? '16' : '1.36',
      state: loose ? 'exited' : 'running',
      health: loose ? 'none' : 'healthy',
      // loose-2 died with a non-zero code: not a stack Quietus manages, so it must not count as "needs attention" (p17 review r1)
      exitCode: loose ? (i === 2 ? 1 : 0) : null,
      // p17 X10: a container started with `docker run` has no compose file (discovery gives it no stack of its own)
      composeFile: loose ? null : composeFile,
      mounts: stateful ? [{ source: `/data/${name}`, destination: '/var/lib/data', type: 'bind' }] : [],
    });
  });
  db.upsertDiscoveredContainers(containers, containers.filter((c) => c.composeFile).map((c) => ({ name: c.stackName, composeFile: c.composeFile as string })));

  const item = db.enqueue({ stackName: 'stack-04', containerName: 'stack-04', kind: 'health-fix', summary: 'stack-04 keeps failing its health check' });
  if (item) db.updateQueueItem(item.id, { status: 'escalated', attempts: 2, providerUsed: 'claude', lastError: 'Could not find the cause in 2 tries.' });

  db.updateStack('stack-03', {
    pendingUpdate: {
      serviceName: 'stack-03',
      containerName: 'stack-03',
      currentTag: '16',
      newTag: '17',
      semverDiff: 'major',
      watcher: 'wud',
      detectedAt: new Date().toISOString(),
    },
  });

  db.addBackup({
    id: 'backup-seed-1',
    stackName: 'stack-05',
    driver: 'volume-tar',
    backend: 'zstd',
    fromTag: '16',
    location: '/backups/stack-05/seed',
    sizeBytes: 4096,
    createdAt: new Date().toISOString(),
    verified: true,
  });
  return containers;
}

/** One Chromium for the file. If it cannot start, the error says so in full: that is the level's answer, not a skip. */
export async function launch(): Promise<Browser> {
  return chromium.launch({ executablePath: cachedChromium(), args: ['--disable-dev-shm-usage'] });
}

/** Where screenshots go; the paths are printed so the run's log names them. */
export const SHOT_DIR = process.env.QUIETUS_SHOTS || path.join(process.cwd(), 'test-output', 'screenshots');

/** Base64 written to the log so far; past the budget the JPEG quality drops (never a view). */
let logged = 0;
const LOG_BUDGET = 3_000_000;

/**
 * The container is deleted after a run, only the log survives, so each shot is also printed as
 *   SCREENSHOT-BEGIN <name>-<width>.jpg / base64 lines of at most 76 chars / SCREENSHOT-END
 * (full page JPEG). The reporter adds a time and indent to every line; scripts/screenshots-from-log.sh strips them.
 */
export async function shot(page: Page, label: string, w: Width): Promise<string> {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const file = path.join(SHOT_DIR, `${label}-${w.width}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log(`screenshot: ${file} (${fs.statSync(file).size} bytes)`);
  const jpg = await page.screenshot({ type: 'jpeg', quality: logged < LOG_BUDGET ? 60 : 30, fullPage: true });
  const b64 = jpg.toString('base64');
  logged += b64.length;
  process.stdout.write(`SCREENSHOT-BEGIN ${label}-${w.width}.jpg\n${b64.replace(/.{1,76}/g, '$&\n')}SCREENSHOT-END\n`);
  return file;
}

/** A new page at this width, logged in as the admin unless `loggedOut`. Console errors from the app are collected. */
export async function openPage(browser: Browser, s: Seeded, w: Width, loggedOut = false): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: w.width, height: w.height } });
  if (!loggedOut && s.sessionToken) await context.addCookies([{ name: 'quietus_session', value: s.sessionToken, url: s.url }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { page, context, errors };
}

/** The page is as wide as the window: no sideways scroll. */
export async function sidewaysOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** axe-core on the current page: the ids of its critical and serious violations, with where they are. */
export async function seriousA11y(page: Page): Promise<Array<{ id: string; impact: string | null; help: string; count: number; targets: string[] }>> {
  await page.addScriptTag({ path: path.join(process.cwd(), 'node_modules', 'axe-core', 'axe.min.js') });
  return page.evaluate(async () => {
    const axe: { run(): Promise<{ violations: Array<{ id: string; impact: string | null; help: string; nodes: Array<{ target: unknown[] }> }> }> } = Reflect.get(globalThis, 'axe');
    // A button that has just become usable is still fading in, and axe would read the half-faded colour.
    await Promise.all(
      document.getAnimations().filter((x) => x.playState === 'running' && x.effect?.getComputedTiming().endTime !== Infinity).map((x) => x.finished.catch(() => undefined)),
    );
    return (await axe.run()).violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => ({ id: v.id, impact: v.impact, help: v.help, count: v.nodes.length, targets: v.nodes.slice(0, 4).map((n) => String(n.target.join(' '))) }));
  });
}

/** One known-findings entry: where, which rule, its severity and how many elements, so growth or a severity rise fails. */
export function a11yKey(where: string, v: { id: string; impact: string | null; count: number }): string {
  return `${where}: ${v.id} ${v.impact} ×${v.count}`;
}
