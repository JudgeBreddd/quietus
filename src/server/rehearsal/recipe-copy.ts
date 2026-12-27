/**
 * Recipe file steps on a rehearsal copy (spec-phase-13 § a7 step 5). An `edit-config-line` names a file of the live
 * stack folder; on the copy it is edited where the copy holds that file: in a copied mount (scratch/mounts/...) or
 * through the overlay volume (the edit lands in the overlay's upper dir; live is the lower dir and is never written).
 * The copies are root-owned, so a helper reads and writes them; it sees only the one mount at /d, and refuses any
 * path that resolves outside it (a symlink in the copy pointing at the host).
 */
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { resolveJailedStackFile } from '../compose.js';
import { type Bind, type DockerRun, helperArgs } from './helper.js';
import type { MountStep } from './mounts.js';
import type { ReplayDeps } from './recipe.js';

/** $1 the mount root, $2 the file: prints it only when it resolves to a file inside the root. */
export const READ_IN_COPY = 'f=$(realpath -e -- "$2") || exit 3; case "$f" in "$1"/*) exec cat -- "$f";; *) echo "$2 leaves the copy" >&2; exit 4;; esac';
/** $1 the mount root, $2 the file, $3 the new content: written in place (owner and mode kept) only inside the root. */
export const WRITE_IN_COPY = 'f=$(realpath -e -- "$2") || exit 3; case "$f" in "$1"/*) cat -- "$3" > "$f";; *) echo "$2 leaves the copy" >&2; exit 4;; esac';

export interface CopyTarget {
  mount: Bind;
  /** The file's path inside the helper (under /d). */
  inCopy: string;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Every place the copy holds the stack file `file`. Throws when `file` leaves the stack folder (`..`, an absolute
 * path, a symlink out): the stack-file jail (compose.ts) decides, as for the file editor.
 */
export function copyTargets(stackDir: string, file: string, steps: readonly MountStep[]): CopyTarget[] {
  const live = realpathSync(resolveJailedStackFile(stackDir, file));
  const out: CopyTarget[] = [];
  for (const s of steps) {
    if (s.kind === 'copy') {
      const from = real(s.from);
      if (s.isFile && from === live) out.push({ mount: { source: s.to, target: '/d' }, inCopy: `/d/${path.basename(s.from)}` });
      else if (!s.isFile && inside(from, live)) out.push({ mount: { source: s.to, target: '/d' }, inCopy: path.posix.join('/d', path.relative(from, live)) });
    } else if (s.kind === 'overlay' && inside(real(s.lower), live)) {
      out.push({ mount: { source: s.volume, target: '/d', volume: true }, inCopy: path.posix.join('/d', path.relative(real(s.lower), live)) });
    }
  }
  return out;
}

/** One bind mount of a service as an agent is told it: paths only, never content. */
export interface BindView {
  /** The path inside the container. */
  target: string;
  /** The same file or folder as `edit-config-line` names it (relative to the stack folder); null = outside the stack folder. */
  source: string | null;
  kind: 'file' | 'folder';
  /** `edit-config-line` (and the session's file read) can reach this file, or the files under this folder, on the copy. */
  editable: boolean;
}

/**
 * p14: service -> its bind mounts, for an agent that knows the path in the container (`/etc/garage.toml`) and needs
 * the stack file behind it. `editable` is the rule the step enforces, not a second one: a file asks copyTargets; a
 * folder passes the same jail and must be a copied or overlaid mount (what copyTargets needs for any file under it).
 */
export function bindLayout(stackDir: string, mounts: readonly { svc: string; target: string; type: 'bind' | 'volume'; hostPath: string; isFile: boolean }[], steps: readonly MountStep[]): Record<string, BindView[]> {
  const root = path.resolve(stackDir);
  const out: Record<string, BindView[]> = {};
  for (const m of mounts) {
    if (m.type !== 'bind') continue;
    const rel = path.relative(root, path.resolve(m.hostPath));
    const source = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel || '.';
    let editable = false;
    if (source !== null) {
      try {
        if (m.isFile) editable = copyTargets(stackDir, source, steps).length > 0;
        else {
          const live = realpathSync(resolveJailedStackFile(stackDir, source));
          const holds = (from: string) => real(from) === live || inside(real(from), live);
          editable = steps.some((s) => (s.kind === 'copy' && !s.isFile && holds(s.from)) || (s.kind === 'overlay' && holds(s.lower)));
        }
      } catch {
        // The jail refused it (a symlink out of the stack folder), or it is gone: not offered.
      }
    }
    (out[m.svc] ??= []).push({ target: m.target, source, kind: m.isFile ? 'file' : 'folder', editable });
  }
  return out;
}

/** What an env file edit did to one service's resolved environment: `set` as `compose config` gives the values. */
export interface EnvMove {
  set: Record<string, string | null>;
  drop: string[];
}

/** service -> its env_file entries as the compose files (the `-f` ones of `args`) list them (later files append), paths absolute. */
function envFileLists(args: readonly string[], stackDir: string): Record<string, { path: string }[]> {
  const out: Record<string, { path: string }[]> = {};
  for (const file of args.flatMap((a, i) => (args[i - 1] === '-f' ? [a] : []))) {
    type Doc = { services?: Record<string, { env_file?: unknown } | null> } | null;
    let doc = null as Doc;
    try {
      doc = YAML.parse(readFileSync(file, 'utf8'), { logLevel: 'silent' }) as Doc;
    } catch {
      // Unreadable here: Compose reported it when the rehearsal read the config.
    }
    for (const [svc, def] of Object.entries(doc?.services ?? {})) {
      const raw = def?.env_file;
      for (const entry of raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw]) {
        const p: unknown = typeof entry === 'string' ? entry : (entry as { path?: unknown } | null)?.path;
        if (typeof p === 'string') (out[svc] ??= []).push({ ...(typeof entry === 'string' ? {} : (entry as object)), path: path.resolve(stackDir, p) });
      }
    }
  }
  return out;
}

/** The variable names the compose files (the `-f` ones of `args`) interpolate into a service's `environment` (`$$` is no variable). */
export function interpolatedEnvNames(args: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const file of args.flatMap((a, i) => (args[i - 1] === '-f' ? [a] : []))) {
    try {
      const doc = YAML.parse(readFileSync(file, 'utf8'), { logLevel: 'silent' }) as { services?: Record<string, { environment?: unknown } | null> } | null;
      for (const def of Object.values(doc?.services ?? {})) {
        const env = def?.environment;
        for (const v of env && typeof env === 'object' ? Object.values(env) : []) for (const m of String(v).replaceAll('$$', '').matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1] as string);
      }
    } catch {
      // Unreadable here: Compose reported it when the rehearsal read the config.
    }
  }
  return names;
}

/**
 * Compose reads this stack file itself: the stack folder's `.env`, or an env_file target (of `service`, or of any
 * service). Throws when the file leaves the stack folder, as copyTargets does.
 */
export function composeReads(args: readonly string[], stackDir: string, rel: string, service?: string): boolean {
  const live = realpathSync(resolveJailedStackFile(stackDir, rel));
  const lists = envFileLists(args, stackDir);
  return live === real(path.join(stackDir, '.env')) || (service ? [lists[service] ?? []] : Object.values(lists)).some((l) => l.some((e) => real(e.path) === live));
}

/**
 * R32: the files Compose itself reads (the stack folder's `.env`, every `env_file:` target of the stack's compose
 * files) are in no mount, so a rehearsal edits its own copy under scratch and asks Compose what that changes: `config`
 * again, with `--env-file <copy>` for `.env` and one more `-f` that points `env_file` at the copies. Live is only read.
 * ponytail: only a change of container environment is applied to the copy; an edit that moves anything else (an image
 * tag, a port, a label) is refused. Ceiling: rebuild the whole copy definition from the new config.
 * Review P2-2: an edit that moves the environment of a service other than `service` (the updated one) is refused: the
 * live update recreates only that one. Review P3-11: Compose's own message on a refused file (the command, host paths)
 * goes to `say` (the owner's log); the step's reason is a fixed sentence.
 * ponytail: `env_file: !override` needs Compose 2.24.4 or newer; an older one fails the step (see the log).
 */
export function envFileCopies(o: { run: DockerRun; args: readonly string[]; stackDir: string; scratch: string; config: string; service: string; say: (l: string) => void }) {
  const dir = path.join(o.scratch, 'envfiles');
  const dotenv = path.join(o.stackDir, '.env');
  /** The real path of a live file -> this rehearsal's copy of it. */
  const copies = new Map<string, string>();
  let resolved = o.config;
  let n = 0;
  const liveOf = (rel: string): string => realpathSync(resolveJailedStackFile(o.stackDir, rel));
  const env = (raw: string) => {
    const c = JSON.parse(raw) as { services: Record<string, Record<string, unknown>> };
    const envs: Record<string, Record<string, string | null>> = {};
    for (const [svc, d] of Object.entries(c.services)) {
      envs[svc] = (d.environment ?? {}) as Record<string, string | null>;
      delete d.environment;
    }
    return { rest: JSON.stringify(c), envs };
  };
  const lists = () => envFileLists(o.args, o.stackDir);
  const ask = async (rel: string): Promise<string> => {
    const args = [...o.args];
    const own = copies.get(real(dotenv));
    if (own) args.push('--env-file', own);
    const over = Object.entries(lists()).filter(([, l]) => l.some((e) => copies.has(real(e.path))));
    if (over.length) {
      const file = path.join(dir, 'override.yml');
      const body = over.map(([svc, l]) => `  ${JSON.stringify(svc)}:\n    env_file: !override ${JSON.stringify(l.map((e) => ({ ...e, path: copies.get(real(e.path)) ?? e.path })))}\n`);
      await writeFile(file, `services:\n${body.join('')}`, { mode: 0o600 });
      args.push('-f', file);
    }
    let raw = await o.run(['compose', ...args, 'config', '--format', 'json'], 120_000).catch((e: unknown) => {
      o.say(`compose config with the edited ${rel} failed: ${e instanceof Error ? e.message : String(e)}`);
      throw new HelperFailed(`${rel}: Compose refused the stack with this edit (its message is in the rehearsal log)`);
    });
    for (const [live, copy] of copies) raw = raw.replaceAll(copy, live);
    return raw;
  };
  return {
    /** Compose reads this stack file itself. Throws when it leaves the stack folder, as copyTargets does. */
    holds: (rel: string): boolean => composeReads(o.args, o.stackDir, rel),
    read: async (rel: string): Promise<string> => readFile(copies.get(liveOf(rel)) ?? liveOf(rel), 'utf8'),
    /** Writes the copy and returns, per service, what the edit changed in its environment; a refused edit is undone. */
    write: async (rel: string, content: string): Promise<Record<string, EnvMove>> => {
      const live = liveOf(rel);
      const had = copies.get(live);
      const before = had ? await readFile(had, 'utf8') : null;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const copy = had ?? path.join(dir, `${++n}-${path.basename(live)}`);
      await writeFile(copy, content, { mode: 0o600 });
      copies.set(live, copy);
      try {
        const raw = await ask(rel);
        const [was, now] = [env(resolved), env(raw)];
        if (was.rest !== now.rest) throw new Error(`${rel}: the edit changes more of the stack than container environment (a rehearsal applies only environment changes made through a file Compose reads)`);
        const moves: Record<string, EnvMove> = {};
        for (const [svc, e] of Object.entries(now.envs)) {
          const old = was.envs[svc] ?? {};
          const set = Object.fromEntries(Object.entries(e).filter(([k, v]) => !(k in old) || old[k] !== v));
          const drop = Object.keys(old).filter((k) => !(k in e));
          if (Object.keys(set).length || drop.length) moves[svc] = { set, drop };
        }
        const others = Object.keys(moves).filter((s) => s !== o.service);
        if (others.length) throw new Error(`${rel}: the edit changes the environment of ${others.join(', ')}; only the updated service's environment can be set on the live stack`);
        resolved = raw;
        return moves;
      } catch (e) {
        if (before === null) copies.delete(live);
        else await writeFile(copy, before, { mode: 0o600 });
        throw e;
      }
    },
    /** Back to what live has: the copies are dropped (a session reset). */
    reset: (): void => {
      copies.clear();
      resolved = o.config;
    },
  };
}

/**
 * Review P3-5: the helper container that reads a copy's file failed. Its message is Docker's (the command, with host
 * paths): right for the owner's report, never for an agent, so the agent API answers a fixed reason for this class.
 */
export class HelperFailed extends Error {}

/** readFile and writeFile for replay on the copy: through a helper, on the copy's own files only. */
export function copyFiles(o: { run: DockerRun; id: string; image: string; owner: string; stackDir: string; steps: readonly MountStep[]; staging: string }): Pick<ReplayDeps, 'readFile' | 'writeFile'> {
  let n = 0;
  const targets = (rel: string): CopyTarget[] => {
    const t = copyTargets(o.stackDir, rel, o.steps);
    if (!t.length) throw new Error(`${rel} is in no copied mount of the rehearsal (only a file in a copied or overlaid mount, the stack's .env or an env_file can be edited)`);
    return t;
  };
  return {
    readFile: async (rel) => {
      const t = targets(rel)[0] as CopyTarget;
      return o.run(helperArgs(o.id, o.image, [{ ...t.mount, readonly: true }], ['sh', '-c', READ_IN_COPY, 'sh', '/d', t.inCopy], o.owner), 60_000).catch((e: Error) => {
        throw new HelperFailed(e.message);
      });
    },
    writeFile: async (rel, content) => {
      const all = targets(rel);
      await mkdir(o.staging, { recursive: true, mode: 0o700 });
      const file = path.join(o.staging, String(++n));
      await writeFile(file, content, { mode: 0o644 });
      for (const t of all) {
        await o.run(helperArgs(o.id, o.image, [t.mount, { source: file, target: '/n', readonly: true }], ['sh', '-c', WRITE_IN_COPY, 'sh', '/d', t.inCopy, '/n'], o.owner), 60_000);
      }
    },
  };
}
