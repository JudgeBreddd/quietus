/**
 * C01 branch 3: the Docker work behind a mount plan (spec-phase-13 § a2, § a3), through the docker CLI
 * like `execInContainer`, so DockerClient is unchanged.
 *
 * - Sizes and copies: a short-lived helper container from the Quietus image, `--network none`,
 *   labelled `quietus.rehearsal=<id>` (so the sweep finds it), live sources mounted read-only.
 * - Overlays: a local-driver volume; the daemon does the mount, Quietus needs no privilege.
 * - Dumps: `docker exec` in the live database (read-only), streamed into scratch.
 * - Scratch removal goes through the helper too: copies and overlay upper dirs hold root-owned files.
 *
 * All host paths here are the same inside Quietus (rehearsal dir and stacks dir are same-path mounts).
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, realpath, rm, rmdir, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { REHEARSAL_LABEL, REHEARSAL_PREFIX, forbiddenSource } from './copy-def.js';
import { type DbEngine, type LiveMount, type MountPlan, type MountStep, SNIFF_MARKERS, SNIFF_SQLITE, dumpCommand, loadScript, parseDuMb, scanDump } from './mounts.js';

const execFileAsync = promisify(execFile);

/** Runs `docker <args>` and returns stdout; rejects on a non-zero exit. */
/** `signal`: a cancelled rehearsal kills the Docker client in flight (runner.ts cancel). */
export type DockerRun = (args: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<string>;

export const dockerCli: DockerRun = async (args, timeoutMs = 600_000, signal) =>
  (await execFileAsync('docker', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, ...(signal ? { signal } : {}) })).stdout;

export interface Bind {
  source: string;
  target: string;
  readonly?: boolean;
  /** source is a named volume (a rehearsal overlay), not a host path. */
  volume?: boolean;
}

/** `owner` is this Quietus's instance id (sweep.ts OWNER_LABEL): a startup sweep removes only its own helpers. */
export function helperArgs(id: string, image: string, binds: readonly Bind[], cmd: readonly string[], owner = ''): string[] {
  const [entry, ...rest] = cmd;
  if (!entry) throw new Error('helper needs a command');
  // Named, so a sweep knows it when Quietus was killed before the helper ended (sweep.ts goes by name and label).
  const args = ['run', '--rm', '--network', 'none', '--label', `${REHEARSAL_LABEL}=${id}`, ...ownerLabel(owner), '--name', `${REHEARSAL_PREFIX}${id}-h-${randomBytes(6).toString('hex')}`, '--user', '0:0', '--security-opt', 'no-new-privileges'];
  for (const b of binds) {
    const usable = b.volume ? /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(b.source) : !/[,\n]/.test(b.source) && path.isAbsolute(b.source);
    if (!usable) throw new Error(`helper bind source not usable: ${b.source}`);
    args.push('--mount', `type=${b.volume ? 'volume' : 'bind'},source=${b.source},target=${b.target}${b.readonly ? ',readonly' : ''}`);
  }
  args.push('--entrypoint', entry, image, ...rest);
  return args;
}

const ownerLabel = (owner: string): string[] => (owner ? ['--label', `${REHEARSAL_LABEL}.owner=${owner}`] : []);

export function overlayVolumeArgs(id: string, step: Extract<MountStep, { kind: 'overlay' }>, owner = ''): string[] {
  for (const p of [step.lower, step.upper, step.work]) {
    if (/[,:\n\\]/.test(p) || !path.isAbsolute(p)) throw new Error(`overlay path not usable: ${p}`);
  }
  return [
    'volume', 'create', '--driver', 'local',
    '--opt', 'type=overlay', '--opt', 'device=overlay',
    '--opt', `o=lowerdir=${step.lower},upperdir=${step.upper},workdir=${step.work}`,
    '--label', `${REHEARSAL_LABEL}=${id}`,
    ...ownerLabel(owner),
    step.volume,
  ];
}

/** Seconds each of the content search and `du` may take; both together stay well under the CLI's 600 s. */
export const MEASURE_STEP_S = 150;

const shq = (a: string): string => `'${a.replace(/'/g, `'\\''`)}'`;
const SQLITE_NAMES_FOR_HASH = ['*.db', '*.db3', '*.sqlite', '*.sqlite3', '*-wal', '*-shm', '*-journal'];

/**
 * Prints file / special / fstype / sniffed / hit:<path> / du output / du-rc. Server markers are searched and
 * printed first, then sqlite hits, each list capped on its own: many sqlite files can never push a PG_VERSION off.
 * ponytail: markers cap at 500; past that a root marker may drop, which only turns a dump into a skip.
 */
export const MEASURE_SH = [
  'if [ -S /src ] || [ -c /src ] || [ -b /src ]; then echo special; exit 0; fi',
  'if [ -f /src ]; then echo file; fi',
  'echo "fstype:$(stat -f -c %T /src)"',
  `if timeout ${MEASURE_STEP_S} find ${SNIFF_MARKERS.map(shq).join(' ')} > /tmp/markers 2>/dev/null && timeout ${MEASURE_STEP_S} find ${SNIFF_SQLITE.map(shq).join(' ')} > /tmp/sqlite 2>/dev/null; then echo sniffed; fi`,
  'grep -qx special /tmp/markers 2>/dev/null && echo special',
  'grep -vx special /tmp/markers 2>/dev/null | head -n 500 | sed "s/^/hit:/"',
  'head -n 200 /tmp/sqlite 2>/dev/null | sed "s/^/hit:/"',
  `timeout ${MEASURE_STEP_S} du -sm /src; echo "du-rc:$?"`,
  'exit 0',
].join('\n');

export type Measured = Pick<LiveMount, 'isFile' | 'sizeMb' | 'sizeTimedOut' | 'sniff' | 'realPath'>;

/** Parses the measure helper's output. */
export function parseMeasure(out: string): Omit<Measured, 'realPath'> {
  const lines = out.split('\n');
  const rc = /^du-rc:(\d+)$/m.exec(out)?.[1];
  const special = lines.includes('special');
  return {
    isFile: lines.includes('file'),
    sizeMb: rc === '0' ? parseDuMb(out) : null,
    sizeTimedOut: rc === '124',
    sniff: {
      hits: lines.filter((l) => l.startsWith('hit:')).map((l) => l.slice(4)),
      special,
      fsType: /^fstype:(.*)$/m.exec(out)?.[1] ?? '',
      // A special source exits before the search: nothing else about it matters.
      complete: special || lines.includes('sniffed'),
    },
  };
}

const UNKNOWN: Omit<Measured, 'realPath'> = { isFile: false, sizeMb: null, sniff: { hits: [], special: false, fsType: '', complete: false } };

/**
 * Size, kind and contents of one live mount, read through the helper. Refuses (without running anything) a
 * path copy-def would drop or refuse, so no `du` walks / or the whole RAID. A failed run gives "unknown",
 * which classifyMount turns into skip.
 */
export async function measure(run: DockerRun, id: string, image: string, hostPath: string, owner = ''): Promise<Measured> {
  // ponytail: realpath resolves only paths Quietus sees at the same path (the stacks dir); elsewhere the
  // helper's socket/device/file-system sniff is what catches a symlink into /run, /dev, /proc or /sys.
  const realPath = await realpath(hostPath).catch(() => undefined);
  if (forbiddenSource(hostPath) || (realPath && forbiddenSource(realPath))) return { ...UNKNOWN, realPath };
  try {
    const out = await run(helperArgs(id, image, [{ source: hostPath, target: '/src', readonly: true }], ['sh', '-c', MEASURE_SH], owner));
    return { ...parseMeasure(out), realPath };
  } catch {
    return { ...UNKNOWN, realPath };
  }
}

/**
 * A command for `docker exec` that is killed inside the container after `s` seconds: stopping the docker
 * client alone leaves the process running in the live container.
 */
export const inContainerTimeout = (s: number, cmd: readonly string[]): string[] => ['timeout', '-s', 'KILL', String(Math.max(1, Math.floor(s))), ...cmd];

/**
 * Streams a command's stdout from a live container into a file; the dump never sits in memory. The command runs
 * under an in-container timeout, and a dump past `maxBytes` (the free-space bound) is stopped and rejected.
 */
export function dumpToFile(container: string, cmd: readonly string[], file: string, timeoutMs = 1_800_000, maxBytes = Number.POSITIVE_INFINITY, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(file, { mode: 0o644 });
    // A cancel kills the docker client (spawn's signal); the process in the live container ends at its own timeout.
    const child = spawn('docker', ['exec', container, ...inContainerTimeout(timeoutMs / 1000 - 10, cmd)], { stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    let errTail = '';
    let bytes = 0;
    let over = false;
    child.stderr.on('data', (d: Buffer) => {
      errTail = (errTail + d.toString()).slice(-400);
    });
    child.stdout.on('data', (d: Buffer) => {
      bytes += d.length;
      if (bytes > maxBytes && !over) {
        over = true;
        child.kill('SIGTERM');
      }
    });
    child.stdout.pipe(out);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      out.end(() => {
        // stderr may echo a connection string; only the exit code and the last line leave this function.
        if (over) reject(new Error(`dump in ${container} passed ${Math.floor(maxBytes / 1048576)} MB, the free-space bound`));
        else if (code === 0) resolve();
        else reject(new Error(`dump in ${container} exited ${code}: ${errTail.trim().split('\n').pop() ?? ''}`));
      });
    });
  });
}

/** `scanDump` over a dump file, streamed line by line (dumps can be gigabytes). */
export function scanDumpFile(file: string, engine: DbEngine): Promise<{ tables: number; complete: boolean }> {
  return scanDump(createInterface({ input: createReadStream(file), crlfDelay: Infinity }), engine);
}

export interface RunStepsDeps {
  run: DockerRun;
  id: string;
  /** The image Quietus itself runs, by digest. */
  image: string;
  /** Live container name of a service (the dump runs there). */
  liveContainer: (svc: string) => string;
  dump?: typeof dumpToFile;
  /** A cancel: kills the dump client in flight (the helper copies get it through `run`). */
  signal?: AbortSignal;
  /** This Quietus's instance id, on every helper and volume (sweep.ts). */
  owner?: string;
  /** The `rehearsalSqliteHashCheck` setting (rule A): hash sqlite files before and after a copy. */
  sqliteHashCheck?: boolean;
}

/** sha256 of every sqlite file (and its -wal/-shm/-journal) under /src, sorted; a file mount hashes itself. */
const SQLITE_HASH = `if [ -f /src ]; then sha256sum /src; else find /src -type f \\( ${[...SQLITE_NAMES_FOR_HASH].map((n) => `-name ${shq(n)}`).join(' -o ')} \\) -exec sha256sum {} + | sort; fi`;

/** Rule A: hash, copy, hash. Prints `same` when no sqlite file changed during the copy. */
export function hashedCopyScript(cp: string): string {
  return `h() { ${SQLITE_HASH}; }\na=$(h) || exit 1\n${cp} || exit 1\nb=$(h) || exit 1\nif [ "$a" = "$b" ]; then echo same; else echo changed; fi`;
}

/**
 * A directory copy. A Quietus data folder's `instance-id` (one uuid line, sandbox.ts) is left out: two Quietus
 * processes with one id would claim each other's sandbox objects. Only a file of exactly that shape is dropped.
 * The keys between machines belong to one Quietus, so they stay out too: the files link/ may hold (link/identity.ts,
 * link/helper.ts), by name, beside any `quietus.db`. Anything else in that folder stays, and a `link` that is a symlink
 * is not followed. The copy fails when a key can still be reached there.
 */
const NO_LINK_KEYS = [
  'for db; do d="${db%/*}/link"',
  'if [ ! -L "$d" ]; then rm -f "$d/helper.json" "$d/helper.json.new" || exit 1',
  'if [ ! -L "$d/identity" ]; then rm -f "$d/identity/key.pem" "$d/identity/cert.pem" || exit 1; rmdir "$d/identity" 2>/dev/null; fi',
  'rmdir "$d" 2>/dev/null; fi',
  'for f in helper.json helper.json.new identity/key.pem; do if [ -e "$d/$f" ]; then echo "a key of this Quietus is still in the copy" >&2; exit 1; fi; done; done',
].join('; ');
export const DIR_COPY = [
  'cp -a /src/. /dst/',
  "if grep -qxE '[0-9a-f-]{36}' /dst/instance-id 2>/dev/null; then rm -f /dst/instance-id; fi",
  `find /dst/. -type f -name quietus.db -exec sh -c '${NO_LINK_KEYS}' _ {} +`,
].join(' && ');

/** Copies, dumps, then overlay volumes. Throws on the first failure; the caller's sweep removes what was made. */
export async function runSteps(plan: MountPlan, deps: RunStepsDeps): Promise<void> {
  const dump = deps.dump ?? dumpToFile;
  for (const step of plan.steps) {
    if (step.kind === 'copy') {
      await mkdir(step.to, { recursive: true });
      const cmd = step.isFile ? ['cp', '-a', '/src', `/dst/${path.basename(step.from)}`] : ['sh', '-c', DIR_COPY];
      const binds = [{ source: step.from, target: '/src', readonly: true }, { source: step.to, target: '/dst' }];
      if (!step.sqlite || !deps.sqliteHashCheck) {
        await deps.run(helperArgs(deps.id, deps.image, binds, cmd, deps.owner));
        continue;
      }
      // Never pauses the live container: a copy that raced a write is retried once, then stays advisory.
      const script = hashedCopyScript(step.isFile ? cmd.map(shq).join(' ') : DIR_COPY);
      let same = false;
      for (let i = 0; i < 2 && !same; i++) same = (await deps.run(helperArgs(deps.id, deps.image, binds, ['sh', '-c', script], deps.owner))).trim().endsWith('same');
      if (same) {
        plan.advisory = plan.advisory.filter((a) => a !== step.sqlite);
        plan.notes.push(`${step.svc}: ${step.target}: sqlite copied consistently`);
      }
    } else if (step.kind === 'empty') {
      // World-writable: the copy's cache server may run as any uid; the dir holds nothing but what it writes.
      await mkdir(step.to, { recursive: true });
      await chmod(step.to, 0o777);
    } else if (step.kind === 'dump') {
      // The parent stays private; the copy sees only its own bind of `dir` (bind mounts skip host parent permissions).
      await mkdir(path.dirname(step.dir), { recursive: true, mode: 0o700 });
      await mkdir(step.dir, { recursive: true, mode: 0o755 });
      await writeFile(step.loadScript, loadScript(step.engine), { mode: 0o755 });
      await chmod(step.loadScript, 0o755);
      // Bound: 90% of the free space now; the plan already refused a dump estimated over the free space.
      const fs = await statfs(step.dir);
      await dump(deps.liveContainer(step.svc), dumpCommand(step.engine), step.file, undefined, fs.bavail * fs.bsize * 0.9, deps.signal);
    } else {
      await mkdir(step.upper, { recursive: true });
      await mkdir(step.work, { recursive: true });
      await deps.run(overlayVolumeArgs(deps.id, step, deps.owner), 60_000);
    }
  }
}

/** A rehearsal id: `newRehearsalId()` is 6 random bytes in hex. */
export const ID_SHAPE = /^[0-9a-f]{12}$/;

/** The file in a run's folder that says which Quietus made it. */
export const RUN_MARKER = '.qreh';

/**
 * Empties and removes a rehearsal's scratch dir, which must be a direct child of `root` (the qreh/ folder). Overlay
 * volumes must be removed first. The helper binds `root`, not the scratch dir, and runs `find /r/<name>`: find never
 * follows a starting point that is a symlink, so a scratch dir swapped for a link after the caller's check is left
 * alone instead of followed; -xdev keeps it off any other disk mounted inside. The marker stays until the rest is gone: a
 * stop halfway leaves a folder the next sweep still knows as its own.
 */
export async function removeScratch(run: DockerRun, id: string, image: string, root: string, scratchDir: string, owner = ''): Promise<void> {
  const rel = path.relative(path.resolve(root), path.resolve(scratchDir));
  if (!path.isAbsolute(root) || !rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error(`scratch dir ${scratchDir} is not inside ${root}`);
  }
  // Only a rehearsal's own folder, whatever the caller checked (review 3 P3): never .quietus-owner or a stray name.
  if (!ID_SHAPE.test(rel)) throw new Error(`scratch dir ${scratchDir} is not a rehearsal folder (name is not a rehearsal id)`);
  await run(helperArgs(id, image, [{ source: path.resolve(root), target: '/r' }], ['find', `/r/${rel}`, '-xdev', '-mindepth', '1', '!', '-path', `/r/${rel}/${RUN_MARKER}`, '-delete'], owner));
  await rm(path.join(scratchDir, RUN_MARKER), { force: true });
  await rmdir(scratchDir);
}
