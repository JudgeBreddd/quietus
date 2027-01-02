import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ComposeNotStartedError, type ComposeTarget, composePlan } from '../../src/server/compose-args.js';
import { type DockerApi, measureMountSh, parseMountMeasure, type StackLocks, UNLOCKED_FOR_TESTS, upUnderStackLock } from '../../src/server/docker.js';

/**
 * The test sandbox has no zstd, but folder backups are `tar --zstd` (the Quietus image has it). When zstd is missing, a
 * stand-in goes first on PATH for the whole test process: gzip under the zstd name, the same both ways, with zstd's
 * `-d`, `-o <file>`, `--rm` and a file argument. Here, not in its own file: the e2e image may import only built-ins.
 * ponytail: the archives it writes are gzip, so a test must never check zstd's magic bytes.
 */
function shimZstd(): void {
  try {
    execFileSync('sh', ['-c', 'command -v zstd'], { stdio: 'ignore' });
    return;
  } catch {
    // no zstd: put the stand-in first on PATH
  }
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-zstd-shim-'));
  fs.writeFileSync(
    path.join(bin, 'zstd'),
    [
      '#!/bin/sh',
      'd=; out=; in=; rm=',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -o) out=$2; shift ;;',
      '    --rm) rm=1 ;;',
      '    -d*|--decompress) d=1 ;;',
      '    -*) ;;',
      '    *) in=$1 ;;',
      '  esac',
      '  shift',
      'done',
      'if [ -n "$d" ]; then set -- gzip -dc; else set -- gzip -c; fi',
      'if [ -n "$in" ]; then exec < "$in"; fi',
      'if [ -n "$out" ]; then "$@" > "$out" || exit $?; else "$@" || exit $?; fi',
      'if [ -n "$rm" ] && [ -n "$in" ]; then rm -f "$in"; fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
}
shimZstd();

/** The stack's .env as Compose reads it: later lines win, quotes stripped, ` # comment` dropped. */
function readDotEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2]!.trim();
    const quoted = /^(["'])(.*?)\1/.exec(raw);
    env[m[1]!] = quoted ? quoted[2]! : raw.replace(/\s+#.*$/, '');
  }
  return env;
}

/**
 * A stand-in for `docker compose config`'s images: every file of the target (later files win, as overrides do),
 * `$VAR`, `${VAR}`, `${VAR:-d}`, `${VAR-d}` and `${VAR:?msg}` from the process env first, then the .env. Throws
 * ComposeNotStartedError like the real client's preflight.
 * Tests that share a tag variable between services must write block-style compose: the line reader below skips flow
 * style (`{ image: x }`) and never resolves `extends`, so such a service would silently not be seen moving.
 */
export function resolveComposeImages(target: ComposeTarget): Record<string, string> {
  const plan = composePlan(target);
  const env = { ...readDotEnv(path.join(plan.projectDir, '.env')), ...process.env };
  const sub = (s: string) =>
    s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*)|(:?\?)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, braced?: string, defOp?: string, def?: string, errOp?: string, msg?: string, bare?: string) => {
      const name = (braced ?? bare)!;
      const v = env[name];
      const unset = v === undefined || ((defOp ?? errOp)?.startsWith(':') === true && v === '');
      if (unset && errOp) throw new ComposeNotStartedError(`required variable ${name} is missing a value: ${msg ?? ''}`);
      if (unset && defOp) return def ?? '';
      return v ?? '';
    });
  const images: Record<string, string> = {};
  const files = plan.args.flatMap((a, i) => (plan.args[i - 1] === '-f' ? [a] : []));
  for (const file of files) for (const [name, image] of Object.entries(blockServiceImages(fs.readFileSync(file, 'utf8')))) images[name] = sub(image);
  return images;
}

/**
 * `services.<name>.image` of a block-style compose file, read line by line.
 * ponytail: block YAML with 2-space service keys only (what the tests write); no flow maps, anchors or multi-line
 * scalars. Not the `yaml` package because the e2e image's fake-docker.mjs may import only node built-ins and src.
 */
function blockServiceImages(text: string): Record<string, string> {
  const images: Record<string, string> = {};
  let inServices = false;
  let service: string | null = null;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inServices = /^services:\s*$/.test(line);
      service = null;
      continue;
    }
    if (!inServices) continue;
    const key = /^ {2}([\w.-]+):\s*$/.exec(line);
    if (key) {
      service = key[1]!;
      continue;
    }
    const img = /^ {4}image:\s*(.*?)\s*$/.exec(line);
    if (service && img) images[service] = img[1]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return images;
}

const execFileAsync = promisify(execFile);

/** Every method; `upGate` is a hook the updater installs, not a Docker call. */
type Method = Exclude<keyof DockerApi, 'upGate'>;
type Fn<K extends Method> = (...args: Parameters<DockerApi[K]>) => ReturnType<DockerApi[K]>;

/**
 * A strict Docker client that touches nothing. Every method of the real client must be listed here, so adding one to
 * `DockerClient` breaks the build until this fake knows it. A method not given in `overrides` throws
 * `unexpected docker call: <name>`, so `new FakeDocker()` means "this test must not touch Docker". Each call
 * (thrown or not) is recorded in `calls`.
 */
export class FakeDocker implements DockerApi {
  readonly calls: Array<{ method: Method; args: unknown[] }> = [];

  constructor(private readonly overrides: Partial<DockerApi> = {}) {}

  /** Names of the methods called, in order. */
  called(): Method[] {
    return this.calls.map((c) => c.method);
  }

  private run<K extends Method>(method: K, args: Parameters<DockerApi[K]>): ReturnType<DockerApi[K]> {
    this.calls.push({ method, args });
    const fn = this.overrides[method];
    if (!fn) throw new Error(`unexpected docker call: ${method}`);
    // ponytail: TypeScript cannot narrow `overrides[K]` to its own K's signature; the Partial<DockerApi> type above is the check.
    return (fn as Fn<K>)(...args);
  }

  ping: DockerApi['ping'] = (...a) => this.run('ping', a);
  listContainers: DockerApi['listContainers'] = (...a) => this.run('listContainers', a);
  listVolumes: DockerApi['listVolumes'] = (...a) => this.run('listVolumes', a);
  listOrphanVolumes: DockerApi['listOrphanVolumes'] = (...a) => this.run('listOrphanVolumes', a);
  removeVolume: DockerApi['removeVolume'] = (...a) => this.run('removeVolume', a);
  listNetworks: DockerApi['listNetworks'] = (...a) => this.run('listNetworks', a);
  inspectContainer: DockerApi['inspectContainer'] = (...a) => this.run('inspectContainer', a);
  getContainerLogs: DockerApi['getContainerLogs'] = (...a) => this.run('getContainerLogs', a);
  selfImage: DockerApi['selfImage'] = (...a) => this.run('selfImage', a);
  /** Without an override: null, Quietus on the host (every path it sees is the host's), as the tests' temp folders are. */
  selfView: DockerApi['selfView'] = (...a) => {
    if (this.overrides.selfView) return this.run('selfView', a);
    this.calls.push({ method: 'selfView', args: a });
    return Promise.resolve(null);
  };
  /** The host check (C05 round 5 P2-2); a test that reaches it without an override fails, as any unanswered call does. */
  resolveOnHost: DockerApi['resolveOnHost'] = (...a) => this.run('resolveOnHost', a);
  /** What a helper knows of its own container; a test that reaches them says so. */
  ownPlace: DockerApi['ownPlace'] = (...a) => this.run('ownPlace', a);
  ownHelper: DockerApi['ownHelper'] = (...a) => this.run('ownHelper', a);
  inspectWhole: DockerApi['inspectWhole'] = (...a) => this.run('inspectWhole', a);
  inspectImage: DockerApi['inspectImage'] = (...a) => this.run('inspectImage', a);
  createContainer: DockerApi['createContainer'] = (...a) => this.run('createContainer', a);
  startOwnRemoval: DockerApi['startOwnRemoval'] = (...a) => this.run('startOwnRemoval', a);
  /** Without an override: null, the daemon did not say (only a read-only `/` is then let past the restore's neighbour check). */
  dockerRootDir: DockerApi['dockerRootDir'] = (...a) => {
    if (this.overrides.dockerRootDir) return this.run('dockerRootDir', a);
    this.calls.push({ method: 'dockerRootDir', args: a });
    return Promise.resolve(null);
  };
  /** Wiring, not a Docker call: createApp sets it on every fake. Kept so a test can ask the check what it answers. */
  holdCheck: ((stackName: string) => string | null) | null = null;
  setHoldCheck: DockerApi['setHoldCheck'] = (fn) => {
    this.holdCheck = fn;
  };
  /** Without an override: every container has restart policy `no` (nothing to pin or give back). */
  finishedAt: DockerApi['finishedAt'] = (...a) => {
    if (this.overrides.finishedAt) return this.run('finishedAt', a);
    this.calls.push({ method: 'finishedAt', args: a });
    return Promise.resolve(null);
  };
  restartPolicy: DockerApi['restartPolicy'] = (...a) => {
    if (this.overrides.restartPolicy) return this.run('restartPolicy', a);
    this.calls.push({ method: 'restartPolicy', args: a });
    return Promise.resolve('no');
  };
  setRestartPolicy: DockerApi['setRestartPolicy'] = (...a) => this.run('setRestartPolicy', a);
  /** Without an override: the containers `listContainers` gives (hidden ones too) whose stack is the project. */
  composeProjectMembers: DockerApi['composeProjectMembers'] = (...a) => {
    if (this.overrides.composeProjectMembers) return this.run('composeProjectMembers', a);
    this.calls.push({ method: 'composeProjectMembers', args: a });
    return this.listContainers({ includeHidden: true }).then((all) => all.filter((c) => c.stackName === a[0]).map((c) => ({ name: c.name, state: c.state })));
  };
  /** Without an override: the mount's host folder as the tests' temp folders are (Quietus on the host sees it). */
  measureMount: DockerApi['measureMount'] = (...a) => {
    if (this.overrides.measureMount) return this.run('measureMount', a);
    this.calls.push({ method: 'measureMount', args: a });
    return Promise.resolve().then(() => {
      // R07 round 3: the restore's check for a mount inside the folder. Round 4 P3-4: the real script over this host's
      // /proc/self/mountinfo (the tests' temp folders hold no mount), as the host fallback runs it.
      if (a[2]?.nestedOnly) {
        return execFileAsync('sh', ['-c', measureMountSh(true), 'sh', a[0].source]).then(({ stdout }) => parseMountMeasure(stdout, a[0].source));
      }
      const st = fs.statSync(a[0].source);
      if (!st.isDirectory()) return { kind: st.isFile() ? ('file' as const) : ('other' as const), bytes: st.size, empty: false };
      const size = (p: string): number => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0) : fs.statSync(p).size);
      return { kind: 'dir' as const, bytes: size(a[0].source), empty: fs.readdirSync(a[0].source).length === 0 };
    });
  };
  /** Without an override: the mount's host folder as the reader archives it (`./` entries, one file system), zstd. */
  archiveMount: DockerApi['archiveMount'] = (...a) => {
    if (this.overrides.archiveMount) return this.run('archiveMount', a);
    this.calls.push({ method: 'archiveMount', args: a });
    const [mount, out] = a;
    return execFileAsync('tar', ['--zstd', '-cf', out, '-C', mount.source, '--one-file-system', '.']).then(() => undefined);
  };
  /** Without an override: what `execInContainer` returns for the command, through zstd into the file. */
  execToFile: DockerApi['execToFile'] = async (...a) => {
    if (this.overrides.execToFile) return this.run('execToFile', a);
    const [name, cmd, out, timeoutMs] = a;
    const { stdout } = await this.execInContainer(name, cmd, timeoutMs);
    execFileSync('zstd', ['-q', '-f', '-o', out], { input: stdout });
  };
  /** Without an override: no digests (a locally built image). */
  imageRepoDigests: DockerApi['imageRepoDigests'] = (...a) => {
    if (this.overrides.imageRepoDigests) return this.run('imageRepoDigests', a);
    this.calls.push({ method: 'imageRepoDigests', args: a });
    return Promise.resolve([]);
  };
  /** Without an override: the image states no version. */
  imageVersion: DockerApi['imageVersion'] = (...a) => {
    if (this.overrides.imageVersion) return this.run('imageVersion', a);
    this.calls.push({ method: 'imageVersion', args: a });
    return Promise.resolve(null);
  };
  /** Without an override: nothing listens, so an update waits for no port. */
  listeningPorts: DockerApi['listeningPorts'] = (...a) => {
    if (this.overrides.listeningPorts) return this.run('listeningPorts', a);
    this.calls.push({ method: 'listeningPorts', args: a });
    return Promise.resolve([]);
  };
  removeRestoreHelpers: DockerApi['removeRestoreHelpers'] = (...a) => this.run('removeRestoreHelpers', a);
  restartContainer: DockerApi['restartContainer'] = (...a) => this.run('restartContainer', a);
  /** Rejects what `docker pull` rejects as "invalid reference format" (a variable, a brace, whitespace) before any override. */
  pullImage: DockerApi['pullImage'] = (...a) => {
    if (/[\s${}]/.test(a[0])) {
      this.calls.push({ method: 'pullImage', args: a });
      return Promise.reject(new Error(`invalid reference format: ${a[0]}`));
    }
    return this.run('pullImage', a);
  };
  /** Without an override: Compose's interpolation from the process env and the stack's .env (see resolveComposeImages). */
  composeServiceImages: DockerApi['composeServiceImages'] = (...a) => {
    if (this.overrides.composeServiceImages) return this.run('composeServiceImages', a);
    this.calls.push({ method: 'composeServiceImages', args: a });
    return Promise.resolve().then(() => resolveComposeImages(a[0]));
  };
  /** As the real client: asked before composeUp and composeCleanOrphans; a refusal means the up is never called. */
  upGate: DockerApi['upGate'] = null;
  /**
   * Wiring, not a Docker call: createApp sets the routes' stack locks; composeUp and composeCleanOrphans run under them
   * as the real client's do. Unwired, they refuse (C01-ui final); a test with no createApp opts out with UNLOCKED_FOR_TESTS.
   */
  stackLocks: StackLocks = null;
  setStackLocks: DockerApi['setStackLocks'] = (locks) => {
    this.stackLocks = locks;
  };
  composeUp: DockerApi['composeUp'] = async (...a) =>
    upUnderStackLock(this.stackLocks, a[0].stackName, async () => {
      await this.upGate?.(a[0], a[1]);
      return this.run('composeUp', a);
    });
  imageId: DockerApi['imageId'] = (...a) => this.run('imageId', a);
  tagImage: DockerApi['tagImage'] = (...a) => this.run('tagImage', a);
  composeDown: DockerApi['composeDown'] = (...a) => this.run('composeDown', a);
  composePull: DockerApi['composePull'] = (...a) => this.run('composePull', a);
  composeRestart: DockerApi['composeRestart'] = (...a) => this.run('composeRestart', a);
  composeStop: DockerApi['composeStop'] = (...a) => this.run('composeStop', a);
  composePurge: DockerApi['composePurge'] = (...a) => this.run('composePurge', a);
  composeCleanOrphans: DockerApi['composeCleanOrphans'] = async (...a) =>
    upUnderStackLock(this.stackLocks, a[0].stackName, async () => {
      await this.upGate?.(a[0]);
      return this.run('composeCleanOrphans', a);
    });
  listImages: DockerApi['listImages'] = (...a) => this.run('listImages', a);
  listImageUsage: DockerApi['listImageUsage'] = (...a) => this.run('listImageUsage', a);
  removeImage: DockerApi['removeImage'] = (...a) => this.run('removeImage', a);
  pruneDanglingImages: DockerApi['pruneDanglingImages'] = (...a) => this.run('pruneDanglingImages', a);
  containerLifecycle: DockerApi['containerLifecycle'] = (...a) => this.run('containerLifecycle', a);
  collectStatsSnapshot: DockerApi['collectStatsSnapshot'] = (...a) => this.run('collectStatsSnapshot', a);
  composeConfigValidate: DockerApi['composeConfigValidate'] = (...a) => this.run('composeConfigValidate', a);
  execInContainer: DockerApi['execInContainer'] = (...a) => this.run('execInContainer', a);
  subscribeEvents: DockerApi['subscribeEvents'] = (...a) => this.run('subscribeEvents', a);
  checkOwnStacksMount: DockerApi['checkOwnStacksMount'] = (...a) => this.run('checkOwnStacksMount', a);
  checkProtectedConfigs: DockerApi['checkProtectedConfigs'] = (...a) => this.run('checkProtectedConfigs', a);
  serviceShape: DockerApi['serviceShape'] = (...a) => this.run('serviceShape', a);
}

/** A FakeDocker with the stack lock explicitly off (C01-ui final): for a test that drives composeUp without createApp's locks. */
export class UnlockedFakeDocker extends FakeDocker {
  override stackLocks: StackLocks = UNLOCKED_FOR_TESTS;
}
