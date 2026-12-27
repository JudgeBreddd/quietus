import fs from 'node:fs';
import path from 'node:path';

/**
 * Which stack a compose command is for. `labels` are the compose labels of one of the stack's running
 * containers; `composeFile` is the file Quietus edits for this stack (resolveStackComposePath), when known.
 */
export interface ComposeTarget {
  stackName: string;
  stacksDir: string;
  labels?: Record<string, string>;
  composeFile?: string | null;
  /** Forces `-p`. Create sets it to the stack name, so neither a .env COMPOSE_PROJECT_NAME nor a YAML `name:` can pick another project. */
  project?: string;
  /** Volumes of another Compose project an operator confirmed for this stack (stored on the stack record); `up` treats them as its own. */
  confirmedVolumes?: string[];
  /**
   * The operator's answer to a foreign-volumes refusal, sent with this one request (create, or Up in the UI). `up`
   * goes ahead only when it names exactly the volumes it would refuse; the route stores them once it has.
   */
  confirmVolumes?: string[];
  /** Set by `up` when confirmVolumes matched a refusal: exactly the names it listed, which the route then stores. */
  acceptedVolumes?: string[];
  /**
   * Every other stack Quietus knows (C02 fix round, ROOT B). composePlan refuses a plan whose project name is one of
   * them, or whose project folder is one of their folders under stacksDir: a stack only acts on itself.
   */
  otherStacks?: readonly string[];
  /** Set only by StackUpdater (updaterUp): its own recreate and rollback, which replay the recipe themselves. */
  [UPDATER_UP]?: true;
}

/**
 * C01 round 3: marks the updater's own `up`, which the recipe choke point (StackUpdater.upGate) lets through. A symbol,
 * so no request body, header or JSON can set it; only updater.ts calls updaterUp (recipe-up-gate.test.ts checks).
 */
export const UPDATER_UP: unique symbol = Symbol('quietus.updater-up');

export function updaterUp<T extends ComposeTarget>(target: T): T {
  return { ...target, [UPDATER_UP]: true };
}

const BASE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
const OVERRIDE_FILES = ['docker-compose.override.yml', 'docker-compose.override.yaml', 'compose.override.yml', 'compose.override.yaml'];

/** True when p is below dir. Compares path segments, so `<dir>/..foo` is inside and `<dir>-evil` is not. */
export function isInsideDir(dir: string, p: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

/**
 * The real path of p, or of its nearest existing parent plus the rest (p need not exist yet). A symlink whose target
 * Quietus cannot see (a host path outside its mounts, such as a RAID folder) is still followed by its text, for every
 * component of the path, so the link's own path never stands in for where Docker would really mount (C05 P2-1).
 * ponytail: 40 links deep at most (the kernel's own limit); a longer chain or a loop gives the path as it stands.
 */
export function realish(p: string, depth = 0): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    const here = path.join(realish(parent, depth), path.basename(abs));
    let link: string | null = null;
    try {
      link = fs.lstatSync(here).isSymbolicLink() ? fs.readlinkSync(here) : null;
    } catch {
      // Nothing there: the rest of the path does not exist yet.
    }
    return link !== null && depth < 40 ? realish(path.resolve(path.dirname(here), link), depth + 1) : here;
  }
}

/** True when `p` is `dir` or inside it, compared with a trailing separator so /a/b never matches /a/bc (R05). */
export function pathWithin(p: string, dir: string): boolean {
  const a = path.posix.resolve('/', p);
  const b = path.posix.resolve('/', dir);
  return a === b || a.startsWith(b === '/' ? '/' : `${b}/`);
}

/** Quietus's own container as host paths need it: its bind mounts (null = Quietus runs on the host). */
export interface HostView {
  mounts: ReadonlyArray<{ source: string; destination: string }>;
}

/**
 * R05: does Quietus see the host folder `source` at the same path? Always on the host (self null). In a container only
 * when it sits under one of Quietus's own bind mounts whose host source and container destination are the same path
 * (the rule the stacks folder already follows); a folder with the same path inside Quietus's container may be another
 * folder entirely. Backups, restores and the protected guard all use this, so none reads the wrong folder.
 */
export function hostVisible(source: string, self: HostView | null): boolean {
  if (!self) return true;
  return self.mounts.some((m) => path.posix.resolve('/', m.source) === path.posix.resolve('/', m.destination) && pathWithin(source, m.source));
}

/**
 * Where a host path really is (C05 round 3 P2-2), the one resolver the protected guard and the folder restore share.
 * The path is made absolute and normalised, then walked component by component: a component Quietus sees at the same
 * host path (hostVisible) is lstat'ed, and a symlink restarts the walk on its target (resolved lexically against the
 * link's folder) plus the rest. A component that does not exist ends the walk with the rest appended as text (exact:
 * nothing further can be a link). A component Quietus does not see is never looked up inside its own image: the rest
 * is appended as text and `exact` is false. A folder above a same-path mount (/opt for /opt/stacks) is passed as text
 * so the walk can reach the mount, but it may be a host link (/opt -> /srv/opt) Quietus cannot see, so any answer that
 * passed one is inexact too (C05 round 6 P2) and goes to the host check. More than 40 links, EACCES or any other error
 * is `unresolvable`; `path` is then where the walk stopped plus the rest.
 *
 * C05 round 5 P2-2: with `root`, the host's `/` is mounted at `root` (the host check, resolve-host.ts): every component
 * is looked up under it, an absolute link target counts from it, and `..` stops at it, so the walk never leaves it.
 */
export type HostPath = { path: string; exact: boolean } | { unresolvable: string; path: string };

export function resolveHostPath(p: string, self: HostView | null, root?: string): HostPath {
  const on = (host: string) => (root ? path.posix.join(root, host) : host);
  if (root) self = null;
  const above = (dir: string) => (self?.mounts ?? []).some((m) => path.posix.resolve('/', m.source) === path.posix.resolve('/', m.destination) && pathWithin(m.source, dir));
  let rest = path.posix.resolve('/', p).split('/').filter(Boolean);
  let done = '/';
  let hops = 0;
  let textual = false;
  while (rest.length) {
    const next = path.posix.join(done, rest[0]!);
    const tail = path.posix.join(next, ...rest.slice(1));
    if (!hostVisible(next, self)) {
      if (!above(next)) return { path: tail, exact: false };
      textual = true;
      done = next;
      rest = rest.slice(1);
      continue;
    }
    let target: string | null = null;
    try {
      target = fs.lstatSync(on(next)).isSymbolicLink() ? fs.readlinkSync(on(next)) : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'error';
      return code === 'ENOENT' ? { path: tail, exact: !textual } : { unresolvable: code, path: tail };
    }
    if (target === null) {
      done = next;
      rest = rest.slice(1);
      continue;
    }
    if (++hops > 40) return { unresolvable: 'loop', path: tail };
    rest = [...path.posix.resolve(done, target).split('/').filter(Boolean), ...rest.slice(1)];
    done = '/';
  }
  return { path: done, exact: !textual };
}

/**
 * C05 round 5 P2-2: the resolver for one start. On the host (self null) or with no host check, resolveHostPath as is.
 * In a container, every path in `paths` Quietus cannot see (exact: false) goes to ONE host check (`onHost`), and its
 * answer is used for those paths; a host check that fails makes each of them unresolvable with the reason, so the
 * guard refuses a writable bind of it (fail closed). Built once per start: nothing is cached across calls.
 */
export async function hostResolver(
  self: HostView | null,
  paths: readonly string[],
  onHost?: (paths: string[]) => Promise<Record<string, HostPath>>,
): Promise<(p: string) => HostPath> {
  const local = (p: string) => resolveHostPath(p, self);
  const norm = (p: string) => path.posix.resolve('/', p);
  if (!self || !onHost) return local;
  const unseen = [...new Set(paths.map(norm))].filter((p) => {
    const r = local(p);
    return 'exact' in r && !r.exact;
  });
  if (!unseen.length) return local;
  let found: Record<string, HostPath>;
  try {
    found = await onHost(unseen);
  } catch (err) {
    const why = `the host check failed: ${err instanceof Error ? err.message : String(err)}`;
    found = Object.fromEntries(unseen.map((p) => [p, { unresolvable: why, path: p }]));
  }
  return (p) => (Object.hasOwn(found, norm(p)) ? found[norm(p)]! : local(p));
}

/**
 * True when a stored compose override (relative to stacksDir, or absolute) resolves, symlinks followed, inside
 * stacksDir/<stackName>/ (C02 fix round, ROOT B: an override must not name another stack's file).
 */
export function overrideInsideOwnFolder(stacksDir: string, stackName: string, override: string): boolean {
  const file = path.isAbsolute(override) ? override : path.join(stacksDir, override);
  return isInsideDir(realish(path.join(stacksDir, stackName)), realish(file));
}

/** A compose command refused before it ran anything: nothing was created or recreated. */
export class ComposeNotStartedError extends Error {
  override name = 'ComposeNotStartedError';
}

/**
 * C01-ui P2: an `up` refused because another operation holds the stack's lock (an update, its rollback and restore,
 * a backup); nothing ran. Every route answers it 409, like the update route answers a busy stack.
 */
export class StackBusyError extends ComposeNotStartedError {
  override name = 'StackBusyError';
  readonly code = 'stack-busy';
}

/**
 * r01b: `up` refused because the stack would use volumes of another Compose project that nobody confirmed. The UI
 * routes answer it with a 409 (code foreign-volumes, the volume names) so the operator can confirm once.
 */
export class ForeignVolumesRefusedError extends ComposeNotStartedError {
  override name = 'ForeignVolumesRefusedError';
  readonly code = 'foreign-volumes';
  constructor(
    message: string,
    readonly volumes: string[],
  ) {
    super(message);
  }
}

/**
 * C01 round 3: `up` refused because it would change the image of a service that has a rehearsal recipe; only the
 * updater (Update) may change it, so the recipe replays. Every route answers it with a 409.
 */
export class RecipeUpRefusedError extends ComposeNotStartedError {
  override name = 'RecipeUpRefusedError';
  readonly code = 'recipe-up-refused';
}

/** Compose's own default project name for a folder: lowercase, only [a-z0-9_-]. */
export function normalizeProject(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function topLevelName(composeFile: string): string | null {
  try {
    const m = /^name:\s*["']?([^"'\s#]+)/m.exec(fs.readFileSync(composeFile, 'utf8'));
    return m?.[1] && !m[1].includes('$') ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Where composeArgs took the project name from: forced by the caller, the containers' labels, the compose file's
 * top-level `name:`, or the folder name. Only `name` can point at a project this stack never ran as.
 */
export type ProjectSource = 'forced' | 'labels' | 'name' | 'folder';

/** composeArgs plus where its `-p` came from and the folder compose runs in. */
export interface ComposePlan {
  args: string[];
  project: string;
  projectFrom: ProjectSource;
  projectDir: string;
}

function pickProject(input: ComposeTarget, labelProject: string, file: string, dir: string): { project: string; projectFrom: ProjectSource } {
  if (input.project) return { project: input.project, projectFrom: 'forced' };
  if (labelProject) return { project: labelProject, projectFrom: 'labels' };
  const named = topLevelName(file);
  if (named) return { project: named, projectFrom: 'name' };
  return { project: normalizeProject(path.basename(dir)), projectFrom: 'folder' };
}

/** The global `docker compose` flags for a stack (see composePlan). */
export function composeArgs(input: ComposeTarget): string[] {
  return composePlan(input).args;
}

/**
 * The global `docker compose` flags for a stack: `-p <project> --project-directory <dir> -f <file>...`, so a
 * command Quietus runs gives what the operator gets running compose in that folder: same project name, same
 * override files, relative paths resolved against the stack folder.
 *
 * The container's own labels win (project, working_dir, config_files) when they all point inside stacksDir and
 * the files still exist. A label path outside stacksDir is not trusted (stacks deployed from an old mount, e.g.
 * working_dir=/stacks/x): each label file is mapped from <working_dir>/<rel> to <stack folder>/<rel>, so a second
 * file (docker-compose.gpu.yml) is kept. A label file that cannot be mapped or no longer exists is refused by name,
 * never dropped: `up --remove-orphans` without it would remove its services. With no labels (never deployed), the
 * stack folder's base file plus any override file beside it. Executes nothing; reads the stack folder only.
 */
export function composePlan(input: ComposeTarget): ComposePlan {
  return refuseOtherStack(input, planCompose(input));
}

/**
 * ROOT B: the plan must be this stack's. Refused when its project name is another known stack's, or its project
 * folder is (or is inside) another known stack's folder under stacksDir. A folder from the container's own labels
 * counts as this stack's: Compose already started this very project there.
 */
function refuseOtherStack(input: ComposeTarget, plan: ComposePlan): ComposePlan {
  const others = (input.otherStacks ?? []).filter((o) => o !== input.stackName);
  const fromLabels = path.resolve(plan.projectDir) === path.resolve(input.labels?.['com.docker.compose.project.working_dir']?.trim() || '/\0');
  const dir = realish(plan.projectDir);
  for (const o of others) {
    if (plan.project === o || plan.project === normalizeProject(o)) {
      throw new ComposeNotStartedError(
        `Refusing to run compose for ${input.stackName}: it would run as project ${plan.project}, which is the stack ${o}. A stack only acts on itself.`,
      );
    }
    const theirs = realish(path.join(input.stacksDir, o));
    if (!fromLabels && (dir === theirs || isInsideDir(theirs, dir))) {
      throw new ComposeNotStartedError(
        `Refusing to run compose for ${input.stackName}: its compose folder ${plan.projectDir} is the folder of the stack ${o}. A stack only acts on itself.`,
      );
    }
  }
  return plan;
}

function planCompose(input: ComposeTarget): ComposePlan {
  const labels = input.labels ?? {};
  const stacksDir = path.resolve(input.stacksDir);
  const labelProject = labels['com.docker.compose.project']?.trim() || '';
  const workingDir = labels['com.docker.compose.project.working_dir']?.trim() || '';
  const labelFiles = (labels['com.docker.compose.project.config_files'] ?? '')
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  const wanted = input.composeFile ? path.resolve(input.composeFile) : null;

  const labelsTrusted =
    labelProject !== '' &&
    workingDir !== '' &&
    labelFiles.length > 0 &&
    isInsideDir(stacksDir, workingDir) &&
    labelFiles.every((f) => isInsideDir(stacksDir, f) && fs.existsSync(f)) &&
    (!wanted || labelFiles.some((f) => path.resolve(f) === wanted));
  if (labelsTrusted) {
    const project = input.project || labelProject;
    return {
      args: ['-p', project, '--project-directory', workingDir, ...labelFiles.flatMap((f) => ['-f', f])],
      project,
      projectFrom: input.project ? 'forced' : 'labels',
      projectDir: workingDir,
    };
  }

  const stackDir = path.join(stacksDir, input.stackName);
  if (workingDir !== '' && labelFiles.length > 0) {
    const mapped = labelFiles.map((f) => {
      const rel = path.relative(path.resolve(workingDir), path.resolve(f));
      const to = path.join(stackDir, rel);
      if (rel === '' || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel) || !isInsideDir(stacksDir, to)) {
        throw new ComposeNotStartedError(
          `Refusing to run compose for ${input.stackName}: it was started with ${f}, which is outside its folder ${workingDir}, ` +
            `so Quietus cannot find that file in ${stackDir}. Redeploy it once by hand from ${stackDir}.`,
        );
      }
      if (!fs.existsSync(to)) {
        throw new ComposeNotStartedError(
          `Refusing to run compose for ${input.stackName}: it was started with ${f}, expected now at ${to}, which does not exist. ` +
            `Running without it would remove its services. Put the file back, or redeploy it once by hand from ${stackDir}.`,
        );
      }
      return to;
    });
    if (wanted && !mapped.includes(wanted)) {
      throw new ComposeNotStartedError(
        `Refusing to run compose for ${input.stackName}: the file Quietus edits (${wanted}) is not one the stack was started with ` +
          `(${mapped.join(', ')}). Redeploy it once by hand from ${stackDir}.`,
      );
    }
    const { project, projectFrom } = pickProject(input, labelProject, mapped[0]!, stackDir);
    return { args: ['-p', project, '--project-directory', stackDir, ...mapped.flatMap((f) => ['-f', f])], project, projectFrom, projectDir: stackDir };
  }
  const base =
    wanted && isInsideDir(stacksDir, wanted) && fs.existsSync(wanted)
      ? wanted
      : BASE_FILES.map((f) => path.join(stackDir, f)).find((f) => fs.existsSync(f));
  if (!base) throw new Error(`No compose file for stack "${input.stackName}" in ${stackDir}`);
  const dir = path.dirname(base);
  const overrides = OVERRIDE_FILES.map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
  const { project, projectFrom } = pickProject(input, labelProject, base, dir);
  return { args: ['-p', project, '--project-directory', dir, ...[base, ...overrides].flatMap((f) => ['-f', f])], project, projectFrom, projectDir: dir };
}

/** Stack fields composeArgs needs, taken from a stack record: labels from the first container compose made. */
export function stackComposeTarget(
  stacksDir: string,
  stack: { name: string; containers: Array<{ labels?: Record<string, string> }>; confirmedForeignVolumes?: string[] | undefined },
  composeFile?: string | null,
): ComposeTarget {
  const labels = stack.containers.find((c) => c.labels?.['com.docker.compose.project'])?.labels;
  const confirmed = stack.confirmedForeignVolumes ?? [];
  return {
    stackName: stack.name,
    stacksDir,
    ...(labels ? { labels } : {}),
    composeFile: composeFile ?? null,
    ...(confirmed.length ? { confirmedVolumes: confirmed } : {}),
  };
}

export class StacksMountMismatchError extends ComposeNotStartedError {
  override name = 'StacksMountMismatchError';
}

/**
 * D1 (a): compose resolves relative paths on the host, so the stacks folder must be mounted into Quietus at the
 * same path it has on the host. `selfInspect` is Quietus's own container inspect, or null when not in a container.
 */
export function checkStacksMount(
  selfInspect: { Mounts?: Array<{ Source?: string; Destination?: string }> } | null,
  stacksDir: string,
): { ok: true } | { ok: false; message: string } {
  if (!selfInspect) return { ok: true };
  const want = path.resolve(stacksDir);
  const mount = (selfInspect.Mounts ?? [])
    .filter((m) => m.Destination && m.Source && (path.resolve(m.Destination) === want || isInsideDir(m.Destination, want)))
    .sort((a, b) => (b.Destination ?? '').length - (a.Destination ?? '').length)[0];
  if (!mount?.Source || !mount.Destination) {
    return {
      ok: false,
      message:
        `The stacks folder ${want} is not mounted into the Quietus container. Mount it at the same path it has on ` +
        `the host, e.g. \`- /opt/stacks:/opt/stacks\` with QUIETUS_STACKS_DIR=/opt/stacks. Compose commands are refused until then.`,
    };
  }
  const hostPath = path.join(mount.Source, path.relative(mount.Destination, want));
  if (path.resolve(hostPath) === want) return { ok: true };
  return {
    ok: false,
    message:
      `The stacks folder is ${hostPath} on the host but ${want} inside Quietus. Compose resolves relative paths ` +
      `(./data, ./config.ini) on the host, so they would point at the wrong folder. Mount it at the same path: ` +
      `\`- ${hostPath}:${hostPath}\` and set QUIETUS_STACKS_DIR=${hostPath}. Compose commands are refused until then.`,
  };
}

/** Quietus's own container id, from the /containers/<64 hex>/ paths Docker mounts (hostname, hosts, resolv.conf). */
export function containerIdFromMountinfo(mountinfo: string): string | null {
  return /\/containers\/([0-9a-f]{64})\//.exec(mountinfo)?.[1] ?? null;
}
