/**
 * C01 branch 4: one rehearsal, start to end (spec-phase-13 § a7). Every Docker call goes through the
 * injected docker CLI; every object it makes is `qreh-<id>-*` and labelled `quietus.rehearsal=<id>`, and the
 * only lifecycle commands it runs are on project `qreh-<id>`. Live containers are only inspected, and
 * `docker exec`'d for a read-only database dump (helper.ts).
 *
 * Order: settings check, global lock, compose config, live inspect, measure, plan, protected guard, copy
 * definitions, network mode, sock proxy, subnets, copies and dumps, baseline (settle, logs, load check),
 * candidate (fast-fail, settle, logs), decide, report. `finally`: `compose down -v` on the copy, then the sweep.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { access, chmod, mkdir, rm, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { QuietusSettings, StackRecord } from '../../shared/types.js';
import { composeArgs } from '../compose-args.js';
import { type ImageDigests, repoDigestsOf, resolveStackComposePath } from '../compose.js';
import type { OperationLockManager } from '../locks.js';
import { type ComposeConfig, type ComposeMount, REHEARSAL_LABEL, REHEARSAL_PREFIX, buildCopyDefinition, forbiddenSource } from './copy-def.js';
import { type DockerRun, inContainerTimeout, measure, runSteps, scanDumpFile } from './helper.js';
import { type LiveMount, type MountPlan, type ServiceFacts, checkLoad, containerDbKind, planMounts, tableCountCommand } from './mounts.js';
import { DEFAULT_SECRET_NAMES, type NetworkMode, SOCK_FILE, SOCK_SERVICE, addSockProxy, applyNetworkMode, envEntries, looksSecret } from './networks.js';
import { sockRefusalNote } from './sock-proxy.js';
import { type Decision, type ServiceRun, decide, summaryLines } from './pass-rule.js';
import { guardStack } from '../guard.js';
import { DEFAULT_ALLOW_HOSTS } from './proxy.js';
import type { RehearsalStore } from './store.js';
import { redactSecrets } from '../redact.js';
import { type ProvenAgainst, type Recipe, type RecipeStep, type RecipeStore, type ReplayDeps, composeHash, replay } from './recipe.js';
import { type BindView, bindLayout, copyFiles, copyTargets, envFileCopies, interpolatedEnvNames } from './recipe-copy.js';
import { DEFAULT_SUBNET_POOL, allocateSubnets, assignSubnets, parseProcRoute, subnetsInUse } from './subnets.js';
import { OWNER_LABEL, ROOT_DIR, makeScratch, ownCompose, sweep } from './sweep.js';

const execFileAsync = promisify(execFile);

export interface RehearseRequest {
  stack: string;
  service: string;
  /** `sha256:<hex>` or `repo@sha256:<hex>`; omitted = the candidate runs the old digest (a dry run of the copy). */
  newDigest?: string;
  network?: NetworkMode;
  /** Replay this saved recipe on the copy (spec § a7 step 5); a pass writes its provenAgainst. */
  recipeId?: string;
  /** C05: replay this recipe, not stored anywhere; a pass returns its provenAgainst and the caller stores it. */
  recipe?: Recipe;
  /** C05: keep the copy up from the baseline for an agent session; the copy is removed when this returns or throws. */
  session?: (copy: CopySession) => Promise<void>;
}

/** C05: what an agent session may do to its copy (agent-session.ts); every call acts on project `qreh-<id>` only. */
export interface CopySession {
  id: string;
  services: string[];
  copyName(service: string): string;
  /** One recipe step on this copy, through the same replay as a recipe; set-image, set-env and an env file edit recreate the service. */
  step(s: RecipeStep): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Back to the baseline definition and the copied files; database and overlay writes stay. */
  reset(): Promise<void>;
  /** Aborted when the owner cancels the rehearsal: whatever runs for the session (the agent's sandbox) stops on it. */
  signal: AbortSignal;
  /** The recipe on a fresh copy from the baseline (its own row and copy), for this session's service and digest. */
  replayFresh(r: Recipe): Promise<RehearsalReport>;
  /** p14: the update this copy rehearses: its own service and registry digests (`repo@sha256:..`); newDigest null = none given. */
  update: { service: string; oldDigest: string; newDigest: string | null };
  /** p14: per service, the image the baseline copy runs and its bind mounts (recipe-copy.ts bindLayout): paths only. */
  layout(): { service: string; image: string; mounts: BindView[] }[];
  /** p14: a stack file as this copy holds it now: the jail and the mounts of `edit-config-line`, read from the copy. */
  readFile(file: string): Promise<string>;
}

export interface RunnerDeps {
  run: DockerRun;
  /** `docker logs` with stdout and stderr together. */
  logs?: (container: string, since?: string) => Promise<string>;
  db: { getSettings(): QuietusSettings; getStack(name: string): StackRecord | undefined };
  store: RehearsalStore;
  locks: OperationLockManager;
  stacksDir: string;
  /** Quietus's own image (helpers, proxies). */
  selfImage: () => Promise<string>;
  /** This Quietus's instance id (sandbox.ts `instanceId`): the owner label on every rehearsal object and scratch dir. */
  owner: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Tests: the rehearsal-dir check. */
  checkDir?: (dir: string) => Promise<string | null>;
  /** How long the run waits for the live service's inspect before going on without its old (default 5 s). */
  liveOldMs?: number;
  log?: (id: string, line: string) => void;
  /** The recipes table: a rehearsal with a recipeId reads its recipe here and proves it on a pass. */
  recipes?: Pick<RecipeStore, 'get' | 'prove'>;
}

export interface RehearsalReport {
  result: Decision['result'];
  reasons: string[];
  summary: string[];
  services: Decision['services'];
  mounts: MountPlan['classes'];
  dropped: string[];
  refusedHosts: string[];
  data: Decision['data'];
  recipeId: string | null;
  /** What a passing rehearsal with a recipe proved it against (written to the recipe); null otherwise. */
  provenAgainst: ProvenAgainst | null;
  oldDigest: string | null;
  newDigest: string | null;
  network: NetworkMode;
  /** No new digest: the candidate ran the old digest; never counts toward an auto-update. */
  dryRun: boolean;
  /** Old and new are the same registry digest: the run compared the image with itself (C01-ui final); never counts. */
  sameImage: boolean;
  /** Passed, not advisory, not a dry run, not a self-compare (pass-rule.ts); a recipe is proven only by such a run. */
  countsForAutoUpdate: boolean;
  log: string[];
}

export const LOCK_KEY = 'rehearsal';
const DIGEST = /^(?:([^@\s]+)@)?(sha256:[a-f0-9]{64})$/;
const bare = (d: string): string => d.slice(d.lastIndexOf('@') + 1);
/** Settled without a healthcheck: running this long. */
const RUNNING_SETTLE_S = 20;
const POLL_MS = 2000;
const MAX_LOG_LINES = 5000;

const defaultLogs = async (container: string, since?: string): Promise<string> => {
  const r = await execFileAsync('docker', ['logs', ...(since ? ['--since', since] : []), container], { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
  return `${r.stdout}\n${r.stderr}`;
};

/** Quietus's own image id: `QUIETUS_SELF_IMAGE`, else the image of the container this process runs in. */
export async function defaultSelfImage(run: DockerRun): Promise<string> {
  const env = process.env.QUIETUS_SELF_IMAGE?.trim();
  if (env) return env;
  const img = (await run(['inspect', '--type', 'container', '--format', '{{.Image}}', os.hostname()], 30_000)).trim();
  if (!img) throw new Error('cannot tell which image Quietus runs (set QUIETUS_SELF_IMAGE)');
  return img;
}

/** Reads the host's routes: host network (the point), but no capabilities, no privileges, read-only, nobody. */
export const routeHelperArgs = (id: string, owner: string, image: string): string[] => [
  'run', '--rm', '--network', 'host', '--label', `${REHEARSAL_LABEL}=${id}`, '--label', `${OWNER_LABEL}=${owner}`,
  '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--user', '65534:65534',
  '--entrypoint', 'cat', image, '/proc/net/route',
];

export const newRehearsalId =(): string => randomBytes(6).toString('hex');

/** Masks credential-looking values and `user:pass@` in a line (spec § a10: every log line in a report). */
/** A log line's "NAME: value" where NAME ends in token, key, secret or password (redactSecrets takes NAME=value). */
const LOG_SECRET = /\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD):[ \t]*)(?!\[redacted\])[^\s"',;]+/gi;

export function redact(line: string, secrets: readonly string[]): string {
  let out = line.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s/@]+@/gi, '$1***@');
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('***');
  return out;
}

/**
 * True when `dir` is the root of a file system: its mount entry in /proc/self/mountinfo has root `/` (a disk
 * mounted there, or a whole disk bind-mounted into this container). A bind of a subfolder has a deeper root.
 */
export function isFilesystemRoot(dir: string, mountinfo: string): boolean {
  // The last entry for a mount point is the one on top.
  const entry = mountEntries(mountinfo)
    .filter((m) => m.point === dir)
    .pop();
  return dir === '/' || (entry !== undefined && entry.root === '/');
}

export interface MountEntry {
  root: string;
  point: string;
  fstype: string;
}

/** /proc/self/mountinfo as entries, in file order (a later entry for the same mount point is on top). */
function mountEntries(mountinfo: string): MountEntry[] {
  const unescape = (p: string) => p.replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
  return mountinfo
    .split('\n')
    .map((l) => l.split(' '))
    .filter((f) => f.length > 5)
    .map((f) => ({ root: unescape(f[3] ?? ''), point: unescape(f[4] ?? ''), fstype: f[f.indexOf('-') + 1] ?? '' }));
}

/** File systems that live only in this container (its image layer, a tmpfs): a dir on one is not visible on the host. */
const CONTAINER_ONLY_FS = new Set(['overlay', 'tmpfs', 'devtmpfs', 'proc', 'sysfs', 'mqueue']);

/**
 * The mount `dir` lives on: the deepest mount point covering it (the last one listed wins a tie), or null. A dir
 * whose covering mount is this container's own layer or a tmpfs exists only inside the container, so a helper the
 * docker daemon starts would see a different, empty folder at that path.
 */
export function coveringMount(dir: string, mountinfo: string): MountEntry | null {
  let best: MountEntry | null = null;
  for (const m of mountEntries(mountinfo)) {
    const rel = path.relative(m.point, dir);
    const covers = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    if (covers && (!best || m.point.length >= best.point.length)) best = m;
  }
  return best;
}

/**
 * The folder the socket proxy listens in. The proxy is root with every capability dropped (networks.ts), so it can
 * write only where "other" may: 0755 worked only when Quietus itself ran as root and so owned the folder as root.
 * Reachable on the host only through the rehearsal's own 0700 scratch dir; a copy gets the socket file, not the folder.
 * Called before every start of the proxy: a stopped proxy leaves its socket file behind, and the runner's wait for
 * the file must mean the new socket (a service started on the old file keeps a dead socket: p15, watchtower).
 */
export async function makeSockDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o777);
  await rm(path.join(dir, SOCK_FILE), { force: true });
}

/** Why the rehearsal dir cannot be used, or null (spec § a8). */
export async function checkRehearsalDir(dir: string, stacksDir = '', mountinfo?: string): Promise<string | null> {
  if (!dir) return 'rehearsals are off: no rehearsal folder is set (Settings, Rehearsed updates)';
  if (!path.isAbsolute(dir)) return `rehearsal dir ${dir} is not an absolute path`;
  if (!existsSync(dir)) return `rehearsal dir ${dir} is not mounted into Quietus at the same path`;
  try {
    await access(dir, constants.W_OK);
  } catch {
    return `rehearsal dir ${dir} is not writable`;
  }
  const real = realpathSync(dir);
  const info = mountinfo ?? readFileSync('/proc/self/mountinfo', 'utf8');
  // existsSync is not proof: a /tmp/reh made inside the container exists here and nowhere on the host (review 3 P2).
  const on = coveringMount(real, info);
  if (!on || CONTAINER_ONLY_FS.has(on.fstype)) {
    const where = on ? `the container's own ${on.fstype} at ${on.point}` : 'no mount';
    return `rehearsal dir ${dir} is not mounted into Quietus at the same path (it is on ${where}); bind-mount a host folder there`;
  }
  if (isFilesystemRoot(real, info)) return `rehearsal dir ${dir} is the root of a file system; use a folder on it`;
  if (stacksDir && existsSync(stacksDir) && !path.relative(real, realpathSync(stacksDir)).startsWith('..')) return `rehearsal dir ${dir} holds the stacks dir; use a folder of its own`;
  // No "same disk as /" check: inside the container / is its own overlay, so it never fired. What keeps a copy from
  // filling a disk is the plan's free-space check and the dump's free-space bound (helper.ts runSteps).
  return null;
}

interface Inspected {
  Name: string;
  Image: string;
  Config: { Image: string; Env?: string[] | null; Labels?: Record<string, string> | null };
  State: { Status: string; StartedAt: string; ExitCode: number; Health?: { Status: string } | null };
  HostConfig?: { RestartPolicy?: { Name?: string } | null } | null;
  RestartCount: number;
}

/**
 * p15: live, this service is started again when it exits (restart always, unless-stopped or on-failure). A copy runs
 * with restart "no", so the runner does the same for it: see `settle`.
 */
export function liveRestarts(c: Pick<Inspected, 'State' | 'HostConfig'>): boolean {
  const policy = c.HostConfig?.RestartPolicy?.Name ?? '';
  return policy !== '' && policy !== 'no';
}

/**
 * p15: how long a candidate that keeps exiting is started again (seconds): three times what the baseline needed to
 * settle, at least 60, never past the settle ceiling. A plainly failing swap then ends in about a minute instead of
 * at the ceiling; a candidate that loses the start race the baseline lost gets three times the baseline's time.
 */
export function restartWindowS(baseline: readonly { settleS: number | null }[], ceilingS: number): number {
  return Math.min(ceilingS, Math.max(60, 3 * Math.max(0, ...baseline.map((s) => s.settleS ?? 0))));
}

/**
 * p15 round 5: the restart rule lets a candidate settle after being started again. When it needed more starts than the
 * old image did on the same data, the verdict says so as a note ("passed with notes"); it is not a failure reason.
 */
export function restartNotes(baseline: readonly Pick<ServiceRun, 'service' | 'restarts'>[], candidate: readonly Pick<ServiceRun, 'service' | 'settled' | 'restarts'>[]): string[] {
  return candidate.flatMap((c) => {
    const old = baseline.find((b) => b.service === c.service)?.restarts ?? 0;
    return c.settled && c.restarts > old ? [`${c.service} settled after ${c.restarts} restart${c.restarts === 1 ? '' : 's'} on the new image; the old image needed ${old}`] : [];
  });
}

/**
 * A service may settle by exiting 0 only when its LIVE container is a one-shot: it has exited, with code 0 or with
 * no restart policy. A live service that keeps running under a restart policy must keep running in the copy too.
 */
export function liveOneShot(c: Pick<Inspected, 'State' | 'HostConfig'>): boolean {
  const policy = c.HostConfig?.RestartPolicy?.Name ?? '';
  // A running container is never a one-shot, whatever its policy: only one that has ended counts.
  return c.State.Status === 'exited' && (c.State.ExitCode === 0 || policy === '' || policy === 'no');
}

const inspectAll = async (run: DockerRun, names: string[]): Promise<Inspected[]> =>
  names.length ? (JSON.parse(await run(['inspect', '--type', 'container', ...names], 60_000)) as Inspected[]) : [];

/** The running image by digest: the RepoDigest of the container's image id, preferring its own repo. */
async function runningDigest(run: DockerRun, c: { Image: string; Config: { Image: string } }): Promise<string | null> {
  const digests = JSON.parse(await run(['image', 'inspect', '--format', '{{json .RepoDigests}}', c.Image], 60_000)) as string[] | null;
  const repo = c.Config.Image.replace(/@.*$/, '').replace(/:[^/:]+$/, '');
  return (digests ?? []).find((d) => d.startsWith(`${repo}@`)) ?? digests?.[0] ?? null;
}

/** The running image's digest when it has no RepoDigests: a pull moved its tag (repoDigestsOf), or a local build (null). */
async function untaggedDigest(run: DockerRun, c: { Image: string; Config: { Image: string } }): Promise<string | null> {
  const [img] = JSON.parse(await run(['image', 'inspect', c.Image], 60_000)) as ImageDigests[];
  return img ? (repoDigestsOf(img, c.Config.Image)[0] ?? null) : null;
}

/** A recipe's set-image: the service's repo at the new digest. A local build runs on its image ID and has no repo to name. */
export function recipeImage(svc: string, oldImage: string | undefined, composeImage: string, digest: string): string {
  if (oldImage?.startsWith('sha256:')) throw new Error(`${svc} runs a local build with no repo; a recipe cannot set its digest`);
  return `${(oldImage ?? composeImage).replace(/@.*$/, '').replace(/:[^/:]+$/, '')}@${digest}`;
}

/**
 * The running image pinned exactly: its registry digest, or for a local build that was never pushed (p13 t5:
 * an app's own mysql and redis) its image ID, which names the same bytes as strictly. Never a tag.
 */
export async function liveImageRef(run: DockerRun, c: { Image: string; Config: { Image: string } }): Promise<string | null> {
  return (await runningDigest(run, c)) ?? (/^sha256:[a-f0-9]{64}$/.test(c.Image) ? c.Image : null);
}

/** The stack's compose flags, as a rehearsal and liveProof both read them. */
export function stackComposeArgs(stacksDir: string, stack: StackRecord): string[] {
  const first = stack.containers[0];
  const composeFile = resolveStackComposePath(stacksDir, stack.name, first?.labels['com.docker.compose.project.config_files']?.split(',')[0] ?? null, stack.composeOverride);
  return composeArgs({ stackName: stack.name, stacksDir, labels: first?.labels, composeFile });
}

/**
 * What the updater checks a recipe's provenAgainst with: the live service's running digest and the hash of the
 * stack's `compose config --format json`, read exactly as a rehearsal reads them (same flags, same output).
 */
export async function liveProof(
  run: DockerRun,
  stacksDir: string,
  stack: StackRecord,
  service: string,
  words: string = DEFAULT_SECRET_NAMES,
  last: { imageId: string; ref: string } | null = null,
): Promise<{ oldDigest: string | null; composeHash: string; secrets: string[] }> {
  const raw = await run(['compose', ...stackComposeArgs(stacksDir, stack), 'config', '--format', 'json'], 120_000);
  // Weakest part 3 (2026-12-10): the updater decides the from-image once (StackUpdater.fromImage: live, else the image
  // the service last ran, else unknown and the update is refused) and passes it here; the runner never decides again.
  // Without it (a direct caller) the live container is inspected; no container = no live side.
  const c = last ? undefined : stack.containers.find((x) => x.serviceName === service);
  const [ins] = c ? await inspectAll(run, [c.name]) : [];
  const from = last ? { Image: last.imageId, Config: { Image: last.ref } } : ins;
  // Round 5 P1-1: no from-image is never "no live digest" (which recipePlan would read as retired); it is an error.
  if (!from) throw new Error(`Quietus does not know which image ${service} last ran`);
  return { oldDigest: (await runningDigest(run, from)) ?? (await untaggedDigest(run, from)), composeHash: composeHash(raw), secrets: stackSecrets(JSON.parse(raw) as ComposeConfig, words) };
}

/** The stack's credential-looking env values, masked in every line a rehearsal or a live recipe replay writes. */
export function stackSecrets(config: ComposeConfig, words: string = DEFAULT_SECRET_NAMES): string[] {
  return Object.values(config.services).flatMap((s) => envEntries(s.environment as never).filter(([k, v]) => looksSecret(k, v, words)).map(([, v]) => v));
}

export class RehearsalRunner {
  /** The id of the rehearsal in its lock (one at a time), and whether the owner asked to cancel it. */
  private running: string | null = null;
  private cancelled = false;
  /** Aborts the Docker call or dump in flight (a copy, a compose up) when the owner cancels. */
  private abort = new AbortController();

  constructor(private readonly deps: RunnerDeps) {}

  /**
   * Ends a running rehearsal now: the Docker client or dump in flight is killed, and every step and poll checks
   * the flag. Cleanup is the same `finally` as every other end. A `docker exec` dump's process inside the live
   * container ends at its own in-container timeout, not at the cancel.
   */
  cancel(id: string): boolean {
    if (this.running !== id) return false;
    this.cancelled = true;
    this.abort.abort();
    return true;
  }

  private checkCancel(): void {
    if (this.cancelled) throw new Error('cancelled by the owner');
  }

  /** Records the row and runs in the background; the promise is for tests and the caller's error log. */
  start(req: RehearseRequest): { id: string; done: Promise<RehearsalReport> } {
    const id = newRehearsalId();
    // Review P1-3: an agent's copy is always sealed, whatever was asked for or is the default (an agent on an open
    // copy could send what it read anywhere).
    const network = req.session ? 'sealed' : (req.network ?? this.deps.db.getSettings().rehearsalNetworkDefault ?? 'sealed');
    this.deps.store.start({ id, stack: req.stack, service: req.service, oldDigest: null, newDigest: req.newDigest ?? null, network });
    const done = this.run(id, { ...req, network });
    return { id, done };
  }

  /**
   * C05: a recipe replayed on a FRESH copy from the baseline while an agent session holds the rehearsal lock (its own
   * copy stays up). Its own row, copy and `finally`. Refused outside a running session.
   */
  replayFresh(req: RehearseRequest): Promise<RehearsalReport> {
    if (!this.running) return Promise.reject(new Error('no agent session holds the rehearsal lock'));
    const id = newRehearsalId();
    const network = req.network ?? 'sealed';
    this.deps.store.start({ id, stack: req.stack, service: req.service, oldDigest: null, newDigest: req.newDigest ?? null, network });
    return this.run(id, { ...req, network }, true);
  }

  private inLock<T>(locked: boolean, id: string, fn: () => Promise<T>): Promise<T> {
    return locked ? fn() : this.deps.locks.withGlobalLock(LOCK_KEY, `rehearsal ${id}`, fn);
  }

  /** `locked`: the caller already holds the rehearsal lock (replayFresh inside a session). */
  async run(id: string, req: RehearseRequest, locked = false): Promise<RehearsalReport> {
    const network: NetworkMode = req.network ?? 'sealed';
    const lines: string[] = [];
    let secrets: string[] = [];
    const say = (l: string): void => {
      lines.push(l);
      this.deps.log?.(id, redact(l, secrets));
    };
    const empty: RehearsalReport = {
      result: 'not rehearsed', reasons: [], summary: [], services: [], mounts: [], dropped: [], refusedHosts: [],
      data: 'not proven', recipeId: req.recipeId ?? null, provenAgainst: null, oldDigest: null, newDigest: req.newDigest ?? null, network, dryRun: !req.newDigest, sameImage: false, countsForAutoUpdate: false, log:lines,
    };
    // The row is written once, after cleanup: "finished" means the copy is gone, and the cleanup lines are in the log.
    const save = (r: RehearsalReport): RehearsalReport => {
      // The stack's own env values, then any NAME=value a log line printed (redactSecrets), then the NAME: value form
      // a log line prints ("admin password: X"), kept here so the shared pass does not rewrite compose YAML (p13 review P2-3).
      const red = (l: string): string => redactSecrets(redact(l, secrets)).replace(LOG_SECRET, '$1[redacted]');
      const out: RehearsalReport = {
        ...r,
        reasons: r.reasons.map(red),
        summary: r.summary.map(red),
        services: r.services.map((s) => ({ ...s, newErrors: s.newErrors.map(red) })),
        log: lines.map(red),
      };
      this.deps.store.finish(id, out.result, out.reasons, out, { oldDigest: out.oldDigest, newDigest: out.oldDigest ? out.newDigest : null });
      return out;
    };
    const finish = (r: RehearsalReport): RehearsalReport => r;
    const refuse = (reason: string): RehearsalReport => {
      say(`not rehearsed: ${reason}`);
      return { ...empty, reasons: [`not rehearsed: ${reason}`], summary: [`not rehearsed: ${reason}`] };
    };

    // The row's old = what the live service runs as the run starts (its registry digest, else its image id), so a
    // refused or unfinished run still says what it was rehearsed against. Best effort: a failed inspect leaves it empty,
    // and a hung daemon is waited on for liveOldMs (5 s) at most, so it cannot hold up a refusal.
    const old = await Promise.race([
      this.liveOld(req).catch(() => null),
      new Promise<null>((r) => setTimeout(r, this.deps.liveOldMs ?? 5_000, null).unref()),
    ]);
    if (old) this.deps.store.setOld(id, old);

    const settings = this.deps.db.getSettings();
    const dir = settings.rehearsalDir ?? '';
    const bad = await (this.deps.checkDir ?? ((d: string) => checkRehearsalDir(d, this.deps.stacksDir)))(dir);
    if (bad) return save(refuse(bad));
    try {
      return save(
        await this.inLock(locked, id, async () => {
          const image = await this.deps.selfImage();
          if (!locked) {
            this.running = id;
            this.cancelled = false;
            this.abort = new AbortController();
          }
          try {
            return await this.body(id, req, network, settings, dir, image, say, (s) => (secrets = s), finish, refuse, empty);
          } catch (e) {
            return refuse(this.cancelled ? 'cancelled by the owner' : (e as Error).message);
          } finally {
            if (!locked) this.running = null;
            say('cleanup: compose down -v, then sweep');
            // An explicit -f: without one, compose reads whatever compose file is in its working dir.
            const file = path.join(dir, ROOT_DIR, id, 'baseline.json');
            if (existsSync(file)) await this.deps.run(['compose', '-p', `${REHEARSAL_PREFIX}${id}`, '-f', file, 'down', '-v', '--remove-orphans'], 300_000).catch(() => '');
            const sw = await sweep({ run: this.deps.run, image, owner: this.deps.owner, rehearsalDir: dir, id }).catch((e: Error) => ({ errors: [e.message] }));
            for (const e of sw.errors) say(`cleanup: ${e}`);
          }
        }),
      );
    } catch (e) {
      return save(refuse((e as Error).message));
    }
  }

  private async liveOld(req: RehearseRequest): Promise<string | null> {
    const c = this.deps.db.getStack(req.stack)?.containers.find((x) => x.serviceName === req.service);
    if (!c) return null;
    const [ins] = await inspectAll(this.deps.run, [c.name]);
    return ins ? ((await runningDigest(this.deps.run, ins)) ?? ins.Image) : null;
  }

  private async body(
    id: string,
    req: RehearseRequest,
    network: NetworkMode,
    settings: QuietusSettings,
    dir: string,
    image: string,
    say: (l: string) => void,
    setSecrets: (s: string[]) => void,
    finish: (r: RehearsalReport) => RehearsalReport,
    refuse: (reason: string) => RehearsalReport,
    empty: RehearsalReport,
  ): Promise<RehearsalReport> {
    const signal = this.abort.signal;
    const run: DockerRun = (a, t) => this.deps.run(a, t, signal);
    const stack = this.deps.db.getStack(req.stack);
    if (!stack) return refuse(`stack ${req.stack} not found`);
    const scratch = await makeScratch(dir, this.deps.owner, id);

    // 1. The stack's resolved compose config.
    const args = stackComposeArgs(this.deps.stacksDir, stack);
    // The raw output is what provenAgainst.composeHash records (liveProof computes it the same way for the updater).
    const rawConfig = await run(['compose', ...args, 'config', '--format', 'json'], 120_000);
    const config = JSON.parse(rawConfig) as ComposeConfig;
    const project = args[args.indexOf('-p') + 1] ?? stack.name;
    if (!config.services[req.service]) return refuse(`service ${req.service} is not in the stack`);
    let recipe: Recipe | null = req.recipe ?? null;
    if (req.recipeId) recipe = this.deps.recipes?.get(req.recipeId) ?? null;
    if ((req.recipeId || req.recipe) && (!recipe || recipe.stack !== stack.name)) return refuse(`recipe ${req.recipeId ?? '(submitted)'} not found for ${stack.name}, or no longer valid`);
    const words = settings.rehearsalSecretNames ?? DEFAULT_SECRET_NAMES;
    // A recipe's set-env values are masked like the stack's own secrets: never in a log line or the report.
    const masked = [...stackSecrets(config, words), ...(recipe?.steps ?? []).flatMap((x) => (x.type === 'set-env' ? [x.value] : []))];
    const mask = (more: string[] = []): void => {
      masked.push(...more);
      setSecrets(masked);
    };
    mask();
    say(`config: ${Object.keys(config.services).length} services, project ${project}`);

    // 2. Live containers: digests, env names, StartedAt (the check scripts compare it after).
    const liveName: Record<string, string> = {};
    for (const svc of Object.keys(config.services)) {
      const c = stack.containers.find((x) => x.serviceName === svc);
      if (!c) return refuse(`${svc}: no live container`);
      liveName[svc] = c.name;
    }
    const live = await inspectAll(run, Object.values(liveName));
    const byName = new Map(live.map((c) => [c.Name.replace(/^\//, ''), c]));
    const liveOneShots = new Set(Object.entries(liveName).filter(([, n]) => { const c = byName.get(n); return c !== undefined && liveOneShot(c); }).map(([s]) => s));
    const restartable = new Set(Object.entries(liveName).filter(([, n]) => { const c = byName.get(n); return c !== undefined && liveRestarts(c); }).map(([s]) => s));
    const oldImages: Record<string, string> = {};
    const facts: Record<string, ServiceFacts> = {};
    for (const [svc, name] of Object.entries(liveName)) {
      const c = byName.get(name);
      if (!c) return refuse(`${svc}: live container ${name} not found`);
      const d = await liveImageRef(run, c);
      if (d) oldImages[svc] = d;
      // If that image ID is removed before the copy starts, compose cannot pull it and the run ends "not rehearsed" (accepted).
      if (d && !d.includes('@')) say(`${svc}: local image, no registry digest; the copy runs it by image ID ${d}`);
      facts[svc] = { image: c.Config.Image, envKeys: (c.Config.Env ?? []).map((e) => e.split('=')[0] ?? '') };
    }
    // The service being updated needs a registry digest: the candidate is named by one.
    const oldDigest = oldImages[req.service]?.includes('@') ? oldImages[req.service]! : null;
    if (!oldDigest) return refuse(`${req.service}: the old digest is unknown (image not pulled from a registry)`);
    const m = DIGEST.exec(req.newDigest ?? '');
    if (req.newDigest && !m) return refuse(`new digest ${req.newDigest} is not sha256:<hex> or repo@sha256:<hex>`);
    const newDigest = m ? `${m[1] ?? oldDigest.replace(/@.*$/, '')}@${m[2]}` : oldDigest;
    if (!m) say('no new digest given: the candidate runs the old digest');
    // C01-ui final: the same registry digest on both sides compares the image with itself; it proves nothing.
    const sameImage = !!m && bare(oldDigest) === bare(newDigest);
    if (sameImage) say('old and new are the same image: this run compares it with itself and does not count');
    const setOwn = recipe?.steps.find((x) => x.type === 'set-image' && x.service === req.service);
    if (setOwn?.type === 'set-image' && m && setOwn.digest !== m[2]) return refuse(`the recipe sets ${req.service} to ${setOwn.digest}; this rehearsal is for ${m[2]}`);
    // A local build runs on its image ID: there is no repo to set a digest on, so refuse before anything starts.
    const local = recipe?.steps.find((x) => x.type === 'set-image' && oldImages[x.service]?.startsWith('sha256:'));
    if (local?.type === 'set-image') return refuse(`${local.service} runs a local build with no repo; a recipe cannot set its digest`);
    // As the live update does: every service on this very image moves with it, a database never.
    const moves = (svc: string): boolean => {
      const c = stack.containers.find((x) => x.serviceName === svc);
      return svc === req.service || (oldImages[svc] === oldDigest && !!c && !containerDbKind(c));
    };
    const newImages = Object.fromEntries(Object.entries(oldImages).map(([s, d]) => [s, moves(s) ? newDigest : d]));
    empty.oldDigest = oldDigest;
    empty.newDigest = newDigest;

    // 3. Mounts: measure each, then plan (spec § a2).
    const topVolumes = (config.volumes ?? {}) as Record<string, { name?: string; external?: boolean } | null>;
    const mounts: LiveMount[] = [];
    const sockUsers: Record<string, string> = {};
    for (const [svc, def] of Object.entries(config.services)) {
      for (const v of def.volumes ?? []) {
        if (v.type === 'bind' && /^\/(var\/)?run\/docker\.sock$/.test(v.source ?? '')) sockUsers[svc] = v.target;
        if ((v.type !== 'bind' && v.type !== 'volume') || !v.source) continue;
        // copy-def drops (docker.sock, /dev, ...) or refuses (a bind of / or /var) these itself; never measured.
        if (v.type === 'bind' && forbiddenSource(v.source)) continue;
        const lm = await this.liveMount(svc, v, project, topVolumes, id, image);
        // The rehearsal dir and live data never nest either way: scratch and sweep live in one, the copy reads the other.
        if (lm.hostPath && !path.relative(dir, lm.hostPath).startsWith('..')) return refuse(`${svc}: live data ${lm.hostPath} is inside the rehearsal dir ${dir}; use a folder of its own`);
        if (lm.hostPath && !path.relative(lm.hostPath, dir).startsWith('..')) return refuse(`${svc}: the rehearsal dir ${dir} is inside live data ${lm.hostPath}; use a folder of its own`);
        mounts.push(lm);
      }
    }
    const free = await statfs(dir);
    const freeMb = (free.bavail * free.bsize) / 1024 / 1024;
    const redisPrimary = (settings.rehearsalRedisPrimaryStacks ?? []).includes(stack.name);
    const plan = planMounts({ id, scratchDir: scratch, mounts, services: facts, maxCopyMb: settings.rehearsalCopyMaxMb ?? 5000, freeMb, redisPrimary, redisCache: settings.rehearsalRedisCache ?? 'note' });
    say(`plan: ${plan.classes.map((c) => `${c.svc}:${c.target}=${c.cls}`).join(', ') || 'no mounts'}`);
    // C02 round 3: the guard decides (spec-phase-13: rehearse is allowed on a protected stack, dump included); the dump
    // reads the live database and writes only to scratch. Asked here, not through an optional dep nobody passed.
    // Tripwire (c02 review P3-2): today's guard always allows 'rehearse' for admin, so this never refuses; it is kept so
    // a guard change that does refuse the dump takes effect here.
    if (plan.steps.some((s) => s.kind === 'dump') && !guardStack(stack, 'rehearse', 'admin').ok) {
      plan.notRehearsed.push('not rehearsed: protected stack: the guard refused the database dump');
    }

    // 4. Copy definitions (baseline and candidate differ only in the image), network mode, sock proxy, subnets.
    const defOf = (images: Record<string, string>) =>
      buildCopyDefinition({ id, config, images, scratchDir: scratch, mounts: plan.mounts, extraMounts: plan.extraMounts });
    const base = defOf(oldImages);
    const cand = defOf(newImages);
    const notRehearsed = [...plan.notRehearsed, ...cand.notRehearsed.map((r) => `not rehearsed: ${r}`)];
    const report = (d: Decision, extra: Partial<RehearsalReport> = {}): RehearsalReport =>
      finish({
        ...empty,
        result: d.result,
        reasons: d.reasons,
        summary: summaryLines(d, { ...plan, notRehearsed }),
        services: d.services,
        mounts: plan.classes,
        dropped: cand.dropped,
        data: d.data,
        sameImage: d.sameImage,
        countsForAutoUpdate: d.countsForAutoUpdate,
        ...extra,
      });
    const early = (): RehearsalReport => report(decide({ baseline: null, candidate: null, notRehearsed, notes: plan.notes, advisory: plan.advisory, dryRun: !m, sameImage }));
    if (notRehearsed.length) return early();

    const hadDevices = cand.dropped.some((d) => d.endsWith('rehearsed without devices'));
    const sockDir = path.join(scratch, 'sock');
    // Review P1-1: the subnets of this copy's networks; the pass rule drops an address only when it is inside one.
    let copySubnets: string[] = [];
    const finalize = async (compose: ComposeConfig, name: string): Promise<string | ComposeConfig> => {
      // networks.ts types the compose shape structurally (branches stay independent): casts at the seam.
      const net = applyNetworkMode({ id, mode: network, compose: compose as never, proxyImage: image, allow: settings.rehearsalAllowHosts ?? DEFAULT_ALLOW_HOSTS, hadDevices, secretNames: words });
      if (!net.ok) return net.reason;
      let out = net.compose as unknown as ComposeConfig;
      if (Object.keys(sockUsers).length) out = addSockProxy(out as never, id, image, sockDir, sockUsers) as unknown as ComposeConfig;
      out = ownCompose(out as never, this.deps.owner) as unknown as ComposeConfig;
      const nets = Object.keys((out.networks ?? {}) as object);
      const inspect = JSON.parse(await run(['network', 'inspect', ...(await run(['network', 'ls', '-q'])).split('\n').filter(Boolean)], 60_000)) as never[];
      // Host routes too (a LAN or VPN Docker does not know about); a failed read only loses that extra check.
      const routes = await run(routeHelperArgs(id, this.deps.owner, image), 60_000).catch(() => '');
      copySubnets = allocateSubnets(settings.rehearsalSubnetPool ?? DEFAULT_SUBNET_POOL, [...subnetsInUse(inspect), ...parseProcRoute(routes)], nets.length);
      out = assignSubnets(out as never, copySubnets) as ComposeConfig;
      await writeFile(path.join(scratch, name), JSON.stringify(out, null, 2), { mode: 0o600 });
      return out;
    };
    let baseFile: string | ComposeConfig;
    try {
      baseFile = await finalize(base.compose, 'baseline.json');
    } catch (e) {
      notRehearsed.push(`not rehearsed: ${(e as Error).message}`);
      return early();
    }
    if (typeof baseFile === 'string') {
      notRehearsed.push(`not rehearsed: ${baseFile}`);
      return early();
    }
    // Same networks and subnets as the baseline: only the images differ.
    const candCompose = { ...baseFile, services: Object.fromEntries(Object.entries(baseFile.services).map(([s, d]) => [s, newImages[s] ? { ...d, image: newImages[s] } : d])) };
    for (const n of Object.keys(sockUsers)) plan.notes.push(`${n}: GET-only docker socket proxy in place of docker.sock`);
    say(`copy: ${Object.keys(config.services).length} services, network ${network}, dropped ${cand.dropped.length}`);

    // 5. Copies, dumps, overlay volumes.
    this.checkCancel();
    await runSteps(plan, { run, signal, id, image, owner: this.deps.owner, liveContainer: (svc) => liveName[svc] ?? '', sqliteHashCheck: settings.rehearsalSqliteHashCheck ?? true });
    say(`steps: ${plan.steps.length} done`);
    this.checkCancel();

    const compose = (file: string, ...a: string[]) => run(['compose', '-p', `${REHEARSAL_PREFIX}${id}`, '-f', path.join(scratch, file), ...a], 600_000);
    const services = Object.keys(config.services);
    const copyName = (svc: string) => `${REHEARSAL_PREFIX}${id}-${svc}`;
    const up = async (file: string): Promise<void> => {
      if (Object.keys(sockUsers).length) {
        await makeSockDir(sockDir);
        await compose(file, 'up', '-d', '--no-deps', SOCK_SERVICE);
        if (!(await this.waitFor(() => existsSync(path.join(sockDir, SOCK_FILE)), 30_000))) throw new Error('the docker socket proxy did not start');
      }
      await compose(file, 'up', '-d');
    };
    const settleMaxS = settings.rehearsalSettleMaxS ?? 300;

    // 6. Baseline.
    say('baseline: up');
    let baseline: ServiceRun[] | null;
    try {
      await up('baseline.json');
      baseline = await this.settle(services.map(copyName), services, settleMaxS, undefined, undefined, liveOneShots, restartable);
    } catch (e) {
      this.checkCancel();
      say(`baseline: ${(e as Error).message}`);
      baseline = null;
    }
    say(`baseline: ${baseline ? baseline.map((s) => `${s.service} ${s.settled ? `settled ${s.settleS}s${s.restarts ? ` after ${s.restarts} restarts` : ''}` : 'not settled'}`).join(', ') : 'did not start'}`);
    if (baseline?.every((s) => s.settled)) {
      for (const step of plan.steps) {
        if (step.kind !== 'dump') continue;
        // The image's healthcheck may pass while its init still loads the dump (postgres answers on the socket
        // during init): count again until the load check is good or the settle ceiling.
        const dump = await scanDumpFile(step.file, step.engine);
        const tables = async (container: string): Promise<number | null> => {
          // `timeout` inside the exec: killing the docker CLI alone would leave the count running in the container.
          const n = /^\s*(\d+)\s*$/.exec(await run(['exec', container, ...inContainerTimeout(110, tableCountCommand(step.engine))], 120_000).catch(() => ''))?.[1];
          return n === undefined ? null : Number(n);
        };
        // The live count (read-only) catches a dump that is "complete" but empty (mysqldump as a user it cannot list).
        const live = await tables(liveName[step.svc] ?? '');
        const end = this.now() + settleMaxS * 1000;
        let why: string | null;
        for (;;) {
          why = checkLoad(dump, await tables(copyName(step.svc)), live);
          // Only a copy that may still be loading is counted again; a fault of the dump itself never changes.
          if (!why || !/^(could not count|database load lost)/.test(why) || this.now() >= end) break;
          await this.pause(POLL_MS);
        }
        say(`load check ${step.svc}: ${why ?? 'ok'}`);
        // A load problem is a fault of the copy, not of the new image: not rehearsed, never failed.
        if (why) notRehearsed.push(`not rehearsed: ${step.svc}: dump did not load: ${why}`);
      }
    }
    if (notRehearsed.length || !baseline?.every((s) => s.settled)) {
      return report(decide({ baseline, candidate: null, notRehearsed, notes: plan.notes, advisory: plan.advisory, dryRun: !m, sameImage, copySubnets }));
    }

    // 7. Candidate, on the same data. Exit 0 settles only what exited 0 in the baseline too (itself a live one-shot).
    const oneShots = new Set((baseline ?? []).filter((s) => s.oneShot).map((s) => s.service));

    // 7a. Recipe steps on the copy (spec § a7 step 5): images, env and files now, exec and wait-healthy once it is up.
    // A failed step fails the rehearsal with its number; nothing is proven.
    let recipeFail: string | null = null;
    const stackDir = args.includes('--project-directory') ? (args[args.indexOf('--project-directory') + 1] as string) : path.join(this.deps.stacksDir, stack.name);
    // R32: .env and env_file targets are edited as copies under scratch; `moved` = the services an edit gave new values.
    const envFiles = envFileCopies({ run, args, stackDir, scratch, config: rawConfig, service: req.service, say });
    const moved = new Set<string>();
    const recipeDeps = (target: ComposeConfig = candCompose): ReplayDeps => {
      const svcDef = (svc: string): Record<string, unknown> => {
        const d = (target.services as Record<string, Record<string, unknown>>)[svc];
        if (!d) throw new Error(`service ${svc} is not in the stack`);
        return d;
      };
      const files = copyFiles({ run, id, image, owner: this.deps.owner, stackDir, steps: plan.steps, staging: path.join(scratch, 'recipe') });
      return {
        readFile: async (rel) => (envFiles.holds(rel) ? envFiles.read(rel) : files.readFile(rel)),
        writeFile: async (rel, content) => {
          if (!envFiles.holds(rel)) return files.writeFile(rel, content);
          const moves = await envFiles.write(rel, content);
          // A container may mount the same file: that copy gets the edit too (after Compose took it: a refused edit changes nothing).
          if (copyTargets(stackDir, rel, plan.steps).length) await files.writeFile(rel, content);
          for (const [svc, move] of Object.entries(moves)) {
            const d = svcDef(svc);
            const env = Object.fromEntries(envEntries(d.environment as never));
            for (const k of move.drop) delete env[k];
            for (const [k, v] of Object.entries(move.set)) env[k] = v ?? '';
            d.environment = env;
            mask(Object.entries(env).filter(([k, v]) => k in move.set && looksSecret(k, v, words)).map(([, v]) => v));
            moved.add(svc);
          }
        },
        setImage: async (svc, digest) => {
          svcDef(svc).image = recipeImage(svc, oldImages[svc], String(svcDef(svc).image), digest);
        },
        setEnv: async (svc, name, value) => {
          const d = svcDef(svc);
          // Review P0-1: compose substitutes ${VAR} and $VAR in the definition from Quietus's own environment; `$$` is
          // its literal `$`, so the copy gets the value as written (config --format json escapes the rest the same way).
          d.environment = { ...Object.fromEntries(envEntries(d.environment as never)), [name]: value.replaceAll('$', '$$$$') };
        },
        exec: async (svc, cmd) => {
          try {
            const out = await run(['exec', copyName(svc), ...cmd], 600_000);
            return { exitCode: 0, output: out };
          } catch (e) {
            const x = e as { code?: unknown; stdout?: string; stderr?: string; message: string };
            return { exitCode: typeof x.code === 'number' ? x.code : 1, output: `${x.stdout ?? ''}${x.stderr ?? x.message}` };
          }
        },
        waitHealthy: async (svc, maxS) => (await this.settle([copyName(svc)], [svc], maxS, undefined, undefined, oneShots))[0]?.settled === true,
      };
    };
    // Exec output goes to the log as the work log shows it: credential pairs and the stack's own secrets masked.
    const logOutput = (deps: ReplayDeps): ReplayDeps => ({
      ...deps,
      exec: async (svc, cmd) => {
        const r = await deps.exec(svc, cmd);
        for (const l of r.output.split('\n').filter(Boolean).slice(-50)) say(`  ${svc}: ${redactSecrets(l)}`);
        return r;
      },
    });
    // C05: an agent session works on this copy, up from the baseline, until the session ends; the run's `finally`
    // removes it like any copy. A step is a one-step recipe through the same replay (no second copy of step logic).
    if (req.session) {
      const baseDef: ComposeConfig = structuredClone(baseFile);
      const working = structuredClone(baseDef);
      const persist = () => writeFile(path.join(scratch, 'session.json'), JSON.stringify(working, null, 2), { mode: 0o600 });
      await persist();
      const step = async (s: RecipeStep): Promise<{ ok: true } | { ok: false; reason: string }> => {
        if (s.type === 'set-env') mask([s.value]);
        moved.clear();
        const r = await replay({ v: 1, stack: stack.name, steps: [s], costs: [], provenAgainst: null }, null, logOutput(recipeDeps(working)), (l) => say(`session ${l}`));
        if (!r.ok) return { ok: false, reason: redactSecrets(r.reason) };
        if (s.type === 'set-image' || s.type === 'set-env') moved.add(s.service);
        if (moved.size) {
          await persist();
          await compose('session.json', 'up', '-d', '--no-deps', ...moved);
        }
        return r;
      };
      const reset = async (): Promise<void> => {
        say('session: reset to the baseline');
        await compose('session.json', 'stop');
        // ponytail: puts back the definition (images, env) and the copied files; what the agent wrote into a database or
        // an overlay stays (the instructions say so). Ceiling: a full reset is a new session (a new copy from live).
        Object.assign(working, structuredClone(baseDef));
        envFiles.reset();
        const copies = { ...plan, steps: plan.steps.filter((x) => x.kind === 'copy'), notes: [], advisory: [...plan.advisory] };
        await runSteps(copies, { run, signal, id, image, owner: this.deps.owner, liveContainer: (svc) => liveName[svc] ?? '', sqliteHashCheck: false });
        await persist();
        await compose('session.json', 'up', '-d', '--force-recreate');
      };
      say('session: the copy stays up for the agent');
      await req.session({
        id,
        services,
        copyName,
        step,
        reset,
        signal,
        replayFresh: (r) => this.replayFresh({ stack: req.stack, service: req.service, network, recipe: r, ...(req.newDigest ? { newDigest: req.newDigest } : {}) }),
        update: { service: req.service, oldDigest, newDigest: m ? newDigest : null },
        layout: () => {
          const binds = bindLayout(stackDir, mounts, plan.steps);
          return services.map((svc) => ({ service: svc, image: oldImages[svc] ?? facts[svc]?.image ?? '', mounts: binds[svc] ?? [] }));
        },
        readFile: async (file) => {
          const text = await recipeDeps(working).readFile(file);
          if (!envFiles.holds(file)) return text;
          // R32, review P2-3: an env file holds values no container gets and secrets no name gives away. A value shows
          // only when the copy hands that name to a service (or a compose file interpolates it into a service's
          // environment: review round 2) and it does not look secret; every other value and every
          // line that is neither NAME=value, a comment nor blank (the rest of a quoted multi-line value) is masked.
          // ponytail: a quote closes at the next same quote, escaped or not; an early close still masks by the rule above.
          const handed = new Set([...Object.values(working.services).flatMap((s) => envEntries(s.environment as never).map(([k]) => k)), ...interpolatedEnvNames(args)]);
          let open = '';
          const maskLine = (l: string): string => {
            if (open) {
              if (l.includes(open)) open = '';
              return '***';
            }
            const m = /^(\s*(?:export\s+)?([\w.-]+)\s*=[ \t]*)(.*)$/.exec(l);
            if (!m) return /^\s*(#|$)/.test(l) ? l : '***';
            const [, head = '', name = '', v = ''] = m;
            const q = /^["']/.exec(v)?.[0];
            if (q && !v.slice(1).includes(q)) open = q;
            return !v || (!open && handed.has(name) && !looksSecret(name, v, words)) ? l : `${head}***`;
          };
          return text.split('\n').map(maskLine).join('\n');
        },
      });
      // Review P1-2: a cancelled session ends as cancelled (the sandbox was stopped through `signal`).
      this.checkCancel();
      say('session: ended');
      return finish({ ...empty, result: 'not rehearsed', reasons: ['agent session: the copy was kept for an agent and is now removed'], summary: ['agent session ended'], mounts: plan.classes });
    }

    this.checkCancel();
    await compose('baseline.json', 'stop');
    if (recipe) {
      const r = await replay(recipe, null, recipeDeps(), (l) => say(`recipe ${l}`), 'before-up');
      if (!r.ok) recipeFail = redactSecrets(r.reason);
    }
    await writeFile(path.join(scratch, 'candidate.json'), JSON.stringify(candCompose, null, 2), { mode: 0o600 });
    const since = new Date(this.now()).toISOString();
    let candidate: ServiceRun[] | null = null;
    if (!recipeFail) {
      // Compose itself checks the generated file before anything starts.
      await compose('candidate.json', 'config', '-q');
      say('candidate: compose config -q ok');
      say(`candidate: up ${newDigest}`);
      try {
        await up('candidate.json');
        candidate = await this.settle(services.map(copyName), services, settleMaxS, settings.rehearsalFastfailS ?? 30, since, oneShots, restartable, restartWindowS(baseline ?? [], settleMaxS));
      } catch (e) {
        this.checkCancel();
        say(`candidate: ${(e as Error).message}`);
        candidate = null;
      }
      if (recipe && candidate?.every((x) => x.settled)) {
        const r = await replay(recipe, null, logOutput(recipeDeps()), (l) => say(`recipe ${l}`), 'after-up');
        if (!r.ok) recipeFail = redactSecrets(r.reason);
      }
    }
    if (recipeFail) say(`recipe: ${recipeFail}`);
    let oldRunsAgain: boolean | undefined;
    if (candidate?.some((s) => s.exitedFast)) {
      say('candidate: exited fast; starting the old digest again on the same data');
      await compose('candidate.json', 'stop');
      const again = new Date(this.now()).toISOString();
      await up('baseline.json');
      oldRunsAgain = (await this.settle(services.map(copyName), services, settleMaxS, undefined, again, oneShots, restartable)).every((s) => s.settled);
    }
    const proxyLog = network === 'downloads' ? await this.logs(`${REHEARSAL_PREFIX}${id}-proxy`).catch(() => '') : '';
    const refusedHosts = proxyLog.split('\n').flatMap((l) => {
      try {
        const e = JSON.parse(l) as { allowed?: boolean; host?: string; port?: number; reason?: string };
        return e.allowed === false ? [`${e.host}:${e.port} (${e.reason})`] : [];
      } catch {
        return [];
      }
    });
    // p15: what the copy asked the Docker socket for and was refused (a start or stop call above all) is a note.
    const sockNote = Object.keys(sockUsers).length ? sockRefusalNote(await this.logs(`${REHEARSAL_PREFIX}${id}-sock`).catch(() => '')) : null;
    if (sockNote) plan.notes.push(sockNote);
    plan.notes.push(...restartNotes(baseline ?? [], candidate ?? []));
    const decided = decide({ baseline, candidate, oldRunsAgain, notRehearsed, notes: plan.notes, advisory: plan.advisory, dryRun: !m, sameImage, copySubnets });
    const d: Decision = recipeFail ? { ...decided, result: 'failed', reasons: [`recipe ${recipeFail}`, ...decided.reasons], countsForAutoUpdate: false } : decided;
    say(`result: ${d.result}`);
    // Proven only by a run that counts toward an auto-update (passed, not advisory, not a dry run) with every step done.
    // Proven before cleanup on purpose: cleanup only removes the copy and cannot change what the run showed; a cleanup
    // failure is its own log line and sweep's job. The proof names the service, so the recipe never replays on another.
    let provenAgainst: ProvenAgainst | null = null;
    if (recipe && d.countsForAutoUpdate) {
      provenAgainst = { service: req.service, oldDigest: bare(oldDigest), newDigest: bare(newDigest), composeHash: composeHash(rawConfig), provenAt: new Date(this.now()).toISOString() };
      if (req.recipeId) this.deps.recipes?.prove(req.recipeId, provenAgainst);
      say(`recipe: proven against ${provenAgainst.oldDigest} -> ${provenAgainst.newDigest}, compose ${provenAgainst.composeHash}`);
    }
    return report(d, { refusedHosts: [...new Set(refusedHosts)], provenAgainst });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async logs(container: string, since?: string): Promise<string> {
    return (this.deps.logs ?? defaultLogs)(container, since);
  }

  private pause(ms: number): Promise<void> {
    this.checkCancel();
    return (this.deps.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }

  private async waitFor(ok: () => boolean, ms: number): Promise<boolean> {
    const end = this.now() + ms;
    while (!ok()) {
      if (this.now() > end) return false;
      await this.pause(500);
    }
    return true;
  }

  /**
   * Polls until every service settled (healthy; or running 20 s without a healthcheck; or exited 0, a one-shot)
   * or the ceiling. With `fastfailS`: a service that exits non-zero within that many seconds is `exitedFast`.
   * With `oneShots` (the baseline: the live one-shots; the candidate: what exited 0 in the baseline): exit 0 settles
   * only those services; a long-lived service that exits 0 did not settle.
   * With `restartable` (the services live restarts, `liveRestarts`): one of them that exits non-zero is started again
   * at each poll until `restartMaxS` (the ceiling for a baseline, `restartWindowS` for a candidate), because live it
   * survives losing a start race (its database not answering yet) the same way. Still exiting after that, it did not
   * settle; on a candidate that is the fast-fail case, so the runner still starts the old image again on the same data.
   */
  async settle(names: string[], services: string[], maxS: number, fastfailS?: number, since?: string, oneShots?: ReadonlySet<string>, restartable?: ReadonlySet<string>, restartMaxS = maxS): Promise<ServiceRun[]> {
    const sleep = this.deps.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
    const start = this.now();
    const settledAt = new Map<string, number>();
    const fast = new Set<string>();
    const exited0 = new Set<string>();
    const restarts = new Map<string, number>();
    const noStart = new Set<string>();
    let last: Inspected[] = [];
    for (;;) {
      this.checkCancel();
      last = await inspectAll(this.deps.run, names);
      const t = this.now();
      let open = false;
      for (const [i, name] of names.entries()) {
        const c = last.find((x) => x.Name.replace(/^\//, '') === name);
        const svc = services[i] ?? name;
        if (!c || settledAt.has(svc) || fast.has(svc)) continue;
        const st = c.State;
        const upS = (t - Date.parse(st.StartedAt)) / 1000;
        const oneShot = st.Status === 'exited' && st.ExitCode === 0 && (!oneShots || oneShots.has(svc));
        if (oneShot || (st.Status !== 'exited' && (st.Health ? st.Health.Status === 'healthy' : st.Status === 'running' && upS >= RUNNING_SETTLE_S))) {
          settledAt.set(svc, t);
          if (oneShot) exited0.add(svc);
        } else if (st.Status === 'exited' && st.ExitCode !== 0 && restartable?.has(svc) && !noStart.has(svc) && (t - start) / 1000 < restartMaxS) {
          restarts.set(svc, (restarts.get(svc) ?? 0) + 1);
          // A copy Docker cannot start again is final at the next poll.
          await this.deps.run(['start', name], 60_000).catch(() => noStart.add(svc));
          open = true;
        } else if (st.Status === 'exited' || st.Status === 'dead') {
          // Exited non-zero: never settles. Inside the fast-fail window, or after restarts to the ceiling, it is the fast-fail case.
          if (fastfailS !== undefined && ((t - start) / 1000 <= fastfailS + POLL_MS / 1000 || restarts.has(svc))) fast.add(svc);
          else settledAt.set(svc, -1);
        } else open = true;
      }
      if (!open || (t - start) / 1000 >= maxS) break;
      await sleep(POLL_MS);
    }
    const out: ServiceRun[] = [];
    for (const [i, name] of names.entries()) {
      const svc = services[i] ?? name;
      const c = last.find((x) => x.Name.replace(/^\//, '') === name);
      const at = settledAt.get(svc);
      const text = await this.logs(name, since).catch(() => '');
      out.push({
        service: svc,
        settled: at !== undefined && at >= 0,
        settleS: at !== undefined && at >= 0 ? Math.round((at - start) / 1000) : null,
        restarts: (c?.RestartCount ?? 0) + (restarts.get(svc) ?? 0),
        logLines: text.split('\n').slice(-MAX_LOG_LINES),
        ...(fast.has(svc) ? { exitedFast: true } : {}),
        ...(exited0.has(svc) ? { oneShot: true } : {}),
        ...(at === -1 && c && c.State.ExitCode !== 0 ? { exitCode: c.State.ExitCode } : {}),
      });
    }
    return out;
  }

  /** One live mount, measured (helper.ts) with its volume facts filled in. */
  private async liveMount(svc: string, v: ComposeMount, project: string, topVolumes: Record<string, { name?: string; external?: boolean } | null>, id: string, image: string): Promise<LiveMount> {
    const { run } = this.deps;
    let hostPath = v.source ?? '';
    let device: string | undefined;
    let sharedWith: string[] = [];
    let source = hostPath;
    if (v.type === 'volume') {
      const top = topVolumes[hostPath];
      source = top?.name ?? `${project}_${hostPath}`;
      const vi = JSON.parse(await run(['volume', 'inspect', source], 60_000)) as { Mountpoint: string; Options?: Record<string, string> | null }[];
      hostPath = vi[0]?.Mountpoint ?? '';
      device = vi[0]?.Options?.device || undefined;
      const users = await run(['ps', '-a', '--filter', `volume=${source}`, '--format', '{{.Label "com.docker.compose.project"}}'], 60_000);
      sharedWith = [...new Set(users.split('\n').map((x) => x.trim()).filter((p) => p && p !== project))];
    }
    const measured = await measure(run, id, image, hostPath, this.deps.owner);
    return { svc, target: v.target, type: v.type as 'bind' | 'volume', source, hostPath, device, sharedWith, ...measured };
  }
}
