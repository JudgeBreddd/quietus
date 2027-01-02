import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import {
  checkStacksMount,
  ComposeNotStartedError,
  composePlan,
  containerIdFromMountinfo,
  ForeignVolumesRefusedError,
  hostResolver,
  isInsideDir,
  normalizeProject,
  resolveHostPath,
  StackBusyError,
  StacksMountMismatchError,
  type ComposePlan,
  type ComposeTarget,
  type HostPath,
} from './compose-args.js';
import { containerShape, MissingBindSourceError, missingBindSources, replicaKeys, type InspectForShape, type ServiceShapes } from './redeploy-guard.js';
import type { ContainerRecord, ContainerResourceStats, FleetStatsSnapshot, OrphanVolumeInfo, StackRecord, TrustedWriter, StackResourceStats } from '../shared/types.js';
import { type DeclaredStore, type ImageDigests, memoryDeclaredStore, protectedDeclared, repoDigestsOf } from './compose.js';
import type { OperationLockManager } from './locks.js';
import type { HelperPlace } from '../shared/machine-levels.js';
import { dockerSaid } from './docker-said.js';
import { HELPER_OWNER_LABEL, helperOwnerLabel, sandboxDataDir } from './sandbox.js';
import { type GuardNote, isProtected, protectedComparePaths, protectedResourceRefusal } from './guard.js';
import { isConfigLabel } from './label-config.js';
import { type NetworkView, noNetworkDiagnosis } from './why.js';

const execFileAsync = promisify(execFile);

/** A .catch handler naming which pre-start lookup failed; preflight turns it into a refusal. */
const failed =
  (what: string) =>
  (err: unknown): never => {
    throw new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  };

export interface DockerEvent {
  type: string;
  action: string;
  containerId: string;
  containerName: string;
  stackName: string;
  time: number;
  /** R11: a `kill` event's signal as Docker reports it (`15`, or a name such as `SIGHUP`). */
  signal?: string;
  /** The container is one Sablier starts and stops (`sablier.enable=true`). */
  sablier?: boolean;
}

/** Is this process in a container, and which one (R03 fix 3/7). `selfId` from /proc/self/mountinfo, else null. */
export interface SelfProbe {
  inContainer: boolean;
  selfId: string | null;
  hostname: string;
}

export function selfProbe(): SelfProbe {
  let mountinfo = '';
  try {
    mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    // not Linux, or no /proc: hostname only
  }
  const selfId = containerIdFromMountinfo(mountinfo);
  return { inContainer: selfId !== null || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv'), selfId, hostname: os.hostname() };
}

type MountCheckResult = { ok: true; warning?: string } | { ok: false; message: string };

/** What a helper knows of its own container. */
export interface OwnHelper extends HelperPlace {
  id: string;
  image: string;
  /** The mounted Docker socket, as the machine names it; null: it reaches Docker another way. */
  socket: string | null;
  /** Its data and backups are outside the container. */
  outside: boolean;
  volumesGo: boolean;
  /** What to mount to get exactly its data folder; missing when that cannot be said. */
  data?: { type: 'bind' | 'volume'; source: string } | undefined;
}

/** `--mount` is a list with commas: such a path would be read as more than a path. */
export function mountable(at: string): string {
  if (/[,"\r\n]/.test(at)) throw new Error(`Docker cannot mount a path with a comma, a quote or a line break: ${JSON.stringify(at)}`);
  return at;
}

/** The mount that holds the data folder, cut down to that folder. A folder inside a volume cannot be mounted alone. */
function ownData(m: { Type?: string; Name?: string; Source?: string; Destination?: string }): OwnHelper['data'] {
  const inside = path.posix.relative(m.Destination ?? '', sandboxDataDir());
  if (m.Type === 'volume') return inside || !m.Name ? undefined : { type: 'volume', source: m.Name };
  return m.Source ? { type: 'bind', source: path.posix.join(m.Source, inside) } : undefined;
}

/** Ephemeral containers (dev space, sandboxes, rehearsal copies) never show in the stack list or events. */
export function isHiddenContainer(name: string, labels: Record<string, string>): boolean {
  return /^(dev-space-|quietus-sandbox-|quietus-shadow-|quietus-restore-|quietus-resolve-|quietus-next-|quietus-before-|qreh-)/.test(name) || 'quietus.rehearsal' in labels || 'quietus.helper' in labels;
}

/** Compose global flags that take a value, so the verb is found after them (`--profile x up`). */
const COMPOSE_VALUE_FLAGS = new Set(['--profile', '-f', '--file', '-p', '--project-name', '--env-file', '--project-directory', '--ansi', '--progress', '--parallel']);

/** R05 P3: the compose verbs a held stack may still run: none of them starts a container. */
const HELD_COMPOSE_VERBS = new Set(['config', 'down', 'stop', 'pull', 'ps', 'logs']);

/** The compose subcommand of an argument list: the first word that is neither a flag nor a flag's value. */
export function composeVerb(command: string[]): string {
  for (let i = 0; i < command.length; i++) {
    const a = command[i]!;
    if (COMPOSE_VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith('-')) return a;
  }
  return '';
}

/**
 * Quietus's own container as backups and restores need it (R05): its id (null when it cannot tell) and its bind mounts.
 * `null` from selfView() means Quietus runs directly on the host, so every path it sees is the host's path.
 */
/** R07: what a measure of one mount found (see DockerClient.measureMount). */
export interface MountMeasure {
  kind: 'dir' | 'file' | 'other';
  bytes: number;
  empty: boolean;
  /** R07 round 3 P1-1: the first mount point below the folder, relative (`/inner`); then nothing was measured. */
  nested?: string;
}

/**
 * R07 round 3 P1-1: sets $n to the first mount point below "$1" (relative, `/inner`), from /proc/self/mountinfo of the
 * process that reads the folder (the reader helper, the host, the restore helper), else empty. Any mount counts, another
 * file system or a bind of the same one: a restore cannot empty a mount point either way.
 * Every `\ooo` escape the kernel writes (space, tab, newline, backslash) is decoded; the folder reaches awk through
 * ENVIRON (`awk -v` would eat its backslashes). Fails closed: a line it cannot parse or decode, or a mountinfo it cannot
 * read, sets $n to a placeholder path, so the caller refuses. Round 4 P3-2: the mountinfo file is positional parameter
 * `arg` of the script, unset in production (then /proc/self/mountinfo); only tests pass one. No environment switch.
 */
const NESTED_MOUNT_AWK = String.raw`BEGIN { p = ENVIRON["QP"]; bad = "/(a mount point Quietus could not read)" }
function dec(s,   o, i, d) {
  o = ""
  while ((i = index(s, "\\")) > 0) {
    d = substr(s, i + 1, 3)
    if (d !~ /^[0-3][0-7][0-7]$/) return ""
    o = o substr(s, 1, i - 1) sprintf("%c", substr(d, 1, 1) * 64 + substr(d, 2, 1) * 8 + substr(d, 3, 1))
    s = substr(s, i + 4)
  }
  return o s
}
{
  if (NF < 5) { print bad; exit }
  t = dec($5)
  if (t == "") { print bad; exit }
  if (length(t) > length(p) && index(t, p) == 1) { print substr(t, length(p)); exit }
}`;
export function nestedMountSh(arg: 2 | 3): string {
  return (
    'r=$(cd "$1" 2>/dev/null && pwd -P || printf %s "$1"); ' +
    `n=$(QP="\${r%/}/" awk '${NESTED_MOUNT_AWK}' "\${${arg}:-/proc/self/mountinfo}") || n="/(mountinfo could not be read)"`
  );
}

/** R07: the measure script, `sh -c SCRIPT sh <folder> [mountinfo]` (see DockerClient.measureMount, parseMountMeasure). */
export function measureMountSh(nestedOnly: boolean): string {
  // Round 3: P2-1 a missing or unreadable source is an error, never "not a folder"; P1-1 a mount below the folder is
  // reported before anything is measured (du -x and tar --one-file-system would silently leave it out).
  return (
    '[ -e "$1" ] && [ -r "$1" ] || { echo "missing or unreadable" >&2; exit 2; }; ' +
    `${nestedMountSh(2)}; if [ -n "$n" ]; then echo "n $n"; exit 0; fi; ` +
    (nestedOnly
      ? 'echo "d 0 x"'
      : 'if [ -d "$1" ]; then k=d; elif [ -f "$1" ]; then k=f; else k=o; fi; s=$(du -sxk "$1" 2>/dev/null | cut -f1); e=$(find "$1" -xdev -mindepth 1 2>/dev/null | head -n 1); echo "$k ${s:-0} ${e:+x}"')
  );
}

/** What the measure script printed, as a MountMeasure; `what` names the mount in an error. */
export function parseMountMeasure(stdout: string, what: string): MountMeasure {
  if (stdout.startsWith('n /')) return { kind: 'dir', bytes: 0, empty: false, nested: stdout.slice(2).replace(/\n$/, '') };
  const [k = '', kb = '', any = ''] = stdout.trim().split(/\s+/);
  if (!/^\d+$/.test(kb)) throw new Error(`measuring ${what} returned "${stdout.trim().slice(0, 80)}"`);
  return { kind: k === 'd' ? 'dir' : k === 'f' ? 'file' : 'other', bytes: Number(kb) * 1024, empty: any !== 'x' };
}

/**
 * R07: the archive script, `sh -c SCRIPT sh <folder> [mountinfo]`: `tar --one-file-system` of the folder's content to
 * stdout. Round 4 P2: the nested check runs again here, in the same process tree that reads, so a mount that appeared
 * after the measure stops it with exit 3 before tar writes a byte (tar would silently leave it out).
 * ponytail: GNU tar's exit 1 in create mode is only "a file changed as we read it", taken as success (a running app
 * writes while it is copied, as `docker cp` allowed); a consistent copy of a busy folder needs the app stopped.
 *
 * R12: a SQLite database is the exception, copied right while its app writes. Each one (by name or by a `-wal` beside
 * it, confirmed by its header) goes in as a `sqlite3 .backup` snapshot in place of the live file and its -wal, -shm and
 * -journal. The open read transaction keeps writers from restarting the copy. A WAL database without a -wal has no
 * writer (and cannot be opened on a read-only mount), so the plain file is right. One that cannot be snapshotted (15 s
 * locked, less free space than twice its size where the snapshot goes, no sqlite3) is copied as its files and named on
 * stderr (archiveMount returns the names).
 */
export const ARCHIVE_MOUNT_SH =
  `${nestedMountSh(2)}; if [ -n "$n" ]; then echo "another filesystem is mounted at .$n; nothing was archived" >&2; exit 3; fi
cd "$1" || exit 2
if t=$(mktemp -d); then
  trap 'rm -r "$t"' EXIT
  find . -xdev -type f \\( -name '*.db' -o -name '*.db3' -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '*-wal' \\) -exec sh -c '
t=$1; shift
nl="
"
for f do
  case "$f" in *-wal) f=\${f%-wal}; case "$f" in *.db|*.db3|*.sqlite|*.sqlite3) continue ;; esac ;; esac
  case "$f" in *"$nl"*) continue ;; esac
  [ -f "$f" ] && [ "$(head -c 15 "$f" 2>/dev/null | tr -d "\\000")" = "SQLite format 3" ] || continue
  if [ "$(od -An -tu1 -j18 -N1 "$f" | tr -d " ")" = 2 ] && [ ! -e "$f-wal" ] && [ ! -e "$f-shm" ]; then continue; fi
  o="$t/.quietus-snap/$f"
  [ ! -e "$t/one" ] || rm "$t/one"
  room=$(df -Pk "$t" | tail -n 1 | tr -s " " | cut -d " " -f 4)
  if [ "\${room:-0}" -gt $(( $(stat -c %s "$f") / 512 + 65536 )) ] &&
    printf "%s\\n" ".bail on" ".timeout 15000" "BEGIN;" "SELECT count(*) FROM sqlite_master;" ".backup $t/one" | sqlite3 -readonly "$f" >/dev/null 2>&1 &&
    [ -s "$t/one" ] && mkdir -p "\${o%/*}" && mv "$t/one" "$o"; then
    chown --reference="$f" "$o" 2>/dev/null
    chmod --reference="$f" "$o"
    touch -r "$f" "$o"
    printf "%s\\n" "$f" "$f-wal" "$f-shm" "$f-journal" >> "$t/skip"
    printf "%s\\n" "./.quietus-snap/\${f#./}" >> "$t/add"
  else echo "sqlite copied live: $f" >&2; fi
done' sh "$t" {} +
fi
if [ -n "$t" ] && [ -s "$t/add" ]; then
  tar --one-file-system --warning=no-file-changed --anchored --no-wildcards --exclude-from="$t/skip" --transform='s,^\\./\\.quietus-snap/,./,rSH' -cf - . -C "$t" --verbatim-files-from -T "$t/add"
else tar --one-file-system --warning=no-file-changed -cf - .; fi
c=$?; [ $c -eq 1 ] && c=0; exit $c`;

/**
 * Runs a command with its stdout piped through zstd into `outPath`. `code` is null when it was killed at `timeoutMs`.
 * --single-thread: zstd's default worker mode holds about 45 MiB whatever the input size, this mode about 6 (R17).
 *
 * Review P2-1: when zstd stops first with an error (a full disk), the command is killed instead of left writing into a
 * closed pipe, and `zstdFirst` says so with `zstdErr` (zstd's own words). Whatever failed, the partial file is removed.
 */
function pipeToZstd(
  cmd: string,
  args: string[],
  outPath: string,
  timeoutMs?: number,
): Promise<{ code: number | null; zstdCode: number; errText: string; zstdErr: string; zstdFirst: boolean }> {
  return new Promise((resolve, reject) => {
    const cp = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const zstd = spawn('zstd', ['--single-thread', '-q', '-f', '-o', outPath], { stdio: ['pipe', 'ignore', 'pipe'] });
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => ((timedOut = true), cp.kill('SIGKILL')), timeoutMs) : null;
    timer?.unref();
    let errText = '';
    let zstdErr = '';
    let zstdFirst = false;
    cp.stderr.on('data', (d: Buffer) => (errText = (errText + d.toString('utf8')).slice(-4000)));
    zstd.stderr.on('data', (d: Buffer) => {
      errText = (errText + d.toString('utf8')).slice(-4000);
      zstdErr = (zstdErr + d.toString('utf8')).slice(-4000);
    });
    // A write into a zstd that has gone (EPIPE) is an 'error' event on its stdin; unheard, it would take the process
    // down. zstd's exit code, read below, is what says it failed.
    zstd.stdin.on('error', () => undefined);
    cp.stdout.pipe(zstd.stdin);
    const fail = (err: Error) => {
      if (timer) clearTimeout(timer);
      cp.kill('SIGKILL');
      zstd.kill('SIGKILL');
      fs.rmSync(outPath, { force: true });
      reject(err);
    };
    cp.on('error', fail);
    zstd.on('error', fail);
    let cpCode: number | null | undefined;
    let zstdCode: number | undefined;
    const done = () => {
      if (cpCode === undefined || zstdCode === undefined) return;
      if (timer) clearTimeout(timer);
      if (cpCode !== 0 || zstdCode !== 0) fs.rmSync(outPath, { force: true });
      resolve({ code: cpCode, zstdCode, errText, zstdErr, zstdFirst });
    };
    cp.on('close', (code) => {
      cpCode = timedOut ? null : (code ?? 1);
      done();
    });
    zstd.on('close', (code) => {
      zstdCode = code ?? 1;
      if (zstdCode !== 0 && cpCode === undefined) {
        zstdFirst = true;
        cp.kill('SIGKILL');
      }
      done();
    });
  });
}

/** What zstd said when it stopped before its input did (review P2-1). */
const zstdStopped = (zstdCode: number, zstdErr: string) => `zstd stopped (exit ${zstdCode})${zstdErr.trim() ? `: ${zstdErr.trim().split('\n').pop()}` : ''}`;

/** R07 round 4 P2: the archive found a mount below the folder (`nested`, relative: `/inner`) and copied nothing. */
export class NestedMountError extends Error {
  constructor(
    readonly nested: string,
    what: string,
  ) {
    super(`${what} holds another filesystem at .${nested}; nothing was archived`);
    this.name = 'NestedMountError';
  }
}

export interface SelfView {
  id: string | null;
  mounts: Array<{ source: string; destination: string }>;
  /** The image id Quietus runs (C05 round 5 P2-2: the host check runs it); null when it cannot tell. */
  image?: string | null;
}

/** R05: a start of a held stack was refused; a ComposeNotStartedError, so routes answer 409 and the updater reads "not recreated". */
export class StackHeldError extends ComposeNotStartedError {
  override name = 'StackHeldError';
}

/** The container that removes this helper may run, and it could not be taken back: the helper may still go. */
export class RemovalUnsureError extends Error {}

export class DockerClient {
  private static readonly noHold = (): string | null => null;
  private readonly tcpEndpoint: { hostname: string; port: number } | null;
  private readonly unixSocketPath: string;
  /**
   * The stacks mount check (R03, D1 a). 'ok' = verified same-path; 'refused' = a real mismatch, cached; 'retry' =
   * inspecting itself failed, checked again at the next compose call; 'unverified' = no check ran or Quietus could
   * not identify its own container: compose runs, but host paths outside a verified mount are not judged.
   */
  private mount: { state: 'ok' | 'unverified' | 'retry' | 'refused'; message?: string } = { state: 'unverified' };
  private mountCheck: { stacksDir: string; probe: SelfProbe; running: Promise<MountCheckResult> } | null = null;
  private inContainer = selfProbe().inContainer;
  /** R05: the reason a stack may not be started (it is on hold), or null; set once at startup (index.ts) from the database. */
  private holdCheck: (stackName: string) => string | null = DockerClient.noHold;
  /**
   * C01 round 3, the recipe choke point: asked before every `up` (composeUp, composeCleanOrphans), so no route,
   * the agent or the operator API can change the image of a service that has a rehearsal recipe. Installed by
   * StackUpdater.useRecipes; it lets the updater's own up (updaterUp) through and throws RecipeUpRefusedError.
   */
  upGate: ((target: ComposeTarget, service?: string) => Promise<void>) | null = null;
  private readonly declaredStore: DeclaredStore;

  /**
   * @param knownStacks every stack Quietus knows (C02 fix round, ROOT B): compose for one stack is refused when its plan
   * resolves to another stack's project or folder, and a start is refused when it would use a protected stack's
   * volumes or bind its data. Required, so a new caller cannot leave the check out.
   * @param guard where the protected check keeps each protected stack's last good config (the server passes its
   * database, so a restart keeps it) and where its work-log notes go (read-only readers, a broken protected config).
   * `trustedWriters` reads the owner's setting at each start (R34); left out, nobody is trusted.
   */
  constructor(
    socketOrHost: string,
    private readonly knownStacks: () => readonly StackRecord[],
    private readonly guard: { declared?: DeclaredStore; note?: (n: GuardNote) => void; trustedWriters?: () => readonly TrustedWriter[] } = {},
  ) {
    this.declaredStore = guard.declared ?? memoryDeclaredStore();
    const trimmed = socketOrHost.trim();
    if (/^(tcp|http):\/\//i.test(trimmed)) {
      const u = new URL(trimmed.replace(/^tcp:\/\//i, 'http://'));
      this.tcpEndpoint = { hostname: u.hostname, port: Number(u.port || 2375) };
      this.unixSocketPath = '';
    } else {
      this.tcpEndpoint = null;
      this.unixSocketPath = trimmed.replace(/^unix:\/\//i, '');
    }
  }

  private connectionOptions(): { socketPath: string } | { hostname: string; port: number } {
    return this.tcpEndpoint ? this.tcpEndpoint : { socketPath: this.unixSocketPath };
  }

  private request<T>(method: string, reqPath: string, body?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          ...this.connectionOptions(),
          path: reqPath,
          method,
          headers: payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (d: Buffer) => chunks.push(d));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(`Docker API ${method} ${reqPath} failed (${res.statusCode}): ${text.slice(0, 300)}`));
              return;
            }
            if (!text.trim()) {
              resolve(undefined as T);
              return;
            }
            try {
              resolve(JSON.parse(text) as T);
            } catch {
              resolve(text as unknown as T);
            }
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.request<string>('GET', '/_ping');
      return true;
    } catch {
      return false;
    }
  }

  /** Every Docker volume on the host, with the Compose project that made it (label), when one did. */
  async listVolumes(): Promise<DockerResourceOwner[]> {
    const res = await this.request<{ Volumes?: Array<{ Name: string; Driver?: string; Labels?: Record<string, string> | null; Options?: Record<string, string> | null }> | null }>(
      'GET',
      '/volumes',
    );
    return (res.Volumes ?? []).map((v) => ({ ...owner(v.Name, v.Labels), options: v.Options ?? null, driver: v.Driver ?? null }));
  }

  /**
   * Anonymous volumes no container uses, running or stopped: what `docker volume prune` without `-a` would remove.
   * Docker labels each volume it names itself; a named volume never has that label, so a downed stack's data is not here.
   */
  async listOrphanVolumes(): Promise<OrphanVolumeInfo[]> {
    interface RawVolume { Name: string; CreatedAt?: string; Labels?: Record<string, string> | null; UsageData?: { RefCount: number; Size: number } | null }
    const res = await this.request<{ Volumes?: RawVolume[] | null }>('GET', '/system/df?type=volume');
    return (res.Volumes ?? [])
      .filter((v) => v.Labels != null && 'com.docker.volume.anonymous' in v.Labels && v.UsageData?.RefCount === 0)
      .map((v) => ({ name: v.Name, sizeBytes: Math.max(0, v.UsageData?.Size ?? 0), createdAt: v.CreatedAt ?? '' }))
      .sort((a, b) => b.sizeBytes - a.sizeBytes);
  }

  /** Removes one volume, never forced: Docker itself refuses one a container uses. */
  async removeVolume(name: string): Promise<void> {
    await this.request<unknown>('DELETE', `/volumes/${encodeURIComponent(name)}`);
  }

  /** Every Docker network on the host, with the Compose project that made it (label), when one did. */
  async listNetworks(): Promise<DockerResourceOwner[]> {
    const res = await this.request<Array<{ Name: string; Labels?: Record<string, string> | null }>>('GET', '/networks');
    return res.map((n) => owner(n.Name, n.Labels));
  }

  /** `includeHidden` (R05 restore neighbour check): also the dev-space, sandbox, rehearsal and helper containers, marked `hidden`. */
  async listContainers(opts: { includeHidden?: boolean } = {}): Promise<ContainerRecord[]> {
    interface RawListItem {
      Id: string;
      Names?: string[];
      Image: string;
      ImageID?: string;
      State: string;
      Status?: string;
      Labels?: Record<string, string>;
      Ports?: Array<{ PublicPort?: number; PrivatePort?: number; Type?: string }>;
      Mounts?: Array<{ Source?: string; Destination?: string; Type?: string; Name?: string; RW?: boolean }>;
    }

    const raw = await this.request<RawListItem[]>('GET', '/containers/json?all=1');
    const results: ContainerRecord[] = [];
    const now = new Date().toISOString();
    const seenImages = new Map<string, Promise<Record<string, string> | null>>();
    const imageLabelsOf = (ref: string) => {
      const known = seenImages.get(ref);
      if (known) return known;
      const asked = this.request<{ Config?: { Labels?: Record<string, string> | null } }>('GET', `/images/${encodeURIComponent(ref)}/json`)
        .then((i) => i.Config?.Labels ?? {})
        .catch(() => null);
      seenImages.set(ref, asked);
      return asked;
    };

    for (const item of raw) {
      const name = (item.Names?.[0] ?? item.Id.slice(0, 12)).replace(/^\//, '');
      // Skip ephemeral dev-space / sandbox containers so they never pollute the user's stack list
      const labels = item.Labels ?? {};
      const hidden = isHiddenContainer(name, labels);
      if (hidden && !opts.includeHidden) continue;
      const stackName = labels['com.docker.compose.project'] || name;
      const serviceName = labels['com.docker.compose.service'] || name;
      const composeFile = labels['com.docker.compose.project.config_files']?.split(',')[0]?.trim() || null;

      let health = 'none';
      let exitCode: number | null = null;
      let diagnosis: string | null = null;
      let startedAt: string | null = null;
      let envHints: Record<string, string> = {};
      let configImage: string | undefined;

      try {
        const inspect = await this.inspectContainer(item.Id);
        configImage = inspect.Config?.Image;
        exitCode = typeof inspect.State?.ExitCode === 'number' ? inspect.State.ExitCode : null;
        const isSablierSleeping =
          labels['sablier.enable'] === 'true' &&
          ((item.State === 'exited' && (exitCode === 0 || exitCode === 143)) ||
            (item.State === 'created' && (exitCode === 0 || exitCode === null)));
        health = isSablierSleeping
          ? 'sleeping'
          : inspect.State?.Health?.Status ??
            (item.State === 'running' ? 'running' : item.State === 'exited' && exitCode === 0 ? 'completed' : 'none');
        startedAt = inspect.State?.StartedAt ?? null;

        const noNetwork = item.State === 'running' ? noNetworkDiagnosis(inspect) : null;
        if (noNetwork) health = 'unhealthy';

        // Build plain-English diagnosis for unhealthy, crashed, OOMKilled, or stuck containers
        const stateErr = inspect.State?.Error?.trim() || '';
        const oom = Boolean(inspect.State?.OOMKilled);
        const healthLogs = inspect.State?.Health?.Log ?? [];
        const lastHealth = healthLogs.length > 0 ? healthLogs[healthLogs.length - 1] : null;
        if (isSablierSleeping) {
          diagnosis = null;
        } else if (oom) {
          diagnosis = `Killed by Out-Of-Memory (OOMKilled, exit ${exitCode ?? '?'})`;
        } else if (stateErr) {
          diagnosis = `${item.State}${exitCode !== null ? ` (exit ${exitCode})` : ''}: ${stateErr}`;
        } else if (noNetwork) {
          diagnosis = noNetwork;
        } else if (health === 'unhealthy' && lastHealth?.Output?.trim()) {
          diagnosis = `Healthcheck failed (exit ${lastHealth.ExitCode ?? '?'}): ${lastHealth.Output.trim().slice(0, 300)}`;
        } else if (item.State === 'created') {
          diagnosis = `Container is in "created" state (never started${exitCode ? `, exit ${exitCode}` : ''}).`;
        } else if (item.State === 'exited' && exitCode !== null && exitCode !== 0) {
          diagnosis = `Exited with code ${exitCode}.`;
        } else if (item.State === 'restarting') {
          diagnosis = `Crash-looping (state: restarting${exitCode ? `, last exit ${exitCode}` : ''}).`;
        }
        const envList = inspect.Config?.Env ?? [];
        for (const entry of envList) {
          const eq = entry.indexOf('=');
          if (eq <= 0) continue;
          const k = entry.slice(0, eq);
          const v = entry.slice(eq + 1);
          // Store only non-secret DB/app hints for auto-detecting backup drivers
          if (
            ['POSTGRES_USER', 'POSTGRES_DB', 'MYSQL_DATABASE', 'MYSQL_USER', 'MARIADB_DATABASE', 'MARIADB_USER'].includes(k)
          ) {
            envHints[k] = v;
          }
        }
      } catch {
        health = item.Status?.includes('(unhealthy)')
          ? 'unhealthy'
          : item.Status?.includes('(healthy)')
            ? 'healthy'
            : 'none';
      }

      // C03: once the tag moved off the running image (a pull, a re-push), the list shows `sha256:<id>` instead of the
      // name; the name the container was started from is still in Config.Image. Without it a floating tag read as a
      // version (the id's hex) and its registry check went quiet.
      const image = /^sha256:[a-f0-9]{64}$/.test(item.Image) && configImage ? configImage : item.Image;
      const tagMatch = image.match(/:([^:@/]+)(?:@sha256:[a-f0-9]+)?$/);
      const currentTag = tagMatch?.[1] ?? 'latest';

      // U07: Docker lists an image's own labels as the container's. A quietus.* one from there is no wish of the operator
      // (any image could make itself auto-all), so it is dropped, as is one whose image cannot be read to tell.
      const configLabels = Object.keys(labels).filter(isConfigLabel);
      const fromImage = configLabels.length ? await imageLabelsOf(item.ImageID ?? item.Image) : {};
      const imageLabels = configLabels.filter((k) => !fromImage || fromImage[k] === labels[k]);

      const safeLabels: Record<string, string> = {};
      for (const [k, v] of Object.entries(labels)) {
        if (isConfigLabel(k)) {
          if (!imageLabels.includes(k)) safeLabels[k] = v;
          continue;
        }
        if (k.startsWith('org.opencontainers.') && k !== 'org.opencontainers.image.source') continue;
        if (v.length <= 256) safeLabels[k] = v;
      }

      results.push({
        id: item.Id,
        name,
        stackName,
        serviceName,
        image,
        ...(item.ImageID ? { imageId: item.ImageID } : {}),
        currentTag,
        state: item.State,
        health,
        exitCode,
        diagnosis,
        startedAt,
        composeFile,
        ports: (item.Ports ?? [])
          .filter((p) => p.PrivatePort)
          .map((p) => (p.PublicPort ? `${p.PublicPort}->${p.PrivatePort}/${p.Type ?? 'tcp'}` : `${p.PrivatePort}/${p.Type ?? 'tcp'}`)),
        mounts: (item.Mounts ?? []).map((m) => ({
          source: m.Source ?? '',
          destination: m.Destination ?? '',
          type: m.Type ?? 'bind',
          ...(m.Type === 'volume' && m.Name ? { name: m.Name } : {}),
          ...(m.RW === false ? { readOnly: true } : {}),
        })),
        envHints,
        labels: safeLabels,
        ...(imageLabels.length ? { imageLabels } : {}),
        lastSeenAt: now,
      });
    }

    return results;
  }

  async inspectContainer(idOrName: string): Promise<{
    Id: string;
    Name: string;
    /** The id of the image the container runs. */
    Image?: string;
    State?: {
      Status?: string;
      ExitCode?: number;
      Error?: string;
      OOMKilled?: boolean;
      StartedAt?: string;
      Health?: { Status?: string; Log?: Array<{ ExitCode?: number; Output?: string }> };
    };
    Config?: { Image?: string; Env?: string[]; Cmd?: string[] | null; Labels?: Record<string, string>; Hostname?: string };
    Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }>;
    HostConfig?: { AutoRemove?: boolean };
  } & NetworkView> {
    return this.request('GET', `/containers/${encodeURIComponent(idOrName)}/json`);
  }

  /**
   * R05: every start of a stack (compose up/restart, a container start/restart) asks this first and refuses a held stack.
   * The one deliberate exception is the operator's "clear hold and start", which clears the hold before it starts.
   */
  setHoldCheck(fn: (stackName: string) => string | null): void {
    this.holdCheck = fn;
  }

  /**
   * C01-ui P2: the stack locks every `up` of a stack runs under. index.ts wires them right after the client is built,
   * before anything can start a stack (createApp wires the same ones again for tests). Unwired = every up refuses.
   */
  private stackLocks: StackLocks = null;
  setStackLocks(locks: OperationLockManager | typeof UNLOCKED_FOR_TESTS): void {
    this.stackLocks = locks;
  }

  private refuseIfHeld(stackName: string): void {
    const why = this.holdCheck(stackName);
    if (why) throw new StackHeldError(`Refusing to start ${stackName}: ${why}`);
  }

  /** A container's stack (its Compose project label, as listContainers names it) for the hold check; no inspect when nothing is held. */
  private async refuseContainerIfHeld(idOrName: string): Promise<void> {
    if (this.holdCheck === DockerClient.noHold) return;
    const ct = await this.inspectContainer(idOrName);
    this.refuseIfHeld(ct.Config?.Labels?.['com.docker.compose.project'] || ct.Name.replace(/^\//, ''));
  }

  /**
   * R05/R07: removes the helpers a crash left behind, by the label quietus.helper (any value: restore, measure,
   * archive, resolve, proof); returns how many. Only this Quietus's own (owner label, sandbox.ts helperOwnerLabel) and the
   * ones without an owner label, which a version before the label made. A helper another Quietus on this host
   * started is never touched: it may be that one's running restore. Nor is one that swaps this helper for a newer version
   * (link/update.ts looks after those): the new version starts while it still runs.
   */
  async removeRestoreHelpers(owner: string): Promise<number> {
    const { stdout } = await this.runDocker(['ps', '-a', '--filter', 'label=quietus.helper', '--format', `{{.ID}} {{.Label "${HELPER_OWNER_LABEL}"}} {{.Label "quietus.helper"}}`], 30_000);
    const mine = stdout
      .split('\n')
      .map((l) => l.trimEnd().split(' '))
      .filter(([id, of, kind]) => id && (!of || of === owner) && kind !== 'swap');
    // Only a proof's database (backup-proof.ts) takes its volume with it: the image made that one, and it holds a copy.
    const proofs = mine.filter(([, , kind]) => kind === 'proof').map(([id]) => id!);
    const others = mine.filter(([, , kind]) => kind !== 'proof').map(([id]) => id!);
    if (others.length) await this.runDocker(['rm', '-f', ...others], 60_000);
    if (proofs.length) await this.runDocker(['rm', '-f', '-v', ...proofs], 60_000);
    return mine.length;
  }

  /** Quietus's own container id and bind mounts (R05: which host folders it sees at the same path); null on the host. */
  async selfView(): Promise<SelfView | null> {
    const { inContainer, selfId } = selfProbe();
    if (!inContainer) return null;
    if (!selfId) return { id: null, mounts: [] };
    const me = await this.inspectContainer(selfId).catch(() => null);
    if (!me) return { id: selfId, mounts: [] };
    return {
      id: me.Id,
      mounts: (me.Mounts ?? []).filter((m) => m.Type === 'bind' && m.Source && m.Destination).map((m) => ({ source: m.Source!, destination: m.Destination! })),
      image: me.Image ?? null,
    };
  }

  /**
   * 0.4.0: the container this helper runs in, for "Remove machine". Its id comes from this process's own mounts. Those can
   * name another container (a shared network, a mounted Docker folder), so it must also hold this helper's own key.
   */
  async ownHelper(key = process.env.QUIETUS_JOIN, { inContainer, selfId }: SelfProbe = selfProbe()): Promise<OwnHelper> {
    if (!inContainer || !selfId || !/^[0-9a-f]{64}$/.test(selfId)) throw new Error('it cannot tell which container it runs in');
    const me = await this.inspectContainer(selfId);
    if (me.Id !== selfId || !key || !me.Config?.Env?.includes(`QUIETUS_JOIN=${key}`)) throw new Error('the container it found does not hold its key, so it may be another one');
    // Only these keep what is on them when the container goes; one in memory (tmpfs) does not.
    const mounts = (me.Mounts ?? []).filter((m) => m.Type === 'bind' || m.Type === 'volume');
    /** The mount a folder of this process is on; none: it is in the container itself, and would go with it. */
    const mountOf = (dir: string) => mounts.find((m) => m.Destination && (dir === m.Destination || dir.startsWith(`${m.Destination}/`)));
    const data = mountOf(sandboxDataDir());
    const backups = mountOf(path.resolve(process.env.QUIETUS_BACKUPS_DIR || './backups'));
    const plain = (p: string) => path.posix.normalize(p).replace(/^\/var\/run\//, '/run/');
    const socket = this.unixSocketPath && mounts.find((m) => m.Type === 'bind' && m.Destination && plain(m.Destination) === plain(this.unixSocketPath));
    return {
      id: me.Id,
      image: me.Image ?? '',
      container: me.Name.replace(/^\//, ''),
      dataFolder: (data?.Type === 'volume' ? data.Name : data?.Source) ?? 'inside its container',
      outside: Boolean(data && backups),
      data: data && ownData(data),
      // Docker deletes such a container when it stops, and its unnamed volumes with it.
      volumesGo: me.HostConfig?.AutoRemove === true && (data?.Type === 'volume' || backups?.Type === 'volume'),
      socket: (socket && socket.Source) || null,
    };
  }

  /** All Docker says of one container, for a helper that makes its own next one. It holds the helper's key: never logged or sent. */
  async inspectWhole(id: string): Promise<unknown> {
    return this.request('GET', `/containers/${encodeURIComponent(id)}/json`);
  }

  async inspectImage(ref: string): Promise<unknown> {
    return this.request('GET', `/images/${encodeURIComponent(ref)}/json`);
  }

  /** Makes a container and does not start it. */
  async createContainer(name: string, body: unknown): Promise<string> {
    const { Id } = await this.request<{ Id?: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    if (!Id || !/^[0-9a-f]{64}$/.test(Id)) throw new Error('Docker did not say which container it made');
    return Id;
  }

  async ownPlace(key = process.env.QUIETUS_JOIN, probe = selfProbe()): Promise<HelperPlace> {
    const { container, dataFolder } = await this.ownHelper(key, probe);
    return { container, dataFolder };
  }

  /**
   * 0.4.0: starts the short-lived container that stops and removes this helper's own one (link/take-away.ts), and answers once
   * that runs. It is Quietus's own image by id, never pulled, with no network, no host folder and only the Docker socket.
   * Nothing here comes from a request. It does nothing before its go (a new name), which is given once Docker said that it
   * runs, and stops nothing after `until` (ms since 1970). A start that failed and a go that Docker refused are taken back.
   * RemovalUnsureError: that failed too, or the go got no clear answer. It may have been heard, so then nothing is taken back.
   */
  async startOwnRemoval(until: number, key = process.env.QUIETUS_JOIN, probe = selfProbe()): Promise<HelperPlace> {
    const { id, image, socket, outside, volumesGo, container, dataFolder } = await this.ownHelper(key, probe);
    if (!image) throw new Error('Docker does not say which image it runs');
    if (!outside) throw new Error('its data or its backups are inside its container, and would go with it');
    if (volumesGo) throw new Error('it was started with --rm, so Docker may delete the volumes of its data or backups with it');
    if (!socket) throw new Error('it reaches Docker by another way than a mounted socket');
    mountable(socket);
    const name = `quietus-leave-${crypto.randomUUID().slice(0, 8)}`;
    let [taker, asked] = [name, false];
    try {
      const { stdout } = await this.runDocker([
        'run', '-d', '--rm', '--pull', 'never', '--label', 'quietus.helper=leave', '--label', 'quietus-helper=1', '--label', helperOwnerLabel(), '--network', 'none',
        '--name', name, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '128m', '--pids-limit', '64',
        '--mount', `type=bind,src=${socket},dst=/var/run/docker.sock`, '--entrypoint', 'node', image, 'dist/server/link/take-away.js', id, String(until),
      ], 25_000);
      if (!/^[0-9a-f]{64}$/.test(stdout.trim())) throw new Error('Docker did not say which container it started');
      taker = stdout.trim();
      asked = true;
      await this.runDocker(['rename', taker, `${name}-go`], 10_000);
    } catch (e) {
      const { refused, why } = dockerSaid(e);
      if (asked && !refused) throw new RemovalUnsureError(why);
      await this.runDocker(['rm', '-f', taker], 15_000).catch((e2: unknown) => {
        if (!/No such container/i.test(dockerSaid(e2).why)) throw new RemovalUnsureError(why);
      });
      throw new Error(why);
    }
    return { container, dataFolder };
  }

  /**
   * C05 round 5 P2-2: where host paths Quietus cannot see really are, from ONE short-lived helper: Quietus's own image
   * (by id), no network, read-only, every capability dropped but DAC_READ_SEARCH, the host's `/` mounted read-only at /h, running
   * resolve-host.js (resolveHostPath under that root). No host binary runs. It is removed on exit, and by name on a
   * timeout; its name and label keep it out of the stack list and sync (isHiddenContainer). Throws when it cannot
   * run or answers badly; the caller (hostResolver) then refuses writable binds of those paths.
   * DAC_READ_SEARCH: without it the helper's root cannot search a folder of another user with mode 700 (a home, the
   * lab), answers EACCES, and every writable bind under it would be refused (seen live, round 5). It grants reading and
   * searching only, never writing; the helper only lstats and readlinks, has no network, and prints paths.
   * What it permits beyond that (round 6 P3-4): DAC_READ_SEARCH also allows open_by_handle_at, which Docker's default
   * seccomp profile lets through with the cap, so code in the helper could read any file on the host, not just stat
   * it. Accepted because the code is fixed: Quietus's own image pinned by id, entrypoint node on resolve-host.js with
   * paths as arguments, no network to send anything out, a read-only root and host mount, no-new-privileges (on the
   * command below), 128 MB and 32 processes, removed on exit. Its only output is the JSON Quietus parses.
   */
  async resolveOnHost(paths: string[], self?: SelfView | null): Promise<Record<string, HostPath>> {
    const me = self === undefined ? await this.selfView() : self;
    // Round 6 P3-2: selfView gave no image id (no container id, or its own inspect failed): say so, so it is diagnosable.
    if (!me?.image) throw new Error('Quietus could not read its own container, so it cannot check this path on the host');
    const name = `quietus-resolve-${crypto.randomUUID().slice(0, 8)}`;
    const args = [
      'run', '--rm', '--name', name, '--label', 'quietus.helper=resolve', '--label', 'quietus-helper=1', '--label', helperOwnerLabel(),
      '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'DAC_READ_SEARCH', '--security-opt', 'no-new-privileges', '--memory', '128m', '--pids-limit', '32',
      '-v', '/:/h:ro', '--entrypoint', 'node', me.image, 'dist/server/resolve-host.js', '--root', '/h', '--', ...paths,
    ];
    let stdout = '';
    // C03 (review of C05): one retry, so a single Docker hiccup does not refuse every start with a writable bind.
    for (let attempt = 1; ; attempt++) {
      const run = attempt === 1 ? args : args.map((a) => (a === name ? `${name}-${attempt}` : a));
      try {
        ({ stdout } = await this.runDocker(run, 20_000));
        break;
      } catch (err) {
        // Killing `docker run` does not stop the container: remove the helper by name (a no-op once --rm removed it).
        await this.runDocker(['rm', '-f', run[run.indexOf('--name') + 1]!], 30_000).catch(() => undefined);
        if (attempt === 2) throw new Error(`the helper failed twice: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      }
    }
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object') throw new Error('the helper did not answer with JSON');
    const answer = parsed as Record<string, unknown>;
    return Object.fromEntries(
      paths.map((p): [string, HostPath] => {
        const r = Object.hasOwn(answer, p) ? answer[p] : null;
        const ok =
          r !== null && typeof r === 'object' && typeof (r as { path?: unknown }).path === 'string' &&
          (typeof (r as { exact?: unknown }).exact === 'boolean' || typeof (r as { unresolvable?: unknown }).unresolvable === 'string');
        return [p, ok ? (r as HostPath) : { unresolvable: 'the helper gave no answer for it', path: p }];
      }),
    );
  }

  /** The daemon's data root (`docker info` DockerRootDir, e.g. /var/lib/docker); null when Docker does not say. */
  async dockerRootDir(): Promise<string | null> {
    const info = await this.request<{ DockerRootDir?: string }>('GET', '/info').catch(() => null);
    return info?.DockerRootDir || null;
  }

  /**
   * The image ID this Quietus container runs (R05: a folder restore runs it as a short helper with the target's volumes;
   * R07: so do the measure and archive readers); null outside a container. R07 round 3 P3-6: the container's own image
   * ID (`.Image`), never the name it was started from (`Config.Image`): a tag moved since (a rebuild, a pull) would
   * start helpers of another build.
   */
  async selfImage(selfId = selfProbe().selfId): Promise<string | null> {
    if (!selfId) return null;
    const me = await this.inspectContainer(selfId).catch(() => null);
    return me?.Image || null;
  }

  async getContainerLogs(idOrName: string, tail = 150): Promise<string> {
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const req = http.request(
        {
          ...this.connectionOptions(),
          path: `/containers/${encodeURIComponent(idOrName)}/logs?stdout=1&stderr=1&timestamps=1&tail=${Math.min(Math.max(tail, 10), 1000)}`,
          method: 'GET',
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (d: Buffer) => chunks.push(d));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        },
      );
      req.on('error', reject);
      req.end();
    });
    return stripDockerLogFraming(raw);
  }

  async restartContainer(idOrName: string): Promise<void> {
    await this.refuseContainerIfHeld(idOrName);
    await this.request('POST', `/containers/${encodeURIComponent(idOrName)}/restart?t=15`);
  }

  /** `RepoDigests` of the image a container runs (`repo@sha256:...` each); empty for a locally built image. Read-only. */
  async imageRepoDigests(containerName: string): Promise<string[]> {
    const c = await this.request<{ Image?: string; Config?: { Image?: string } }>('GET', `/containers/${encodeURIComponent(containerName)}/json`);
    if (!c.Image) return [];
    return repoDigestsOf(await this.request<ImageDigests>('GET', `/images/${encodeURIComponent(c.Image)}/json`), c.Config?.Image ?? '');
  }

  /** The version the image a container runs states in its own label (`org.opencontainers.image.version`), or null. Read-only. */
  async imageVersion(containerName: string): Promise<string | null> {
    const c = await this.request<{ Image?: string }>('GET', `/containers/${encodeURIComponent(containerName)}/json`);
    if (!c.Image) return null;
    const i = await this.request<{ Config?: { Labels?: Record<string, string> | null } }>('GET', `/images/${encodeURIComponent(c.Image)}/json`);
    return i.Config?.Labels?.['org.opencontainers.image.version']?.trim() || null;
  }

  async pullImage(image: string): Promise<string> {
    const { stdout, stderr } = await execFileAsync('docker', ['pull', image], { timeout: 300_000 });
    return (stdout + '\n' + stderr).trim();
  }

  /** `docker tag <image id> <ref>`: points a local tag at an image already on the host (R30, the updater's rollback). */
  async tagImage(imageId: string, ref: string): Promise<void> {
    await execFileAsync('docker', ['tag', imageId, ref], { timeout: 30_000 });
  }

  /**
   * Startup check (R03, D1 a): inspect Quietus's own container (by the id in /proc/self/mountinfo, else by hostname)
   * and compare the stacks mount's host path with stacksDir. A real mismatch refuses every compose call until restart;
   * a failed inspect is checked again at the next compose call, never cached.
   */
  checkOwnStacksMount(stacksDir: string, probe: SelfProbe = selfProbe()): Promise<MountCheckResult> {
    this.inContainer = probe.inContainer;
    const running = this.runMountCheck(stacksDir, probe);
    this.mountCheck = { stacksDir, probe, running };
    return running;
  }

  private async runMountCheck(stacksDir: string, probe: SelfProbe): Promise<MountCheckResult> {
    if (!probe.inContainer) {
      this.mount = { state: 'ok' };
      return { ok: true };
    }
    const id = probe.selfId ?? probe.hostname;
    let self: Awaited<ReturnType<DockerClient['inspectContainer']>>;
    try {
      self = await this.inspectContainer(id);
      // By hostname, Docker also matches another container's name: only a container whose id starts with the
      // hostname (Docker's default) or whose own hostname it is counts as Quietus, never a namesake.
      if (!probe.selfId && !self.Id.startsWith(probe.hostname) && self.Config?.Hostname !== probe.hostname) {
        throw new Error(`container "${self.Name.replace(/^\//, '')}" has that name but is not this one`);
      }
    } catch (err) {
      const why = `Quietus could not inspect its own container (${probe.selfId ? `id ${id.slice(0, 12)}` : `hostname "${id}"`}: ${err instanceof Error ? err.message : String(err)})`;
      if (!probe.selfId) {
        // Cannot identify itself (network_mode host, a custom hostname, not Docker): do not judge, do not refuse.
        this.mount = { state: 'retry', message: why };
        return { ok: true, warning: `${why}, so the stacks folder mount is not checked and bind sources outside it are not checked either.` };
      }
      this.mount = { state: 'retry', message: `${why}. Compose commands wait for this check; it runs again at the next one.` };
      return { ok: false, message: this.mount.message! };
    }
    const r = checkStacksMount(self, stacksDir);
    this.mount = r.ok ? { state: 'ok' } : { state: 'refused', message: r.message };
    return r;
  }

  /** Throws when compose must not run: a cached mismatch, or a self-inspect that fails again for a known container id. */
  private async assertStacksMount(): Promise<void> {
    if (!this.mountCheck) return;
    await this.mountCheck.running;
    if (this.mount.state === 'retry') {
      this.mountCheck.running = this.runMountCheck(this.mountCheck.stacksDir, this.mountCheck.probe);
      await this.mountCheck.running;
    }
    if (this.mount.state === 'refused' || (this.mount.state === 'retry' && this.mountCheck.probe.selfId)) {
      throw new StacksMountMismatchError(this.mount.message ?? 'stacks mount check failed');
    }
  }

  /** The one place docker CLI commands run (tests override it to record calls). */
  protected async runDocker(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('docker', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  }

  /**
   * r01b: every check that runs before compose touches a container goes through here, so none of them can fail with
   * anything but ComposeNotStartedError. Callers (the updater) read any other error as "compose may have run" and
   * restore a backup over a container that was never recreated.
   */
  private async preflight<T>(target: ComposeTarget, what: string, check: () => Promise<T>): Promise<T> {
    try {
      return await check();
    } catch (err) {
      if (err instanceof ComposeNotStartedError) throw err;
      // The output of `compose config` can hold interpolated secrets: message only, never stdout.
      const msg = err instanceof SyntaxError ? 'docker compose config did not return JSON' : err instanceof Error ? err.message : String(err);
      throw new ComposeNotStartedError(`Refusing to ${what} ${target.stackName}: ${msg}`);
    }
  }

  private async compose(target: ComposeTarget, command: string[], timeoutMs: number, output: 'both' | 'stdout' = 'both'): Promise<string> {
    const plan = await this.preflight(target, 'run compose for', async () => {
      // R05 P3: a held stack runs only the compose verbs that cannot start anything; every other (and none) is refused.
      // `down` is allowed, but not one that deletes volumes or images: a held stack's data and old image are what an
      // operator restores from.
      // P3-8: short flags combine (`down -vt 5`, `-v=true`), so any single-dash cluster holding a v counts (`-tv` is a
      // timeout of "v", which compose rejects; refusing it too is harmless).
      const destroys = command.some((a) => /^-[^-]*v/.test(a) || a === '--volumes' || a === '--rmi' || a.startsWith('--rmi=') || a.startsWith('--volumes='));
      if (!HELD_COMPOSE_VERBS.has(composeVerb(command)) || destroys) this.refuseIfHeld(target.stackName);
      await this.assertStacksMount();
      const p = composePlan(this.withOthers(target));
      if (p.projectFrom === 'name') await this.refuseForeignProjectName(target, p);
      return p;
    });
    const { stdout, stderr } = await this.runDocker(['compose', ...plan.args, ...command], timeoutMs);
    return output === 'stdout' ? stdout : (stdout + '\n' + stderr).trim();
  }

  /** The target with every other known stack's name, for composePlan's own-stack check (ROOT B). */
  private withOthers(target: ComposeTarget): ComposeTarget {
    return { ...target, otherStacks: this.knownStacks().map((s) => s.name).filter((n) => n !== target.stackName) };
  }

  /** Every container (running or not) labelled with this Compose project, with its labels and mounts. */
  protected async projectContainers(project: string): Promise<ProjectContainer[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
    return this.request<ProjectContainer[]>('GET', `/containers/json?all=1&filters=${filters}`);
  }

  /** The project's containers split by whether Compose started them from this stack's folder. */
  private async splitProjectContainers(target: ComposeTarget, plan: ComposePlan): Promise<{ ours: ProjectContainer[]; foreign: ProjectContainer[] }> {
    const wd = target.labels?.['com.docker.compose.project.working_dir'];
    const dirs = new Set([path.resolve(plan.projectDir), ...(wd ? [path.resolve(wd)] : [])]);
    const list = await this.projectContainers(plan.project).catch(failed('could not list containers'));
    const isOurs = (c: ProjectContainer) => {
      const d = c.Labels?.['com.docker.compose.project.working_dir'];
      return Boolean(d && dirs.has(path.resolve(d)));
    };
    return { ours: list.filter(isOurs), foreign: list.filter((c) => !isOurs(c)) };
  }

  /**
   * r01b: the project came from the compose file's top-level `name:` (no containers of this stack yet, nothing forced).
   * A stack created as `app` and later edited to `name: immich` would run `-p immich` and recreate immich's
   * containers, or (immich being down) mount immich's volumes. Refused when that project has containers Compose
   * started from another folder, or, when it has none from this folder and the name is not this stack's or folder's
   * own, volumes labelled with it.
   */
  private async refuseForeignProjectName(target: ComposeTarget, plan: ComposePlan): Promise<void> {
    const { ours, foreign } = await this.splitProjectContainers(target, plan);
    const refuse = (what: string) =>
      new ComposeNotStartedError(
        `Refusing to run compose for ${target.stackName}: its compose file says name: ${plan.project}, and project ${plan.project} ` +
          `already has ${what}. Running it would take them over. Remove or change the name: line.`,
      );
    if (foreign.length) {
      const where = [...new Set(foreign.map((c) => c.Labels?.['com.docker.compose.project.working_dir'] || 'an unknown folder'))].join(', ');
      throw refuse(`containers started from ${where}`);
    }
    const ownNames = [target.stackName, path.basename(plan.projectDir)].map(normalizeProject);
    if (ours.length || ownNames.includes(plan.project)) return;
    const volumes = (await this.listVolumes().catch(failed('could not list volumes'))).filter((v) => v.project === plan.project).map((v) => v.name);
    if (volumes.length) throw refuse(`volumes (${volumes.join(', ')}) and no container from this folder`);
  }

  /** C05 round 3 P2-5: error notes already filed, by protected stack; one per stack and error until a good read clears it. */
  private readonly notedErrors = new Map<string, Set<string>>();

  /** Files a guard note; an error note a protected stack already has on file (same summary and details) is not filed again. */
  private fileNote(n: GuardNote): void {
    if (n.outcome === 'error') {
      const seen = this.notedErrors.get(n.stackName) ?? new Set<string>();
      // C05 round 5 P3(5): the summary only; the details (a compose error) can differ on every read.
      if (seen.has(n.summary)) return;
      seen.add(n.summary);
      this.notedErrors.set(n.stackName, seen);
    }
    this.guard.note?.(n);
  }

  /**
   * C05 round 3 P2-5: reads every protected stack's compose config once (called at boot), so a broken file shows in its
   * work log at startup and a good one is stored as its last good config before any other stack starts.
   */
  async checkProtectedConfigs(stacksDir: string): Promise<void> {
    const protectedStacks = this.knownStacks().filter(isProtected);
    if (!protectedStacks.length) return;
    const declared = await protectedDeclared(this, stacksDir, protectedStacks, '', this.declaredStore);
    for (const [name, d] of declared) {
      if (!('error' in d) && !d.stale) this.notedErrors.delete(name);
      else if ('error' in d) this.fileNote({ stackName: name, outcome: 'error', summary: `Quietus has never read ${name}'s compose config, so every start of another stack with a bind or volume is blocked until it is fixed`, details: d.error });
      else if (d.stale) this.fileNote({ stackName: name, outcome: 'error', summary: `${name}'s compose config cannot be read; other stacks are checked against the last good one (read ${d.stale.readAt})`, details: d.stale.error });
    }
  }

  /**
   * r01b: before `up`, a top-level volume whose resolved name (its `name:`, else <project>_<key>) belongs to another
   * Compose project is refused, unless the stack record holds the operator's confirmation for it (target
   * confirmedVolumes), this request carries that confirmation for exactly the refused set (confirmVolumes), or a
   * container this folder started already mounts it. That last rule is intended: such a mount was set up by hand
   * before Quietus managed the stack, so refusing it would break a working stack. Compose itself only warns and mounts it.
   */
  private async refuseForeignVolumes(target: ComposeTarget, plan: ComposePlan, config: unknown): Promise<void> {
    const res = configResources(config);
    const wanted = res.volumes;
    const existing = wanted.length ? await this.listVolumes().catch(failed('could not list volumes')) : [];
    // C02 fix round, P2: a protected stack's volumes and data folders are never another stack's, confirmed or not.
    const owned = wanted.map((name) => ({ name, project: existing.find((e) => e.name === name)?.project ?? '' }));
    const protectedStacks = this.knownStacks().filter(isProtected);
    const others = protectedStacks.filter((p) => p.name !== target.stackName);
    // Bind source -> writable; read-only only when every use is read-only.
    const binds = new Map(res.binds.map((b) => [b, !res.readOnly.includes(b)]));
    const readOnlyVolumes = new Set(res.readOnly.filter((r) => wanted.includes(r)));
    const volumesFrom: Array<{ container: string; owner: string | null; readOnly: boolean }> = [];
    // C05 round 3 P1-1: volumes_from container:<name> takes that container's mounts; its `:ro`/`:rw` overrides each one's mode.
    if (others.length) {
      for (const v of res.volumesFrom) {
        const ct = await this.inspectContainer(v.container).catch(() => null);
        if (!ct) {
          throw new ComposeNotStartedError(
            `Refusing to start ${target.stackName}: it takes the mounts of ${v.container} (volumes_from), which Quietus cannot inspect, so they cannot be checked against the protected stacks. Nothing was started.`,
          );
        }
        const mounts = ct.Mounts ?? [];
        const writableOf = (m: { RW?: boolean }) => (v.mode ? v.mode === 'rw' : m.RW !== false);
        for (const m of mounts) {
          if (m.Type === 'bind' && m.Source) binds.set(m.Source, (binds.get(m.Source) ?? false) || writableOf(m));
          if (m.Type === 'volume' && m.Name) {
            if (!owned.some((o) => o.name === m.Name)) owned.push({ name: m.Name, project: '' });
            if (writableOf(m)) readOnlyVolumes.delete(m.Name);
            else if (!wanted.includes(m.Name)) readOnlyVolumes.add(m.Name);
          }
        }
        volumesFrom.push({ container: v.container, owner: ct.Config?.Labels?.['com.docker.compose.project'] ?? null, readOnly: !mounts.some(writableOf) });
      }
      const all = owned.some((o) => !o.project) || (owned.length && !existing.length) ? await this.listVolumes().catch(failed('could not list volumes')) : existing;
      for (const o of owned) o.project ||= all.find((e) => e.name === o.name)?.project ?? '';
      // C05 round 5 P2-1: an existing volume that mounts a device is judged as a bind of that device, the same way
      // configResources judges driver_opts. Round 6 P3-3: every one the plan mounts, its own project's too: a volume
      // Compose made earlier keeps the options it was created with, whatever the compose file says now.
      for (const o of owned) {
        const v = all.find((e) => e.name === o.name);
        for (const d of deviceBinds(v?.options ?? null, readOnlyVolumes.has(o.name), v?.driver)) {
          binds.set(d.path, (binds.get(d.path) ?? false) || d.writable);
        }
      }
    }
    const bindList = [...binds.keys()];
    const readOnly = new Set([...readOnlyVolumes, ...[...binds].filter(([, w]) => !w).map(([b]) => b)]);
    const declared =
      owned.length || bindList.length || volumesFrom.length
        ? await protectedDeclared(this, target.stacksDir, protectedStacks, target.stackName, this.declaredStore)
        : undefined;
    for (const [name, d] of declared ?? []) if (!('error' in d) && !d.stale) this.notedErrors.delete(name);
    const self = await this.selfView();
    // C05 round 5 P2-2: paths Quietus cannot see (its binds, the protected root, folders and data) go to one host check,
    // only when another protected stack exists and this start has a bind to compare (round 6: none without a bind).
    const resolve =
      others.length && bindList.length
        ? await hostResolver(self, [...bindList, ...protectedComparePaths(target.stacksDir, others, declared)], (paths) => this.resolveOnHost(paths, self))
        : (p: string) => resolveHostPath(p, self);
    const { refusal, notes } = protectedResourceRefusal(target.stackName, target.stacksDir, protectedStacks, owned, bindList, declared, readOnly, {
      resolve,
      volumesFrom,
      trustedWriters: this.guard.trustedWriters?.(),
    });
    // C05 round 3 P2-3: privileged or devices reach every disk; noted (not refused) while another stack is protected.
    if (res.hostAccess.length && others.length && !protectedStacks.some((p) => p.name === target.stackName)) {
      notes.push({
        stackName: target.stackName,
        outcome: 'info',
        summary:
          `${target.stackName} runs ${res.hostAccess.join(', ')} with privileged: true or devices:, which can reach the host's disks, ` +
          `including data of ${others.map((p) => p.name).join(', ')}, which is protected. Allowed; noted so it is on record.`,
        details: null,
      });
    }
    for (const n of notes) this.fileNote(n);
    if (refusal) throw new ComposeNotStartedError(`Refusing to start ${target.stackName}: ${refusal}`);
    if (!wanted.length) return;
    const confirmed = new Set(target.confirmedVolumes ?? []);
    const candidates = wanted.flatMap((name) => {
      const o = existing.find((e) => e.name === name);
      return o?.project && o.project !== plan.project && !confirmed.has(o.name) ? [o] : [];
    });
    if (!candidates.length) return;
    const { ours } = await this.splitProjectContainers(target, plan);
    const mounted = new Set(ours.flatMap((c) => (c.Mounts ?? []).flatMap((m) => (m.Type === 'volume' && m.Name ? [m.Name] : []))));
    const taken = candidates.filter((o) => !mounted.has(o.name));
    if (!taken.length) return;
    const names = taken.map((o) => o.name).sort();
    const answer = [...new Set(target.confirmVolumes ?? [])].sort();
    if (answer.join('\n') === names.join('\n')) {
      // Only names this refusal listed get stored by the route; extra names in a request are never remembered.
      target.acceptedVolumes = names;
      return;
    }
    throw new ForeignVolumesRefusedError(
      `Refusing to start ${target.stackName}: it would use ${taken.map((o) => `volume ${o.name} of project ${o.project}`).join(', ')}, ` +
        "and could read or change that project's data. If that is intended, an operator has to confirm this once in the Quietus UI (Stacks, then Up or Clean orphans).",
      names,
    );
  }

  /**
   * R03b: refuse before `up` when a bind source is missing, because Docker would create it as an empty folder.
   * Only ENOENT counts as missing (EACCES, or a symlink to a host-only target, is not). Paths this process cannot
   * see as the host does are returned as "not checked": outside a container all are judged; inside one, only the
   * stacks folder once its same-path mount is verified; with an unverified mount, none. Runs `compose config` only.
   */
  private refuseMissingBindSources(target: ComposeTarget, config: unknown, service?: string): string[] {
    const judge = !this.inContainer ? 'all' : this.mount.state === 'ok' ? 'stacks' : 'none';
    const { missing, unchecked } = missingBindSources(config, {
      ...(service ? { service } : {}),
      checkable: (p) => judge === 'all' || (judge === 'stacks' && isInsideDir(target.stacksDir, p)),
      exists: (p) => {
        try {
          fs.lstatSync(p);
          return true;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code !== 'ENOENT';
        }
      },
    });
    if (missing.length) {
      throw new MissingBindSourceError(
        `Refusing to start ${target.stackName}: bind source missing on the host, Docker would create an empty folder in its place: ` +
          `${missing.join('; ')}. Restore the file or folder, or fix the path in the compose file.`,
      );
    }
    return unchecked;
  }

  private static notChecked(unchecked: string[]): string {
    return unchecked.length ? `Bind sources not checked (Quietus cannot see them as the host does): ${unchecked.join('; ')}\n` : '';
  }

  /**
   * R03b: the settings a recreate must keep, for every replica of a compose service, keyed by its replica number
   * (com.docker.compose.container-number). One-off `compose run` containers are left out. Empty when none exist.
   */
  async serviceShape(project: string, service: string): Promise<ServiceShapes> {
    const filters = encodeURIComponent(
      JSON.stringify({
        label: [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`, 'com.docker.compose.oneoff=False'],
      }),
    );
    const list = await this.request<Array<{ Id: string; Names?: string[]; Labels?: Record<string, string> }>>('GET', `/containers/json?all=1&filters=${filters}`);
    const shapes: ServiceShapes = new Map();
    for (const { id, key } of replicaKeys(list, project, service)) {
      const inspect = await this.request<InspectForShape & { Image?: string; State?: { Status?: string } }>('GET', `/containers/${id}/json`);
      const image = inspect.Image
        ? await this.request<{ Config?: { Env?: string[] } }>('GET', `/images/${encodeURIComponent(inspect.Image)}/json`).catch(() => null)
        : null;
      const shape = containerShape(inspect, image?.Config?.Env ?? []);
      if (inspect.State?.Status && inspect.State.Status !== 'running') shape.stopped = true;
      shapes.set(key, shape);
    }
    return shapes;
  }

  /**
   * The checks before a start (`compose config`, foreign volumes, bind sources), wrapped once by preflight: any
   * failure refuses the start. Returns the bind sources it could not check.
   */
  private startChecks(target: ComposeTarget, service?: string): Promise<string[]> {
    return this.preflight(target, 'start', async () => {
      const config: unknown = JSON.parse(await this.compose(target, ['config', '--format', 'json'], 30_000, 'stdout'));
      await this.refuseForeignVolumes(target, composePlan(this.withOthers(target)), config);
      return this.refuseMissingBindSources(target, config, service);
    });
  }

  /**
   * R04: the image every service resolves to, by Compose's own interpolation (`compose config`, which touches no
   * container). Only service names and image references leave here: the rest of the output can hold resolved secrets.
   * A failure is a ComposeNotStartedError. A service with no image (build only) is left out.
   */
  composeServiceImages(target: ComposeTarget): Promise<Record<string, string>> {
    return this.preflight(target, 'read the images of', async () => {
      // `--profile '*'`: a service behind an inactive profile is left out otherwise, so one sharing the tag variable
      // would not be seen moving (checked on Compose 2.40.3).
      // An older Compose has no `*` profile, and a profile-only service with an unset ${X:?} fails `config` under it:
      // then config runs without the flag, which is complete only when no service sits behind a profile.
      const json = await this.compose(target, ['--profile', '*', 'config', '--format', 'json'], 30_000, 'stdout').catch(async (err: unknown) => {
        const profiled = servicesWithProfiles(composePlan(target));
        if (profiled.length) {
          throw new Error(`compose config --profile '*' failed (${err instanceof Error ? err.message : String(err)}), and ${profiled.join(', ')} sit behind a profile, so the images of every service cannot be read`);
        }
        return this.compose(target, ['config', '--format', 'json'], 30_000, 'stdout');
      });
      const cfg = JSON.parse(json) as { services?: Record<string, { image?: unknown }> } | null;
      const images: Record<string, string> = {};
      for (const [name, svc] of Object.entries(cfg?.services ?? {})) if (typeof svc?.image === 'string') images[name] = svc.image;
      return images;
    });
  }

  /** The local image id a reference resolves to; null when it is not on the host. */
  async imageId(ref: string): Promise<string | null> {
    try {
      return (await this.request<{ Id?: string }>('GET', `/images/${encodeURIComponent(ref)}/json`)).Id ?? null;
    } catch (err) {
      if (err instanceof Error && /failed \(404\)/.test(err.message)) return null;
      throw err;
    }
  }

  /** `recreate`: new containers even when nothing in the compose file changed (a lost network, a stuck container). */
  async composeUp(target: ComposeTarget, service?: string, opts: { recreate?: boolean } = {}): Promise<string> {
    return upUnderStackLock(this.stackLocks, target.stackName, async () => {
      this.refuseIfHeld(target.stackName);
      await this.preflight(target, 'start', async () => this.upGate?.(target, service));
      const unchecked = await this.startChecks(target, service);
      return DockerClient.notChecked(unchecked) + (await this.compose(target, ['up', '-d', '--remove-orphans', ...(opts.recreate ? ['--force-recreate'] : []), ...(service ? ['--no-deps', service] : [])], 180_000));
    });
  }

  async composeDown(target: ComposeTarget): Promise<string> {
    return this.compose(target, ['down', '--remove-orphans'], 120_000);
  }

  async composePull(target: ComposeTarget): Promise<string> {
    return this.compose(target, ['pull'], 300_000);
  }

  async composeRestart(target: ComposeTarget): Promise<string> {
    return this.compose(target, ['restart'], 120_000);
  }

  async composeStop(target: ComposeTarget): Promise<string> {
    return this.compose(target, ['stop'], 120_000);
  }

  async composePurge(target: ComposeTarget, opts: { removeVolumes: boolean; removeImages: boolean }): Promise<string> {
    const command = ['down', '--remove-orphans'];
    if (opts.removeVolumes) command.push('-v');
    if (opts.removeImages) command.push('--rmi', 'all');
    return this.compose(target, command, 180_000);
  }

  async composeCleanOrphans(target: ComposeTarget): Promise<string> {
    return upUnderStackLock(this.stackLocks, target.stackName, async () => {
      this.refuseIfHeld(target.stackName);
      await this.preflight(target, 'start', async () => this.upGate?.(target));
      const unchecked = await this.startChecks(target);
      return DockerClient.notChecked(unchecked) + (await this.compose(target, ['up', '-d', '--remove-orphans'], 180_000));
    });
  }

  async listImages(): Promise<Array<{ id: string; repoTags: string[]; repoDigests?: string[]; sizeBytes: number; createdAt: string }>> {
    interface RawImage {
      Id: string;
      RepoTags?: string[] | null;
      RepoDigests?: string[] | null;
      Size?: number;
      Created?: number;
    }
    const raw = await this.request<RawImage[]>('GET', '/images/json');
    return raw.map((img) => ({
      id: img.Id,
      repoTags: (img.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>'),
      repoDigests: (img.RepoDigests ?? []).filter((d) => d && d !== '<none>@<none>'),
      sizeBytes: img.Size ?? 0,
      createdAt: img.Created ? new Date(img.Created * 1000).toISOString() : new Date().toISOString(),
    }));
  }

  async listImageUsage(): Promise<Map<string, string[]>> {
    interface RawMinimalContainer {
      Id: string;
      Names?: string[];
      ImageID?: string;
    }
    const raw = await this.request<RawMinimalContainer[]>('GET', '/containers/json?all=1');
    const usage = new Map<string, string[]>();
    for (const item of raw) {
      if (!item.ImageID) continue;
      const name = (item.Names?.[0] ?? item.Id.slice(0, 12)).replace(/^\//, '');
      const list = usage.get(item.ImageID) ?? [];
      list.push(name);
      usage.set(item.ImageID, list);
    }
    return usage;
  }

  async removeImage(idOrTag: string): Promise<string> {
    const { stdout, stderr } = await execFileAsync('docker', ['rmi', idOrTag], { timeout: 60_000 });
    return (stdout + '\n' + stderr).trim();
  }

  async pruneDanglingImages(): Promise<string> {
    // Only prunes untagged <none>:<none> dangling layers (never touches any tagged image)
    const { stdout, stderr } = await execFileAsync('docker', ['image', 'prune', '-f'], { timeout: 120_000 });
    return (stdout + '\n' + stderr).trim();
  }

  /** R05 P2-3: a container's restart policy as `docker update --restart` takes it back (`no`, `always`, `unless-stopped`, `on-failure:3`). */
  async restartPolicy(containerName: string): Promise<string> {
    const { stdout } = await this.runDocker(['container', 'inspect', '-f', '{{.HostConfig.RestartPolicy.Name}} {{.HostConfig.RestartPolicy.MaximumRetryCount}}', containerName], 30_000);
    const [name = '', count = '0'] = stdout.trim().split(/\s+/);
    if (!name || name === 'no') return 'no';
    return name === 'on-failure' && Number(count) > 0 ? `on-failure:${count}` : name;
  }

  /** When a stopped container's last run ended; null while it runs or when it never ran. */
  async finishedAt(containerName: string): Promise<string | null> {
    const { stdout } = await this.runDocker(['container', 'inspect', '-f', '{{.State.Running}} {{.State.FinishedAt}}', containerName], 30_000);
    const [running, at = ''] = stdout.trim().split(/\s+/);
    return running === 'false' && !at.startsWith('0001-') && Number.isFinite(Date.parse(at)) ? at : null;
  }

  /** R05 P2-3: sets a container's restart policy (`docker update --restart`); nothing else about the container changes. */
  async setRestartPolicy(containerName: string, policy: string): Promise<void> {
    if (!/^(no|always|unless-stopped|on-failure(:\d+)?)$/.test(policy)) throw new Error(`Not a restart policy: ${policy}`);
    await this.runDocker(['update', `--restart=${policy}`, containerName], 30_000);
  }

  /**
   * Every container of a Compose project, running or not, found by the project label (`docker ps -a`), so a container
   * the last scan missed or that Quietus does not list is still seen.
   */
  async composeProjectMembers(project: string): Promise<Array<{ name: string; state: string }>> {
    return (await this.projectContainers(project)).map((c) => ({ name: (c.Names?.[0] ?? '').replace(/^\//, ''), state: c.State ?? '' }));
  }

  /**
   * R07: how one mount is read, the same for the measure and the archive (round 2 P1: what is measured is what is
   * copied). In a container: a short helper of Quietus's own image that mounts this one mount alone, read-only, at /m,
   * with no network and a memory cap, so a mount the app nests below it is not there. On the host (P2-4: Quietus not in
   * a container): the mount's own path, which on the host is the real one. Either way `script` gets the path as $1 and
   * the reads stay on one file system.
   */
  private async mountReader(mount: { type: string; source: string; name?: string }, role: 'measure' | 'archive', script: string): Promise<{ cmd: string; args: string[]; helper: string | null }> {
    if (mount.type !== 'volume' && mount.type !== 'bind') throw new Error(`Cannot read a ${mount.type} mount`);
    const image = await this.selfImage();
    if (!image) {
      if (this.inContainer) throw new Error(`Quietus runs in a container but cannot tell its own image, so it cannot read ${mount.name ?? mount.source} through Docker`);
      if (!path.posix.isAbsolute(mount.source)) throw new Error(`Cannot read ${mount.source || 'a mount without a source'} on the host`);
      return { cmd: 'sh', args: ['-c', script, 'sh', mount.source], helper: null };
    }
    const src = mount.type === 'volume' ? mount.name : mount.source;
    // A comma would end the --mount value and let the rest be read as more options.
    if (!src || src.includes(',')) throw new Error(`Cannot read ${src || 'a mount without a source'} through Docker`);
    const helper = `quietus-${role}-${crypto.randomUUID().slice(0, 8)}`;
    return {
      cmd: 'docker',
      args: [
        'run', '--rm', '--name', helper, '--label', helperOwnerLabel(), '--label', `quietus.helper=${role}`, '--network', 'none', '--memory', '256m', '--user', '0:0',
        '--mount', `type=${mount.type},source=${src},target=/m,readonly`, '--entrypoint', 'sh', image, '-c', script, 'sh', '/m',
      ],
      helper,
    };
  }

  /**
   * R07: measures one mount (see mountReader), with a time limit: whether it is a folder, its size (`du -sxk`, one file
   * system) and whether anything is in it. Null when the measure ran out of time; a helper is then removed by name.
   */
  async measureMount(mount: { type: string; source: string; name?: string }, timeoutMs: number, opts: { nestedOnly?: boolean } = {}): Promise<MountMeasure | null> {
    const r = await this.mountReader(mount, 'measure', measureMountSh(opts.nestedOnly === true));
    try {
      const { stdout } = await execFileAsync(r.cmd, r.args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
      return parseMountMeasure(stdout, mount.name ?? mount.source);
    } catch (err) {
      if ((err as { code?: unknown }).code === 2 && /missing or unreadable/.test(String((err as { stderr?: unknown }).stderr))) {
        throw new Error(`${mount.name ?? mount.source} is missing or unreadable`);
      }
      if (!(err as { killed?: boolean }).killed) throw err;
      if (r.helper) await this.runDocker(['rm', '-f', r.helper], 60_000).catch(() => undefined);
      return null;
    }
  }

  /**
   * R07: one mount as a zstd tar, read the way the measure reads it (mountReader): `tar --one-file-system` of the
   * folder's content, entries `./...` (a restore strips the first component, as it did for `docker cp`'s folder entry).
   * Script: ARCHIVE_MOUNT_SH. A mount below the folder rejects with NestedMountError (round 4 P2).
   * Returns the SQLite databases that went in as plain files (R12).
   */
  async archiveMount(mount: { type: string; source: string; name?: string }, outPath: string): Promise<string[] | void> {
    const r = await this.mountReader(mount, 'archive', ARCHIVE_MOUNT_SH);
    const { code, zstdCode, errText, zstdErr, zstdFirst } = await pipeToZstd(r.cmd, r.args, outPath);
    if (code === 0 && zstdCode === 0) return [...errText.matchAll(/^sqlite copied live: (?:\.\/)?(.+)$/gm)].map((m) => m[1]!);
    if (zstdFirst || code === 0) throw new Error(`Archiving ${mount.name ?? mount.source} failed: ${zstdStopped(zstdCode, zstdErr)}${zstdFirst ? '; the copy was stopped' : ''}`);
    const nested = code === 3 ? /another filesystem is mounted at \.(\/[\s\S]*?); nothing was archived/.exec(errText)?.[1] : undefined;
    if (nested) throw new NestedMountError(nested, mount.name ?? mount.source);
    throw new Error(`Archiving ${mount.name ?? mount.source} failed: ${errText.trim() || `tar=${code}, zstd=${zstdCode}`}`);
  }

  /**
   * R17: a command's stdout in a container, streamed through zstd into `outPath`; a dump never sits in memory. After
   * `timeoutMs` the docker client is killed and it throws. Only the last line of stderr leaves (it may echo a connection string).
   * Killing the client does not end the command inside the container (it ends when its next write finds the stream
   * closed, or not at all if it is waiting on a lock), so the time-limit error says it may still be running (review P3-2).
   * A failed dump leaves no file.
   */
  async execToFile(containerName: string, commandArgs: string[], outPath: string, timeoutMs: number): Promise<void> {
    const { code, zstdCode, errText, zstdErr, zstdFirst } = await pipeToZstd('docker', ['exec', containerName, ...commandArgs], outPath, timeoutMs);
    if (code === 0 && zstdCode === 0) return;
    // zstd failed while the dump still ran (killed above), or at its last write after the dump had ended well.
    if (zstdFirst || code === 0) throw new Error(`Dump in ${containerName} was not written: ${zstdStopped(zstdCode, zstdErr)}${zstdFirst ? '; the dump was stopped' : ''}`);
    const last = errText.trim().split('\n').pop() ?? '';
    const tool = /^(pg_|mysql|maria)/.test(commandArgs[0] ?? '') ? commandArgs[0] : 'the dump command';
    const how = code === null ? `no result after ${Math.round(timeoutMs / 60_000)} min; the docker client was killed, ${tool} may still be running inside ${containerName}` : `exit ${code}`;
    throw new Error(`Dump in ${containerName} failed (${how}${zstdCode ? `, zstd ${zstdCode}` : ''})${last ? `: ${last}` : ''}`);
  }

  async containerLifecycle(containerName: string, op: 'start' | 'stop' | 'restart'): Promise<string> {
    if (op !== 'stop') await this.refuseContainerIfHeld(containerName);
    const { stdout, stderr } = await this.runDocker([op, containerName], 90_000);
    return (stdout + '\n' + stderr).trim();
  }

  async collectStatsSnapshot(containers: ContainerRecord[]): Promise<FleetStatsSnapshot> {
    interface RawDf {
      Containers?: Array<{ Id?: string; SizeRw?: number }>;
      Volumes?: Array<{ Name?: string; UsageData?: { Size?: number } }>;
    }
    interface RawStats {
      cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
      precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
      memory_stats?: { usage?: number; limit?: number; stats?: { cache?: number; inactive_file?: number } };
    }

    const df = await this.request<RawDf>('GET', '/system/df').catch(() => ({} as RawDf));
    const rwById = new Map<string, number>();
    for (const c of df.Containers ?? []) {
      if (c.Id && typeof c.SizeRw === 'number') rwById.set(c.Id, c.SizeRw);
    }
    const volSizeByName = new Map<string, number>();
    for (const v of df.Volumes ?? []) {
      if (v.Name && typeof v.UsageData?.Size === 'number' && v.UsageData.Size >= 0) {
        volSizeByName.set(v.Name, v.UsageData.Size);
      }
    }

    const byContainer: Record<string, ContainerResourceStats> = {};
    const byStack: Record<string, StackResourceStats> = {};
    const running = containers.filter((c) => c.state === 'running');

    // Poll running containers in parallel batches of 8 for fast snapshot collection
    const batchSize = 8;
    for (let i = 0; i < running.length; i += batchSize) {
      const batch = running.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (ct) => {
          let cpuPercent = 0;
          let memUsedBytes = 0;
          let memLimitBytes = 0;
          try {
            const st = await this.request<RawStats>('GET', `/containers/${encodeURIComponent(ct.id)}/stats?stream=0`);
            const cpuDelta =
              (st.cpu_stats?.cpu_usage?.total_usage ?? 0) - (st.precpu_stats?.cpu_usage?.total_usage ?? 0);
            const sysDelta = (st.cpu_stats?.system_cpu_usage ?? 0) - (st.precpu_stats?.system_cpu_usage ?? 0);
            const cpus = st.cpu_stats?.online_cpus ?? 1;
            if (cpuDelta > 0 && sysDelta > 0) {
              cpuPercent = Math.round((cpuDelta / sysDelta) * cpus * 1000) / 10;
            }
            const cache = st.memory_stats?.stats?.inactive_file ?? st.memory_stats?.stats?.cache ?? 0;
            memUsedBytes = Math.max(0, (st.memory_stats?.usage ?? 0) - cache);
            memLimitBytes = st.memory_stats?.limit ?? 0;
          } catch {
            // Skip transient stat error
          }

          const writableBytes = rwById.get(ct.id) ?? 0;
          let volumeBytes = 0;
          for (const m of ct.mounts) {
            if (m.type === 'volume') {
              const volName = path.basename(m.source.replace(/\/_data$/, ''));
              volumeBytes += volSizeByName.get(volName) ?? volSizeByName.get(m.source) ?? 0;
            }
          }

          byContainer[ct.name] = {
            containerId: ct.id,
            containerName: ct.name,
            stackName: ct.stackName,
            cpuPercent,
            memUsedBytes,
            memLimitBytes,
            writableBytes,
            volumeBytes,
          };
        }),
      );
    }

    for (const ct of containers) {
      const stat = byContainer[ct.name];
      const existing = byStack[ct.stackName] ?? {
        stackName: ct.stackName,
        cpuPercent: 0,
        memUsedBytes: 0,
        volumeBytes: 0,
        writableBytes: 0,
      };
      if (stat) {
        existing.cpuPercent = Math.round((existing.cpuPercent + stat.cpuPercent) * 10) / 10;
        existing.memUsedBytes += stat.memUsedBytes;
        existing.volumeBytes += stat.volumeBytes;
        existing.writableBytes += stat.writableBytes;
      }
      byStack[ct.stackName] = existing;
    }

    return {
      updatedAt: new Date().toISOString(),
      byContainer,
      byStack,
    };
  }

  /**
   * Runs `compose config`. `name` is the project Compose resolved; `volumes` and `networks` are the Docker names
   * the top-level entries resolve to (an explicit `name:`, else `<project>_<key>`). The rest of the output can
   * hold interpolated secrets and is dropped.
   */
  async composeConfigValidate(target: ComposeTarget): Promise<ComposeConfigResult> {
    let out: string;
    try {
      out = await this.compose(target, ['config', '--format', 'json'], 30_000, 'stdout');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      const cfg: unknown = JSON.parse(out);
      const name = (cfg as { name?: unknown } | null)?.name;
      if (typeof name !== 'string') return { ok: true };
      return { ok: true, name, ...configResources(cfg) };
    } catch {
      return { ok: false, error: 'docker compose config did not return JSON' };
    }
  }

  async execInContainer(containerName: string, commandArgs: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('docker', ['exec', containerName, ...commandArgs], {
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
  }

  /**
   * The TCP ports something in the container listens on for others (loopback left out), from its /proc. Read-only. Fails
   * when the container does not run or its image has no `cat`.
   */
  async listeningPorts(containerName: string): Promise<number[]> {
    // `cat` fails on a missing tcp6 (IPv6 off), after it printed tcp: what it printed counts.
    const { stdout } = await this.execInContainer(containerName, ['cat', '/proc/net/tcp', '/proc/net/tcp6'], 10_000).catch((err: { stdout?: string }) => {
      if (err.stdout) return { stdout: err.stdout };
      throw err;
    });
    return parseListening(stdout);
  }

  subscribeEvents(onEvent: (ev: DockerEvent) => void): () => void {
    const filters = encodeURIComponent(JSON.stringify({ type: ['container'], event: ['kill', 'stop', 'die', 'oom', 'health_status', 'start', 'destroy'] }));
    const req = http.request(
      {
        ...this.connectionOptions(),
        path: `/events?filters=${filters}`,
        method: 'GET',
      },
      (res) => {
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              try {
                const parsed = JSON.parse(line) as {
                  Type?: string;
                  Action?: string;
                  id?: string;
                  time?: number;
                  Actor?: { Attributes?: Record<string, string> };
                };
                const attrs = parsed.Actor?.Attributes ?? {};
                const containerName = attrs.name ?? parsed.id?.slice(0, 12) ?? '';
                if (!isHiddenContainer(containerName, attrs)) {
                  onEvent({
                    type: parsed.Type ?? 'container',
                    action: parsed.Action ?? '',
                    containerId: parsed.id ?? '',
                    containerName,
                    stackName: attrs['com.docker.compose.project'] || containerName,
                    time: parsed.time ?? Math.floor(Date.now() / 1000),
                    ...(attrs.signal ? { signal: attrs.signal } : {}),
                    ...(attrs['sablier.enable'] === 'true' ? { sablier: true } : {}),
                  });
                }
              } catch {
                // Ignore malformed event lines
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      },
    );
    req.on('error', () => {
      // Handled by caller reconnect or poll fallback
    });
    req.end();
    return () => req.destroy();
  }
}

/** Services that name `profiles` in any of the plan's compose files (an unreadable file counts as one, named by path). */
export function servicesWithProfiles(plan: ComposePlan): string[] {
  const files = plan.args.flatMap((a, i) => (plan.args[i - 1] === '-f' ? [a] : []));
  const names = new Set<string>();
  for (const file of files) {
    try {
      const doc = YAML.parse(fs.readFileSync(file, 'utf8')) as { services?: Record<string, { profiles?: unknown } | null> } | null;
      for (const [name, svc] of Object.entries(doc?.services ?? {})) if (svc?.profiles !== undefined) names.add(name);
    } catch {
      names.add(file);
    }
  }
  return [...names].sort();
}

/** The client's public surface. Code takes this type so tests can pass a typed fake (test/helpers/fake-docker.ts). */
/** The listening ports in /proc/net/tcp and tcp6 text: state 0A, on an address other than 127.x or ::1. */
export function parseListening(text: string): number[] {
  const ports = new Set<number>();
  for (const line of text.split('\n')) {
    const m = /^\s*\d+: ([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4}) [0-9A-F]+:[0-9A-F]{4} 0A /i.exec(line);
    // The kernel prints each 32-bit word in host byte order: 127.0.0.11 is 0B00007F, ::1 ends in 01000000.
    if (m && !/7F$/i.test(m[1]!.slice(0, 8)) && !/^(0{24}01000000|0{16}FFFF0000[0-9A-F]{6}7F)$/i.test(m[1]!)) ports.add(parseInt(m[2]!, 16));
  }
  return [...ports].sort((a, b) => a - b);
}

export type DockerApi = Pick<DockerClient, keyof DockerClient>;

/** Unit tests only: a client or fake that runs `up` without the stack lock. Nothing under src/ passes it (a test checks). */
export const UNLOCKED_FOR_TESTS = 'unlocked-for-tests' as const;
export type StackLocks = OperationLockManager | typeof UNLOCKED_FOR_TESTS | null;

/**
 * C01-ui P2, the one lock choke point: composeUp and composeCleanOrphans (and FakeDocker's) run their whole body,
 * hold and recipe gate included, under the stack's lock. A caller that already holds it (the update and its rollback,
 * the UI and agent lifecycle routes) goes on; any other caller takes it, or is refused with StackBusyError (409, nothing
 * ran) while another operation holds it: no up can start a service on a volume a rollback is restoring. Never waits.
 * Fails closed (C01-ui final): a client nobody wired refuses; only the explicit test-only opt-out runs unlocked.
 */
export async function upUnderStackLock<T>(locks: StackLocks, stackName: string, fn: () => Promise<T>): Promise<T> {
  if (locks === UNLOCKED_FOR_TESTS) return fn();
  if (!locks) throw new Error(`Refusing to start ${stackName}: stack locks not wired into the Docker client (setStackLocks); nothing was started.`);
  const busy = locks.holdsStackLock(stackName) ? null : locks.isStackLocked(stackName);
  if (busy) throw new StackBusyError(`Refusing to start ${stackName}: "${busy}" is in progress on it (an update, its rollback or a restore holds the stack); nothing was started. Wait for it to finish and try again.`);
  return locks.withStackLockHeld(stackName, 'compose-up', fn);
}

/** A Docker volume or network and the Compose project label on it ('' when none). */
export interface DockerResourceOwner {
  name: string;
  project: string;
  /** A volume's driver options (`docker volume create -o`), from the volume list; absent for networks. */
  options?: Record<string, string> | null;
  /** A volume's driver (`local`, or a plugin's name), from the volume list; absent for networks. */
  driver?: string | null;
}

function owner(name: string, labels: Record<string, string> | null | undefined): DockerResourceOwner {
  return { name, project: labels?.['com.docker.compose.project'] ?? '' };
}

/** What composeConfigValidate returns (see there). */
/** A container from the project lookup: its labels and mounts (a volume mount carries its Name). */
interface ProjectContainer {
  Names?: string[];
  State?: string;
  Labels?: Record<string, string>;
  Mounts?: Array<{ Type?: string; Name?: string }>;
}

/**
 * The names a `compose config --format json` output resolves its top-level volumes and networks to (`name:`, else
 * <project>_<key>), and the host sources of its services' bind mounts (Compose normalises every bind to the long
 * form with `type: bind` and an absolute `source`). A top-level volume with driver_opts `type: none`, `o: bind` is a
 * bind of its `device` too (C05 P2-2); one whose driver_opts mount any other device (ext4 or xfs on /dev/md0) counts
 * as a writable bind of `/`, since it can reach any disk (C05 round 3 P2-3; nfs, cifs and tmpfs are not host disks).
 * `readOnly` lists the bind sources and volume names that every service mounts read-only (`read_only: true`, which
 * Compose writes for `:ro` and `:ro,z` alike); anything else counts as writable.
 *
 * C05 round 3 P1-1: `volumes_from` is read too. A `service[:ro|:rw]` entry takes that service's mounts, its mode
 * (when given) overriding each mount's own, as Docker does; `container:<name>[:ro|:rw]` is returned in `volumesFrom`
 * for the caller to inspect. `hostAccess` names the services that run `privileged: true` or with `devices:`.
 */
/**
 * The host paths a local volume's driver options mount (compose driver_opts, or `docker volume create -o`), each
 * writable unless the volume is mounted read-only (`ro`). type none with o=bind/rbind binds `device`; overlay
 * (C05 round 5 P2-1) reads its `lowerdir` folders (colon-separated) read-only and writes `upperdir` and `workdir`
 * (judged writable even under `ro`: the kernel writes there when the overlay is mounted); nfs, cifs, smb and tmpfs
 * reach no local folder; any other device (a block device such as ext4 on /dev/sdb1) can reach the whole disk, so it
 * counts as a writable bind of `/`.
 *
 * C05 round 6 P3-3: a volume driver other than `local` (a plugin such as local-persist) is not understood: each option
 * that is an absolute path (mountpoint, device, ...) counts as a writable bind of it (a /dev/ path as `/`), even when
 * mounted read-only, since the plugin itself mounts it. An `o` with a backslash (an escaped comma inside a path) is not
 * parsed: it counts as a writable bind of `/` (fail closed).
 * ponytail: `lowerdir+=` (one lower folder per option, newer kernels) is not read, and `ro` inside `o` is ignored. A
 * lower folder is read-only either way, so the first loses only the read-only note; the second judges upperdir and
 * workdir writable when they are not, stricter than needed, never looser.
 */
export function deviceBinds(opts: Readonly<Record<string, unknown>> | null, ro: boolean, driver?: unknown): Array<{ path: string; writable: boolean }> {
  if (!opts) return [];
  if (typeof driver === 'string' && driver !== '' && driver !== 'local') {
    return Object.values(opts)
      .filter((v): v is string => typeof v === 'string' && v.startsWith('/'))
      .map((v) => ({ path: v.startsWith('/dev/') ? '/' : v, writable: true }));
  }
  if (typeof opts.device !== 'string') return [];
  const type = typeof opts.type === 'string' ? opts.type : '';
  if (/^(nfs4?|cifs|smb3?|tmpfs)$/i.test(type)) return [];
  if (typeof opts.o === 'string' && opts.o.includes('\\')) return [{ path: '/', writable: true }];
  const o = typeof opts.o === 'string' ? opts.o.split(',').map((x) => x.trim()) : [];
  if (type === 'none' && o.some((x) => x === 'bind' || x === 'rbind')) return [{ path: opts.device, writable: !ro }];
  if (type === 'overlay') {
    const val = (k: string) => o.filter((x) => x.startsWith(`${k}=`)).map((x) => x.slice(k.length + 1));
    return [
      ...val('lowerdir').flatMap((l) => l.split(':')).filter(Boolean).map((p) => ({ path: p, writable: false })),
      ...[...val('upperdir'), ...val('workdir')].filter(Boolean).map((p) => ({ path: p, writable: true })),
    ];
  }
  return [{ path: '/', writable: true }];
}

export function configResources(config: unknown): {
  volumes: string[];
  networks: string[];
  binds: string[];
  readOnly: string[];
  volumesFrom: Array<{ container: string; mode: 'ro' | 'rw' | '' }>;
  hostAccess: string[];
} {
  const cfg = (config && typeof config === 'object' ? config : {}) as { name?: unknown; volumes?: unknown; networks?: unknown; services?: unknown };
  const project = typeof cfg.name === 'string' ? cfg.name : '';
  type Top = { name?: unknown; driver?: unknown; driver_opts?: Record<string, unknown> } | null;
  type Svc = { volumes?: unknown; volumes_from?: unknown; privileged?: unknown; devices?: unknown } | null;
  const entries = (section: unknown): Array<[string, Top]> => (section && typeof section === 'object' ? Object.entries(section as Record<string, Top>) : []);
  const nameOf = (key: string, v: Top): string => (typeof v?.name === 'string' ? v.name : `${project}_${key}`);
  const topVolumes = new Map(entries(cfg.volumes));
  const device = (v: Top, ro: boolean) => deviceBinds(v?.driver_opts ?? null, ro, v?.driver);
  const writable = new Map<string, boolean>();
  const use = (key: string, ro: boolean) => writable.set(key, (writable.get(key) ?? false) || !ro);
  const services = new Map(cfg.services && typeof cfg.services === 'object' ? Object.entries(cfg.services as Record<string, Svc>) : []);
  const volumesFrom: Array<{ container: string; mode: 'ro' | 'rw' | '' }> = [];
  const modeOf = (m: string | undefined): 'ro' | 'rw' | '' => (m === 'ro' || m === 'rw' ? m : '');
  const mountsOf = (name: string, mode: 'ro' | 'rw' | '', seen: Set<string>) => {
    const svc = services.get(name);
    if (!svc || seen.has(name)) return;
    seen.add(name);
    for (const v of Array.isArray(svc.volumes) ? (svc.volumes as Array<{ type?: unknown; source?: unknown; read_only?: unknown } | null>) : []) {
      if (typeof v?.source !== 'string') continue;
      const ro = mode ? mode === 'ro' : v.read_only === true;
      if (v.type === 'bind') use(v.source, ro);
      else if (v.type === 'volume' && topVolumes.has(v.source)) {
        const top = topVolumes.get(v.source) ?? null;
        use(nameOf(v.source, top), ro);
        for (const d of device(top, ro)) use(d.path, !d.writable);
      }
    }
    for (const f of Array.isArray(svc.volumes_from) ? svc.volumes_from : []) {
      if (typeof f !== 'string') continue;
      const parts = f.split(':');
      if (parts[0] === 'container') volumesFrom.push({ container: parts[1] ?? '', mode: mode || modeOf(parts[2]) });
      else mountsOf(parts[0] ?? '', mode || modeOf(parts[1]), seen);
    }
  };
  for (const name of services.keys()) mountsOf(name, '', new Set());
  // A driver_opts volume no service mounts still points at its device: count it, as writable.
  for (const top of topVolumes.values()) {
    for (const d of device(top, false)) if (!writable.has(d.path)) use(d.path, !d.writable);
  }
  const volumeNames = new Set(entries(cfg.volumes).map(([k, v]) => nameOf(k, v)));
  const binds = [...writable.keys()].filter((k) => !volumeNames.has(k));
  const hostAccess = [...services].filter(([, svc]) => svc?.privileged === true || (Array.isArray(svc?.devices) && svc.devices.length > 0)).map(([n]) => n);
  return {
    volumes: [...volumeNames],
    networks: entries(cfg.networks).map(([k, v]) => nameOf(k, v)),
    binds,
    readOnly: [...writable].filter(([, w]) => !w).map(([k]) => k),
    volumesFrom: [...new Map(volumesFrom.map((v) => [`${v.container}:${v.mode}`, v])).values()],
    hostAccess,
  };
}

export interface ComposeConfigResult {
  ok: boolean;
  error?: string;
  name?: string;
  volumes?: string[];
  networks?: string[];
  binds?: string[];
  /** Bind sources and volume names every service mounts read-only (configResources). */
  readOnly?: string[];
}

function stripDockerLogFraming(buf: Buffer): string {
  // Docker multiplexed streams prepend an 8-byte header [streamType,0,0,0,size(4)]
  if (buf.length < 8) return buf.toString('utf8');
  const first = buf[0];
  if ((first === 1 || first === 2) && buf[1] === 0 && buf[2] === 0 && buf[3] === 0) {
    const out: string[] = [];
    let offset = 0;
    while (offset + 8 <= buf.length) {
      const size = buf.readUInt32BE(offset + 4);
      offset += 8;
      if (offset + size > buf.length) {
        out.push(buf.subarray(offset).toString('utf8'));
        break;
      }
      out.push(buf.subarray(offset, offset + size).toString('utf8'));
      offset += size;
    }
    return out.join('');
  }
  return buf.toString('utf8');
}
