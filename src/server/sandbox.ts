import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProviderEntry, QueueItem, QuietusSettings, StackRecord } from '../shared/types.js';
import { buildAgentInstructions, instructionFilenameForProvider } from './context-pack.js';
import { PROXY_PORT } from './rehearsal/proxy.js';
import { redactSecrets } from './redact.js';

const execFileAsync = promisify(execFile);

export type Exec = (
  file: string,
  args: string[],
  opts?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;
const defaultExec: Exec = async (file, args, opts) => {
  const { stdout, stderr } = await execFileAsync(file, args, { encoding: 'utf8', ...opts });
  return { stdout, stderr };
};

/** The hostname the sandbox uses for Quietus's API (index.ts builds the API URL with it). */
export const SANDBOX_API_ALIAS = 'quietus-api';
const PROXY_ALIAS = 'quietus-proxy';
export const SANDBOX_TIMEOUT_MS = 600_000;
/** Names the one network the proxy goes out on when Quietus is on more than one. */
export const EGRESS_NETWORK_ENV = 'QUIETUS_SANDBOX_EGRESS_NETWORK';

/**
 * The only hosts the sandbox's proxy lets through, matched exactly (no subdomains). D4: the model host, plus
 * the one host each login mode needs to refresh its token. Each is the CLI's documented endpoint; none was
 * checked against a real model run (no paid model in tests), so a missing host shows as a proxy refusal in
 * the sandbox's output. Any provider allowlist still lets an agent send data to the provider under an API
 * key of its own choosing (README, Agent network).
 */
export const PROVIDER_HOSTS: Record<ProviderEntry['provider'], readonly string[]> = {
  // api.anthropic.com: the model API. console.anthropic.com: OAuth token refresh (oauth-mount).
  // Telemetry hosts are left out; CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 turns those calls off.
  claude: ['api.anthropic.com', 'console.anthropic.com'],
  // api.openai.com: the model API (api key). auth.openai.com: token refresh. chatgpt.com: the model API when
  // Codex is signed in with a ChatGPT account (its backend-api).
  codex: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
  // generativelanguage: the model API (api key). cloudcode-pa: the model API under a Google login.
  // oauth2: token refresh. www.googleapis.com is left out: it also serves the Cloud Storage upload API.
  agy: ['generativelanguage.googleapis.com', 'cloudcode-pa.googleapis.com', 'oauth2.googleapis.com'],
};

/** The login file each CLI rewrites when it refreshes its token: the only file copied back after a run. */
const TOKEN_FILE: Record<ProviderEntry['provider'], string> = {
  claude: '.credentials.json',
  codex: 'auth.json',
  agy: 'oauth_creds.json',
};
/**
 * The uid the sandbox runs as: the `agent` user of Dockerfile.agent. Passed as --user so an image with no USER line
 * never runs the agent as root, and the login copy is handed to this uid: Quietus itself runs as root (its image has
 * no USER), so a 0700 copy it made would be unreadable to the agent otherwise.
 */
export const SANDBOX_UID = 1000;
const AUTH_TARGET: Record<ProviderEntry['provider'], string> = {
  claude: '/home/agent/.claude',
  codex: '/home/agent/.codex',
  agy: '/home/agent/.gemini',
};

/** Docker access for the sandbox functions; tests pass a recorder. */
export interface SandboxDeps {
  exec?: Exec;
  /** Quietus's own container (default QUIETUS_SELF_CONTAINER, else the hostname). */
  selfRef?: string;
}

export interface SandboxRunResult {
  ok: boolean;
  /** A failed run's plain sentence for the queue row and the alert; `stderr` holds the raw text (R28). */
  reason?: string;
  /** Quietus's own notes on the run (a refreshed login that could not be saved), for the work log summary. */
  notes?: string[];
  providerId: string;
  sessionId: string;
  stdout: string;
  stderr: string;
  providerError: boolean;
}


export interface SelfContainer {
  id: string;
  image: string;
  /** Host path of Quietus's data folder: the source of the mount at dataDir. */
  hostDataDir: string;
  /** Quietus's bind mounts, host path → path inside Quietus. */
  mounts: { source: string; destination: string }[];
  /** The network the proxy goes out on. */
  network: string;
}

/**
 * Reads Quietus's own container out of `docker container inspect` output. The sandbox's /work is a folder
 * under the data dir, and the Docker daemon needs its host path, so it comes from the real mount, never a
 * setting that can drift. Throws a plain sentence when it cannot be found.
 */
export function selfFromInspect(inspectJson: string, dataDir: string, egressNetwork = process.env[EGRESS_NETWORK_ENV]): SelfContainer {
  let c:
    | {
        Id?: string;
        Image?: string;
        Mounts?: { Source?: string; Destination?: string }[];
        NetworkSettings?: { Networks?: Record<string, { Gateway?: string }> };
      }
    | undefined;
  try {
    c = (JSON.parse(inspectJson) as (typeof c)[])[0];
  } catch {
    throw new Error('docker inspect of Quietus\'s own container did not return JSON');
  }
  if (!c?.Id || !c.Image) throw new Error('docker inspect of Quietus\'s own container has no id or image');
  const mounts = (c.Mounts ?? [])
    .filter((m): m is { Source: string; Destination: string } => !!m.Source && !!m.Destination)
    .map((m) => ({ source: m.Source, destination: path.posix.normalize(m.Destination) }));
  const mount = mounts.find((m) => m.destination === dataDir);
  if (!mount) {
    throw new Error(`Quietus's data folder ${dataDir} is not mounted from the host, so the sandbox's work folder has no host path`);
  }
  const networks = c.NetworkSettings?.Networks ?? {};
  let network: string | undefined;
  if (egressNetwork) {
    if (!(egressNetwork in networks)) throw new Error(`${EGRESS_NETWORK_ENV}=${egressNetwork}, but Quietus is not on that network`);
    network = egressNetwork;
  } else {
    // Only a network with a gateway gets out. Never pick one silently among several: one of them may be a
    // shared reverse-proxy network the operator does not want the proxy on.
    const out = Object.keys(networks).filter((n) => n !== 'host' && n !== 'none' && networks[n]?.Gateway);
    if (out.length > 1) {
      throw new Error(`Quietus is on several networks (${out.join(', ')}); set ${EGRESS_NETWORK_ENV} to the one the sandbox's proxy may use`);
    }
    network = out[0];
  }
  if (!network) throw new Error('Quietus is not on a bridge network with a gateway, so the sandbox\'s proxy has no way out');
  return { id: c.Id, image: c.Image, hostDataDir: mount.source, mounts, network };
}

/** Where a host path is inside Quietus, through its bind mounts (longest match), or null. */
export function insidePath(hostPath: string, mounts: SelfContainer['mounts']): string | null {
  const p = path.posix.normalize(hostPath);
  const m = mounts
    .filter((x) => p === x.source || p.startsWith(`${x.source.replace(/\/$/, '')}/`))
    .sort((a, b) => b.source.length - a.source.length)[0];
  return m ? path.posix.join(m.destination, path.posix.relative(m.source, p)) : null;
}

/** Quietus's data folder, as the sandbox code sees it. */
export const sandboxDataDir = (): string => path.resolve(process.env.QUIETUS_DATA_DIR || './data');

/**
 * A stable id for this Quietus, kept in its data folder. Sandbox objects carry it as their owner label; the
 * container Id would change on every Quietus update, and a crashed run's leftovers would never match again.
 */
export function instanceId(dataDir: string): string {
  const file = path.join(dataDir, 'instance-id');
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/.test(id)) return id;
  } catch {
    // first run
  }
  const id = crypto.randomUUID();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, `${id}\n`);
  return id;
}

/**
 * The owner label every helper container (restore, measure, archive, resolve) carries, so the startup cleanup of one
 * Quietus never removes the running helper of another on the same host.
 */
export const HELPER_OWNER_LABEL = 'quietus.helper.owner';
export const helperOwnerLabel = (): string => `${HELPER_OWNER_LABEL}=${instanceId(sandboxDataDir())}`;

/** A failed command's text without its command line (execFile's message repeats every argument). */
function errText(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; code?: number | string; killed?: boolean; signal?: string };
  const out = `${e.stderr ?? ''}\n${e.stdout ?? ''}`.trim();
  if (e.killed || e.signal) return `${out}\nstopped by ${e.signal ?? 'a signal'} (time limit ${SANDBOX_TIMEOUT_MS / 1000} s)`.trim();
  return out || `docker exited with code ${e.code ?? '?'}`;
}

/** The largest login file copied into a sandbox; a login is a few KB, a bigger file is something else (C02 fix round, P3). */
export const CREDENTIAL_MAX_BYTES = 1024 * 1024;

/**
 * Copies the login folder's top-level files for one run (no subfolders: those hold history, not logins). A symlinked
 * file is copied as a regular file with its target's content, only when the target resolves inside the login
 * folder's real path (a link must not pull an arbitrary host file into the sandbox). A file over
 * CREDENTIAL_MAX_BYTES is skipped. Returns a note for each file it refused.
 */
export function copyCredentials(fromDir: string, toDir: string): string[] {
  fs.mkdirSync(toDir, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(fromDir);
  const notes: string[] = [];
  const copy = (from: string, name: string) => {
    const size = fs.statSync(from).size;
    if (size > CREDENTIAL_MAX_BYTES) {
      notes.push(`the login file ${name} is ${size} bytes, over the ${CREDENTIAL_MAX_BYTES}-byte limit for a login, so it was not copied into the sandbox`);
      return;
    }
    fs.copyFileSync(from, path.join(toDir, name));
  };
  for (const ent of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const src = path.join(fromDir, ent.name);
    if (ent.isFile()) {
      copy(src, ent.name);
      continue;
    }
    if (!ent.isSymbolicLink()) continue;
    let real = '';
    try {
      real = fs.realpathSync(src);
    } catch {
      real = ''; // a broken link
    }
    if (!real.startsWith(`${root}${path.sep}`) || !fs.statSync(real).isFile()) {
      notes.push(`the login file ${ent.name} is a symlink to something outside the login folder (or not a file), so it was not copied into the sandbox`);
      continue;
    }
    copy(real, ent.name); // from the resolved path: the link cannot be swapped in between
  }
  return notes;
}

/** Gives the login copy to the sandbox's uid (it stays 0700/0600); a Quietus that may not do so says why. */
function handToSandboxUser(paths: string[]): void {
  for (const p of paths) {
    try {
      fs.chownSync(p, SANDBOX_UID, -1);
    } catch (err) {
      throw new Error(
        `the login copy could not be handed to the sandbox's user (uid ${SANDBOX_UID}): Quietus runs as uid ${process.getuid?.() ?? '?'}, which is neither root nor ${SANDBOX_UID} (${(err as NodeJS.ErrnoException).code ?? String(err)})`,
      );
    }
  }
}

/**
 * Copies a refreshed token back to the real folder, only when it is a plain file (not a symlink) that still
 * parses as JSON. Written to <original>.tmp and renamed, so a crash never leaves a half-written login.
 * Returns a sentence for the run's work log when the write fails, else null.
 */
function copyTokenBack(copy: string, original: string): string | null {
  let text: string;
  try {
    const st = fs.lstatSync(copy);
    if (!st.isFile() || st.size > 1_000_000) return null;
    text = fs.readFileSync(copy, 'utf8');
    JSON.parse(text);
    // Unchanged first (readFileSync follows a link): nothing was refreshed, so there is nothing to report.
    if (fs.existsSync(original) && fs.readFileSync(original, 'utf8') === text) return null;
    // A symlinked original is never replaced by a regular file (that would cut the link the operator set up).
    if (fs.lstatSync(original, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return `the agent's refreshed login token was not saved: ${original} is a symlink, and Quietus does not replace one; the next run may need a fresh login`;
    }
  } catch {
    return null; // missing, unreadable or not JSON: the original stays as it was
  }
  const tmp = `${original}.tmp`;
  try {
    // The original keeps its owner and mode: Quietus runs as root, and a root-owned 0600 login would lock the
    // operator's own CLI on the host out of it. A planted .tmp (symlink or file) is removed, and 'wx' never follows one.
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(original);
    } catch {
      st = null; // no original yet: the new file stays Quietus's, 0600
    }
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    if (st) {
      fs.chownSync(tmp, st.uid, st.gid);
      fs.chmodSync(tmp, st.mode & 0o777);
    }
    fs.renameSync(tmp, original);
    return null;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    return `the agent's refreshed login token could not be saved to ${original} (${(err as NodeJS.ErrnoException).code ?? String(err)}); the next run may need a fresh login`;
  }
}

/**
 * Runs a single headless CLI agent invocation inside an ephemeral sibling container
 * with NO /var/run/docker.sock and NO host filesystem mounts: only its read-only work folder (the
 * instructions file) and, in oauth-mount mode, a per-run copy of the login files.
 *
 * Secrets (the agent token, an API key) go in through a 0600 --env-file that is deleted when the run ends,
 * never as arguments: arguments show in `ps`, and execFile repeats them in its error message.
 *
 * Network (R08): the sandbox sits alone with Quietus and an allowlist proxy on a per-run internal network
 * whose bridge has no host address (inhibit_ipv4), so it cannot reach the host, the LAN or the internet
 * directly. Only the proxy (also on Quietus's own network) gets out, to the provider's hosts. One new network per
 * run, not two: Docker's address pools run out on a host with many stacks.
 * Everything per-run is removed in `finally`, including a sandbox left running by a timeout. Every sandbox
 * container and network carries `quietus.sandbox=<job id>` and `quietus.sandbox.owner=<instance id>`.
 */
/** C05: an agent session on a rehearsal copy (agent-session.ts): no queue row, its own prompt and instructions. */
export interface RehearsalJob {
  id: string;
  prompt: string;
  instructions: string;
}

export async function runInEphemeralSandbox(
  params: {
    settings: QuietusSettings;
    provider: ProviderEntry;
    stack: StackRecord;
    item: QueueItem | RehearsalJob;
    /** Default SANDBOX_TIMEOUT_MS; an agent session passes what is left of agentMaxMinutes. */
    timeoutMs?: number;
    /** Review P1-2: aborting it stops the agent's container (a cancelled rehearsal). */
    signal?: AbortSignal;
    apiBaseUrl: string;
    agentToken: string;
    /** Called with this run's secrets (every form) once they are known, so the agent API scrubs with the same list. */
    onSecrets?: (forms: string[]) => void;
  },
  deps: SandboxDeps = {},
): Promise<SandboxRunResult> {
  const { settings, provider, stack, item, apiBaseUrl, agentToken } = params;
  const timeoutMs = params.timeoutMs ?? SANDBOX_TIMEOUT_MS;
  const exec = deps.exec ?? defaultExec;
  const selfRef = deps.selfRef ?? process.env.QUIETUS_SELF_CONTAINER ?? os.hostname();
  // A fresh --rm sandbox has no earlier session to resume (R10): every run starts its own.
  const sessionId = crypto.randomUUID();
  const providerId = `${provider.provider}/${provider.model}`;
  const failed = (reason: string, stderr = reason, stdout = '', providerError = false): SandboxRunResult => ({
    ok: false,
    reason,
    providerId,
    sessionId,
    stdout,
    stderr,
    providerError,
  });
  // Review P2: nothing ran, so this is not the agent's answer: the caller may try its next provider.
  const notStarted = (reason: string, stderr = reason): SandboxRunResult => failed(reason, stderr, '', true);

  const dataDir = sandboxDataDir();
  let self: SelfContainer;
  try {
    self = selfFromInspect((await exec('docker', ['container', 'inspect', selfRef])).stdout, dataDir);
  } catch (err) {
    const why = err instanceof Error && !('stderr' in err) ? err.message : errText(err);
    return notStarted(
      `Sandbox not started: Quietus could not find its own container "${selfRef}" (set QUIETUS_SELF_CONTAINER if its hostname is not its container name): ${why}`,
    );
  }

  // Secrets for the env file; checked before anything is created.
  const secrets: [string, string][] = [['QUIETUS_AGENT_TOKEN', agentToken]];
  if (provider.authMode === 'api-key' && provider.authPathOrEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.authPathOrEnv)) {
      return notStarted(`Sandbox not started: "${provider.authPathOrEnv}" is not an environment variable name`);
    }
    const val = process.env[provider.authPathOrEnv];
    if (val) secrets.push([provider.authPathOrEnv, val]);
  }
  if (secrets.some(([, v]) => /[\r\n]/.test(v))) return notStarted('Sandbox not started: a secret contains a line break');
  // A secret this short would scrub ordinary words out of every log, and still leak: refused, never scrubbed.
  const short = secrets.find(([, v]) => v.length < MIN_SECRET_LENGTH);
  if (short) {
    return notStarted(`Sandbox not started: the secret in ${short[0]} is shorter than ${MIN_SECRET_LENGTH} characters, too short to keep out of the logs`);
  }
  // Every form of every secret of this run; login token values are added once the login is copied.
  let forms = secretForms(secrets.map(([, v]) => v));
  params.onSecrets?.(forms);

  // Every per-run file (credential copy, work folder, env file) is created inside the try, so the finally
  // removes whatever exists even when a step before the docker run throws.
  // One object, not four lets: TypeScript does not see assignments made inside the closure below.
  const files: {
    authCopy?: { inside: string; host: string; original: string };
    claudeJsonCopy?: { inside: string; host: string };
    workDir?: string;
    envDir?: string;
  } = {};
  const notes: string[] = [];
  let res: SandboxRunResult;
  try {
    res = await (async (): Promise<SandboxRunResult> => {
      // In oauth-mount mode the original credential folder is never mounted: Quietus copies it (through its own
      // mount of the same host path) and the sandbox gets the copy.
      const runSlug = `run-${item.id.slice(0, 8)}-${Date.now().toString(36)}`;
      if (provider.authMode === 'oauth-mount' && provider.authPathOrEnv) {
        const original = insidePath(provider.authPathOrEnv, self.mounts);
        if (!original || !fs.existsSync(original)) {
          return notStarted(
            `Sandbox not started: the credential folder ${provider.authPathOrEnv} is not mounted into Quietus, so it cannot be copied for the run. Mount it into Quietus at the same path.`,
          );
        }
        files.authCopy = {
          inside: path.join(dataDir, 'sandbox-work', `${runSlug}-auth`),
          host: path.posix.join(self.hostDataDir, 'sandbox-work', `${runSlug}-auth`),
          original,
        };
        notes.push(...copyCredentials(original, files.authCopy.inside));
        if (provider.provider === 'claude') {
          const json = insidePath(path.posix.join(path.posix.dirname(provider.authPathOrEnv), '.claude.json'), self.mounts);
          if (json && fs.existsSync(json)) {
            files.claudeJsonCopy = { inside: `${files.authCopy.inside}.json`, host: `${files.authCopy.host}.json` };
            fs.copyFileSync(json, files.claudeJsonCopy.inside);
          }
        }
        forms = secretForms([...secrets.map(([, v]) => v), ...loginSecrets(path.join(files.authCopy.inside, TOKEN_FILE[provider.provider]))]);
        params.onSecrets?.(forms);
        try {
          handToSandboxUser([
            files.authCopy.inside,
            ...fs.readdirSync(files.authCopy.inside).map((f) => path.join(files.authCopy!.inside, f)),
            ...(files.claudeJsonCopy ? [files.claudeJsonCopy.inside] : []),
          ]);
        } catch (err) {
          // Another provider (an API key, or a sandbox image that needs no hand-over) may still run.
          const msg = `Sandbox not started: ${(err as Error).message}`;
          return notStarted(msg);
        }
      }

      files.workDir = path.join(dataDir, 'sandbox-work', runSlug);
      fs.mkdirSync(files.workDir, { recursive: true });
      const hostWorkDir = path.posix.join(self.hostDataDir, 'sandbox-work', runSlug);

      const instrFile = instructionFilenameForProvider(provider.provider);
      const instrPath = path.join(files.workDir, instrFile);
      fs.writeFileSync(instrPath, 'instructions' in item ? item.instructions : buildAgentInstructions(settings, stack, item, apiBaseUrl), 'utf8');

      // The env file sits outside /work, in a 0700 folder of its own; the docker client reads it, the sandbox never sees it.
      files.envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-sandbox-env-'));
      const envFile = path.join(files.envDir, 'env');
      fs.writeFileSync(envFile, secrets.map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });

      const prompt = 'prompt' in item
        ? `${item.prompt} Follow ${instrFile} strictly.`
        : `Handle Quietus queue item ${item.id} for stack "${stack.name}" (${item.kind}): ${item.summary}. Follow ${instrFile} strictly.`;
      const containerName = `quietus-sandbox-${item.id.slice(0, 8)}-${Date.now().toString(36)}`;
      const net = `${containerName}-net`;
      const proxyName = `${containerName}-proxy`;
      const label = ['--label', `quietus.sandbox=${item.id}`, '--label', `quietus.sandbox.owner=${instanceId(dataDir)}`];
      const proxyUrl = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
      const apiHost = new URL(apiBaseUrl).hostname;

      const dockerArgs: string[] = [
        'run',
        '--rm',
        '--name',
        containerName,
        ...label,
        '--network',
        net,
        '--user',
        `${SANDBOX_UID}:${SANDBOX_UID}`,
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=512',
        '--memory=2g',
        '--cpus=2',
        '-w',
        '/work',
        '-v',
        `${hostWorkDir}:/work:ro`,
        '--env-file',
        envFile,
        '-e',
        `QUIETUS_API_URL=${apiBaseUrl}`,
        ...['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].flatMap((k) => ['-e', `${k}=${proxyUrl}`]),
        ...['NO_PROXY', 'no_proxy'].flatMap((k) => ['-e', `${k}=${apiHost}`]),
      ];
      if (provider.provider === 'claude') dockerArgs.push('-e', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1');
      if (files.authCopy) dockerArgs.push('-v', `${files.authCopy.host}:${AUTH_TARGET[provider.provider]}:rw`);
      if (files.claudeJsonCopy) dockerArgs.push('-v', `${files.claudeJsonCopy.host}:/home/agent/.claude.json:rw`);

      dockerArgs.push(provider.sandboxImage);

      // Build provider-specific headless CLI invocation
      if (provider.provider === 'claude') {
        dockerArgs.push(
          'claude',
          '-p',
          prompt,
          '--session-id',
          sessionId,
          '--model',
          provider.model,
          '--max-turns',
          String(settings.maxTurnsPerAttempt),
          '--dangerously-skip-permissions',
        );
      } else if (provider.provider === 'codex') {
        dockerArgs.push('codex', 'exec', '--model', provider.model, prompt);
      } else {
        dockerArgs.push('agy', '-p', prompt);
      }

      // Undo steps, pushed before each step so a half-done one is undone too; run newest first.
      const undo: string[][] = [];
      let stage = 'creating the sandbox network';
      try {
        undo.push(['network', 'rm', net]);
        await exec('docker', ['network', 'create', '--internal', '-o', 'com.docker.network.bridge.inhibit_ipv4=true', ...label, net]);
        stage = 'connecting Quietus to the sandbox network';
        undo.push(['network', 'disconnect', '--force', net, self.id]);
        await exec('docker', ['network', 'connect', '--alias', apiHost, net, self.id]);
        stage = 'starting the allowlist proxy';
        undo.push(['rm', '-f', proxyName]);
        await exec('docker', [
          'run', '-d', '--name', proxyName, ...label, '--network', net, '--network-alias', PROXY_ALIAS,
          '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=128m',
          '--no-healthcheck', '-e', `QREH_ALLOW=${PROVIDER_HOSTS[provider.provider].join(',')}`, '-e', 'QREH_EXACT=1',
          '-e', `QREH_PORT=${PROXY_PORT}`, self.image, 'node', 'dist/server/rehearsal/proxy.js',
        ]);
        stage = 'connecting the proxy to Quietus\'s network';
        await exec('docker', ['network', 'connect', self.network, proxyName]);
      } catch (err) {
        await undoAll(exec, undo);
        return notStarted(`Sandbox could not start: Docker refused ${stage}`, errText(err));
      }

      try {
        undo.push(['rm', '-f', containerName]);
        const { stdout, stderr } = await exec('docker', dockerArgs, {
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return { ok: true, providerId, sessionId, stdout, stderr, providerError: false };
      } catch (err) {
        const e = err as { stdout?: string; killed?: boolean; signal?: string; code?: number | string };
        const text = errText(err);
        // Review P1-2: the owner cancelled. Not a provider error (no next provider); the finally removes the container.
        if (params.signal?.aborted) return failed('The agent was stopped: the rehearsal was cancelled', text || 'cancelled', e.stdout ?? '');
        const providerError = !!e.killed || /429|rate.?limit|quota|timeout|ETIMEDOUT|ECONNREFUSED|overloaded|Unable to find image/i.test(text);
        // docker run exits 125 when Docker itself refused; any other code is the agent's own exit.
        const reason = e.killed || e.signal
          ? `The agent was stopped at its time limit (${Math.round(timeoutMs / 1000)} s)`
          : e.code === 125
            ? 'Sandbox could not start: Docker refused the request'
            : `The agent exited with an error (code ${e.code ?? '?'})`;
        return failed(reason, text || 'Sandbox execution failed with empty output', e.stdout ?? '', providerError);
      } finally {
        // A timeout kills the docker client, not the container: `rm -f` stops it.
        await undoAll(exec, undo);
      }
    })();
  } catch (err) {
    res = notStarted('Sandbox could not start', err instanceof Error ? err.message : String(err));
  } finally {
    if (files.envDir) fs.rmSync(files.envDir, { recursive: true, force: true });
    if (files.workDir) fs.rmSync(files.workDir, { recursive: true, force: true });
    if (files.authCopy) {
      const note = copyTokenBack(path.join(files.authCopy.inside, TOKEN_FILE[provider.provider]), path.join(files.authCopy.original, TOKEN_FILE[provider.provider]));
      if (note) notes.push(note);
      fs.rmSync(files.authCopy.inside, { recursive: true, force: true });
    }
    if (files.claudeJsonCopy) fs.rmSync(files.claudeJsonCopy.inside, { force: true });
  }
  if (notes.length) res.stdout = `${res.stdout}\n${notes.map((n) => `[quietus] ${n}`).join('\n')}`;
  // The agent's own output can hold a secret (a prompt-injected agent runs `env`): it never leaves this function.
  return {
    ...res,
    stdout: scrubText(res.stdout, forms),
    stderr: scrubText(res.stderr, forms),
    ...(res.reason ? { reason: scrubText(res.reason, forms) } : {}),
    ...(notes.length ? { notes: notes.map((n) => scrubText(n, forms)) } : {}),
  };
}

const MIN_SECRET_LENGTH = 8;
/** Login token values worth scrubbing: shorter strings are expiry dates, scopes and plan names. */
const MIN_LOGIN_VALUE_LENGTH = 16;

/** Each secret as written, base64-encoded and URL-encoded, longest first (so a longer form is replaced whole). */
export function secretForms(values: string[]): string[] {
  const out = new Set<string>();
  for (const v of values) {
    if (!v) continue;
    out.add(v);
    out.add(Buffer.from(v).toString('base64'));
    out.add(encodeURIComponent(v));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Replaces every form of every secret of a run with [redacted], then any NAME=secret (R28). The one scrub for all
 * text that leaves a run.
 */
export function scrubText(text: string, forms: string[]): string {
  return redactSecrets(forms.reduce((acc, v) => acc.split(v).join('[redacted]'), text));
}

/** Every string value of 16+ characters in a login token file (tokens, refresh tokens); [] when unreadable. */
function loginSecrets(file: string): string[] {
  const found: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v.length >= MIN_LOGIN_VALUE_LENGTH) found.push(v);
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) walk(x);
    }
  };
  try {
    walk(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    // no token file, or not JSON: nothing to add
  }
  return found;
}

/**
 * Removes sandbox containers (sandbox and proxy) and networks carrying a label: a cancelled job's
 * (`quietus.sandbox=<job id>`) or, at boot, every leftover of this Quietus (`quietus.sandbox.owner=<id>`).
 * Quietus leaves each network first; a network still in use by a live run fails and that run's own cleanup removes it.
 */
export async function removeSandboxObjects(label: string, deps: SandboxDeps = {}): Promise<string[]> {
  const exec = deps.exec ?? defaultExec;
  const selfRef = deps.selfRef ?? process.env.QUIETUS_SELF_CONTAINER ?? os.hostname();
  const list = async (args: string[]) =>
    (await exec('docker', [...args, '--filter', `label=${label}`]).catch(() => ({ stdout: '' }))).stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  const removed: string[] = [];
  for (const name of await list(['ps', '-a', '--format', '{{.Names}}'])) {
    await exec('docker', ['rm', '-f', name]).then(() => removed.push(name), () => undefined);
  }
  for (const net of await list(['network', 'ls', '--format', '{{.Name}}'])) {
    await exec('docker', ['network', 'disconnect', '--force', net, selfRef]).catch(() => undefined);
    await exec('docker', ['network', 'rm', net]).then(() => removed.push(net), () => undefined);
  }
  return removed;
}

/**
 * At boot, before any job runs: removes per-run files a crash left behind, the work folders and login copies
 * under sandbox-work/ and the env-file folders in the temp folder (they hold the job token and API key).
 */
export function removeStaleRunFiles(): string[] {
  const removed: string[] = [];
  const sweep = (dir: string, prefix: string) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return; // no such folder yet
    }
    for (const n of names.filter((x) => x.startsWith(prefix))) {
      // One folder that cannot go (busy, wrong owner) must not stop Quietus starting.
      try {
        fs.rmSync(path.join(dir, n), { recursive: true, force: true });
        removed.push(path.join(dir, n));
      } catch (err) {
        console.warn(`[quietus] boot sweep: could not remove ${path.join(dir, n)} (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
      }
    }
  };
  sweep(path.join(sandboxDataDir(), 'sandbox-work'), 'run-');
  sweep(os.tmpdir(), 'quietus-sandbox-env-');
  return removed;
}

async function undoAll(exec: Exec, undo: string[][]): Promise<void> {
  for (const args of undo.reverse()) {
    await exec('docker', args).catch(() => undefined);
  }
  undo.length = 0;
}
