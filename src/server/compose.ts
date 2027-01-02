import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import type { StackFileItem, StackRecord, TrustedWriter } from '../shared/types.js';
import { type ComposeTarget, hostResolver, isInsideDir, overrideInsideOwnFolder, stackComposeTarget } from './compose-args.js';
import type { LastGoodDeclared, QuietusDB } from './db.js';
import type { ComposeConfigResult, DockerApi, DockerResourceOwner } from './docker.js';
import { sandboxDataDir } from './sandbox.js';
import { type GuardNote, type ProtectedDeclared, protectedComparePaths, protectedResourceRefusal } from './guard.js';

const MAX_EDITABLE_BYTES = 1024 * 1024; // 1 MB safety cap for text config files
const TEXT_EXTS = new Set(['.yml', '.yaml', '.env', '.json', '.toml', '.conf', '.cfg', '.ini', '.txt', '.md', '.tmpl', '.sh']);

/**
 * Atomically writes `content` to `targetPath` while preserving the existing file's
 * (or parent directory's) uid/gid and file mode so host users never lose write access
 * when Quietus runs as root inside Docker.
 */
function atomicWritePreservingOwner(targetPath: string, content: string | Buffer): void {
  let owner: { uid: number; gid: number; mode?: number } | null = null;
  try {
    if (fs.existsSync(targetPath)) {
      const st = fs.statSync(targetPath);
      owner = { uid: st.uid, gid: st.gid, mode: st.mode & 0o777 };
    } else if (fs.existsSync(path.dirname(targetPath))) {
      const st = fs.statSync(path.dirname(targetPath));
      owner = { uid: st.uid, gid: st.gid };
    }
  } catch {
    // ignore stat errors
  }

  const tmp = `${targetPath}.quietus.tmp`;
  // Created with the target's mode, so a 0600 .env is never world-readable, even for a moment (a tmp left by a crash
  // would keep its old mode, so it goes first). A new .env (secrets) is 0600; any other new file follows the umask.
  fs.rmSync(tmp, { force: true });
  const newMode = path.basename(targetPath).startsWith('.env') ? 0o600 : undefined;
  fs.writeFileSync(tmp, content, owner?.mode !== undefined ? { mode: owner.mode } : newMode !== undefined ? { mode: newMode } : {});
  if (owner) {
    try {
      fs.chownSync(tmp, owner.uid, owner.gid);
    } catch {
      // non-root runtimes cannot chown; safe to ignore
    }
    if (owner.mode !== undefined) {
      try {
        fs.chmodSync(tmp, owner.mode);
      } catch {
        // ignore chmod errors
      }
    }
  }
  fs.renameSync(tmp, targetPath);
}

function copyPreservingOwner(srcPath: string, destPath: string): void {
  fs.copyFileSync(srcPath, destPath);
  try {
    const st = fs.statSync(srcPath);
    fs.chownSync(destPath, st.uid, st.gid);
    fs.chmodSync(destPath, st.mode & 0o777);
  } catch {
    // ignore if non-root
  }
}

/**
 * Whether `target` is in Quietus's own data folder, which holds its database and the keys of the link to other
 * machines: no file function goes in, for any caller. Compared by device and inode, because /data and <stack>/data can
 * be two mounts of one folder, which have two real paths. Only the folders from the target up to the stack folder
 * count. An error while looking is thrown on, and so refuses.
 */
function inOwnData(stackDir: string, target: string): boolean {
  const own = fs.statSync(sandboxDataDir(), { bigint: true, throwIfNoEntry: false });
  if (!own || !fs.existsSync(stackDir)) return false;
  const root = fs.realpathSync(stackDir);
  let at = target;
  while (!fs.existsSync(at) && at !== path.dirname(at)) at = path.dirname(at);
  const isOwn = (dir: string): boolean => {
    const st = fs.statSync(dir, { bigint: true });
    return st.dev === own.dev && st.ino === own.ino;
  };
  for (at = fs.realpathSync(at); isInsideDir(root, at); at = path.dirname(at)) if (isOwn(at)) return true;
  return isOwn(root);
}

export function resolveJailedStackFile(stackDir: string, relPath: string): string {
  const root = path.resolve(stackDir);
  const candidate = path.resolve(root, relPath);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error('Path traversal rejected: file must stay inside the stack folder');
  }
  // Also reject symlink escapes out of the stack folder (when root exists on disk)
  if (fs.existsSync(root)) {
    const realRoot = fs.realpathSync(root);
    if (fs.existsSync(candidate)) {
      const realCandidate = fs.realpathSync(candidate);
      if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
        throw new Error('Path traversal rejected: symlink points outside the stack folder');
      }
    } else {
      let ancestor = path.dirname(candidate);
      while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
        ancestor = path.dirname(ancestor);
      }
      if (fs.existsSync(ancestor)) {
        const realAncestor = fs.realpathSync(ancestor);
        if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
          throw new Error('Path traversal rejected: parent symlink points outside the stack folder');
        }
      }
    }
  }
  if (inOwnData(root, candidate)) throw new Error("This is in Quietus's own data folder, which cannot be opened or changed here");
  return candidate;
}

export function listStackFiles(stackDir: string): StackFileItem[] {
  const root = path.resolve(stackDir);
  if (!fs.existsSync(root)) return [];
  const results: StackFileItem[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || inOwnData(root, dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.endsWith('.bak')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const st = fs.statSync(full);
        if (st.size > MAX_EDITABLE_BYTES) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const isEnv = entry.name === '.env' || entry.name.startsWith('.env.');
        if (!isEnv && !TEXT_EXTS.has(ext)) continue;
        const relPath = path.relative(root, full).split(path.sep).join('/');
        const isCompose = /^(docker-)?compose\.ya?ml$/i.test(entry.name);
        results.push({ relPath, sizeBytes: st.size, isCompose, isEnv });
      }
    }
  };

  walk(root, 0);
  return results.sort((a, b) => Number(b.isCompose) - Number(a.isCompose) || Number(b.isEnv) - Number(a.isEnv) || a.relPath.localeCompare(b.relPath));
}

export function readJailedStackFile(stackDir: string, relPath: string): string {
  const target = resolveJailedStackFile(stackDir, relPath);
  const st = fs.statSync(target);
  if (!st.isFile() || st.size > MAX_EDITABLE_BYTES) {
    throw new Error('File is missing, not a regular file, or exceeds 1 MB');
  }
  const buf = fs.readFileSync(target);
  if (buf.includes(0)) throw new Error('Binary files cannot be edited in Quietus');
  return buf.toString('utf8');
}

export function writeJailedStackFile(stackDir: string, relPath: string, content: string, backup = true): { target: string; backupPath: string | null } {
  const target = resolveJailedStackFile(stackDir, relPath);
  if (Buffer.byteLength(content, 'utf8') > MAX_EDITABLE_BYTES) {
    throw new Error('Content exceeds 1 MB editable limit');
  }
  if (/\.ya?ml$/i.test(target)) {
    const doc = YAML.parseDocument(content);
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML: ${doc.errors[0]?.message ?? 'parse error'}`);
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let backupPath: string | null = null;
  try {
    // Inside the try: a copy that fails partway leaves no half .bak behind.
    if (backup && fs.existsSync(target)) {
      backupPath = `${target}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
      copyPreservingOwner(target, backupPath);
    }
    atomicWritePreservingOwner(target, content);
  } catch (err) {
    // Nothing was saved: the half-written copy and the backup of a file that did not change go again.
    fs.rmSync(`${target}.quietus.tmp`, { force: true });
    if (backupPath) fs.rmSync(backupPath, { force: true });
    throw err;
  }
  return { target, backupPath };
}

/** R23: a saved stack file made the compose project invalid. The folder is already back as it was. */
export class StackFileRefusedError extends Error {}

/**
 * R23: saves a stack file and, for a compose file, asks `validate` (docker compose config) about the result. When it
 * refuses or throws, the folder goes back as it was: the original bytes, or no file when this save made it, and the
 * backup copy this save took is removed. Both save routes (UI and operator key) run this under the stack's lock.
 */
export async function saveStackFileChecked(
  stackDir: string,
  relPath: string,
  content: string,
  validate: () => Promise<ComposeConfigResult>,
): Promise<{ target: string; backupPath: string | null }> {
  const target = resolveJailedStackFile(stackDir, relPath);
  // A save replaces a link with a plain file; a refused one puts the same link back.
  const link = fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.readlinkSync(target) : null;
  const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
  // The folders this save will make, deepest first: a refused save removes them again (never the stack folder).
  const madeDirs: string[] = [];
  for (let d = path.dirname(target); d !== path.resolve(stackDir) && !fs.existsSync(d); d = path.dirname(d)) madeDirs.push(d);
  let saved: { target: string; backupPath: string | null } | null = null;
  let kept = false;
  try {
    saved = writeJailedStackFile(stackDir, relPath, content);
    if (/^(docker-)?compose\.ya?ml$/i.test(path.basename(saved.target))) {
      const result = await validate().catch((err: unknown): ComposeConfigResult => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      if (!result.ok) throw new StackFileRefusedError(`Compose validation failed (reverted): ${result.error}`);
    }
    kept = true;
    return saved;
  } finally {
    // One way back for a refused check and for a write that threw part way (folders made, nothing saved).
    if (!kept) {
      if (saved) {
        if (link !== null || !before) fs.rmSync(saved.target, { force: true });
        if (link !== null) fs.symlinkSync(link, saved.target);
        else if (before) atomicWritePreservingOwner(saved.target, before);
        if (saved.backupPath) fs.rmSync(saved.backupPath, { force: true });
      }
      // rmdir removes only an empty folder; one that gained anything else meanwhile stays.
      for (const d of madeDirs) {
        try {
          fs.rmdirSync(d);
        } catch {
          break;
        }
      }
    }
  }
}

export function listFileBackups(stackDir: string, relPath: string): Array<{ backupRelPath: string; sizeBytes: number; mtime: string }> {
  const target = resolveJailedStackFile(stackDir, relPath);
  const dir = path.dirname(target);
  const base = path.basename(target);
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ backupRelPath: string; sizeBytes: number; mtime: string }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${base}.`) || !name.endsWith('.bak')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      results.push({
        backupRelPath: path.relative(path.resolve(stackDir), full).split(path.sep).join('/'),
        sizeBytes: st.size,
        mtime: st.mtime.toISOString(),
      });
    } catch {
      // ignore
    }
  }
  return results.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

const COMPOSE_FILENAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

export function listComposeStacksOnDisk(stacksDir: string): Array<{ name: string; composeFile: string }> {
  const results: Array<{ name: string; composeFile: string }> = [];
  if (!fs.existsSync(stacksDir)) return results;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(stacksDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const dir = path.join(stacksDir, ent.name);
    for (const fname of COMPOSE_FILENAMES) {
      const candidate = path.join(dir, fname);
      if (fs.existsSync(candidate)) {
        results.push({ name: ent.name, composeFile: candidate });
        break;
      }
    }
  }
  return results;
}

export function listComposeReferencedImages(stacksDir: string): Array<{ stackName: string; image: string; repo: string }> {
  const refs: Array<{ stackName: string; image: string; repo: string }> = [];
  for (const stack of listComposeStacksOnDisk(stacksDir)) {
    try {
      const raw = fs.readFileSync(stack.composeFile, 'utf8');
      const doc = YAML.parse(raw) as { services?: Record<string, { image?: string }> } | null;
      const services = doc?.services;
      if (!services || typeof services !== 'object') continue;
      for (const svc of Object.values(services)) {
        if (typeof svc?.image !== 'string' || !svc.image.trim()) continue;
        const img = svc.image.trim().split('@sha256:')[0] ?? svc.image.trim();
        const colon = img.lastIndexOf(':');
        const slash = img.lastIndexOf('/');
        const repo = colon > slash ? img.slice(0, colon) : img;
        refs.push({ stackName: stack.name, image: img, repo });
      }
    } catch {
      // Ignore unreadable or invalid compose files
    }
  }
  return refs;
}

export interface LabelMutationResult {
  stackName: string;
  composePath: string;
  availableServices: string[];
  targetedServices: string[];
  changed: boolean;
  added: string[];
  removed: string[];
  backupPath?: string;
  error?: string;
}

/**
 * Comment-preserving bulk Compose label editor (Add/Set or Remove with wildcard prefix support).
 * Preserves each service's existing labels format (YAML sequence `- key=val` vs map `key: val`).
 */
export function previewOrApplyComposeLabels(opts: {
  composePath: string;
  stackName: string;
  action: 'set' | 'remove';
  entries: string[];
  targetServices?: string[];
  apply: boolean;
}): LabelMutationResult {
  const { composePath, stackName, action, entries, targetServices, apply } = opts;
  const raw = fs.readFileSync(composePath, 'utf8');
  const doc = YAML.parseDocument(raw);
  if (doc.errors.length > 0) {
    return {
      stackName,
      composePath,
      availableServices: [],
      targetedServices: [],
      changed: false,
      added: [],
      removed: [],
      error: `Invalid YAML: ${doc.errors[0]?.message ?? 'parse error'}`,
    };
  }

  const servicesNode = doc.get('services');
  if (!YAML.isMap(servicesNode)) {
    return {
      stackName,
      composePath,
      availableServices: [],
      targetedServices: [],
      changed: false,
      added: [],
      removed: [],
      error: 'No services block found in compose file',
    };
  }

  const availableServices = servicesNode.items.map((pair) => String(pair.key));
  const targetedServices =
    targetServices && targetServices.length > 0
      ? availableServices.filter((s) => targetServices.includes(s))
      : availableServices;

  const added: string[] = [];
  const removed: string[] = [];

  // Parse requested entries
  const setPairs = entries
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const expanded = line.replaceAll('{{STACK_NAME}}', stackName);
      const eq = expanded.indexOf('=');
      if (eq > 0) return { key: expanded.slice(0, eq).trim(), value: expanded.slice(eq + 1).trim() };
      const colon = expanded.indexOf(':');
      if (colon > 0) return { key: expanded.slice(0, colon).trim(), value: expanded.slice(colon + 1).trim() };
      return { key: expanded, value: 'true' };
    });

  const removeMatchers = entries
    .map((line) => line.trim())
    .filter(Boolean)
    .map((pattern) => {
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1);
        return (k: string) => k.startsWith(prefix);
      }
      return (k: string) => k === pattern;
    });

  for (const svcName of targetedServices) {
    const svc = servicesNode.get(svcName);
    if (!YAML.isMap(svc)) continue;
    let labelsNode = svc.get('labels');

    if (action === 'set') {
      if (!labelsNode) {
        const seq = doc.createNode(setPairs.map((p) => `${p.key}=${p.value}`));
        svc.set('labels', seq);
        for (const p of setPairs) added.push(`${svcName}: ${p.key}=${p.value}`);
      } else if (YAML.isSeq(labelsNode)) {
        for (const p of setPairs) {
          const idx = labelsNode.items.findIndex((it) => {
            const s = String((it as { value?: unknown })?.value ?? it);
            return s.split('=')[0]?.trim() === p.key;
          });
          const entryStr = `${p.key}=${p.value}`;
          if (idx >= 0) {
            const cur = String((labelsNode.items[idx] as { value?: unknown })?.value ?? labelsNode.items[idx]);
            if (cur !== entryStr) {
              labelsNode.set(idx, entryStr);
              added.push(`${svcName}: ${entryStr}`);
            }
          } else {
            labelsNode.add(entryStr);
            added.push(`${svcName}: ${entryStr}`);
          }
        }
      } else if (YAML.isMap(labelsNode)) {
        for (const p of setPairs) {
          const existing = labelsNode.get(p.key);
          if (String(existing ?? '') !== p.value || existing === undefined) {
            labelsNode.set(p.key, p.value);
            added.push(`${svcName}: ${p.key}=${p.value}`);
          }
        }
      }
    } else if (action === 'remove' && labelsNode) {
      if (YAML.isSeq(labelsNode)) {
        const keep: unknown[] = [];
        for (const it of labelsNode.items) {
          const s = String((it as { value?: unknown })?.value ?? it);
          const k = s.split('=')[0]?.trim() ?? s;
          if (removeMatchers.some((fn) => fn(k))) {
            removed.push(`${svcName}: ${s}`);
          } else {
            keep.push(it);
          }
        }
        if (keep.length !== labelsNode.items.length) {
          if (keep.length === 0) svc.delete('labels');
          else labelsNode.items = keep as typeof labelsNode.items;
        }
      } else if (YAML.isMap(labelsNode)) {
        const toDel: string[] = [];
        for (const pair of labelsNode.items) {
          const k = String(pair.key);
          if (removeMatchers.some((fn) => fn(k))) {
            toDel.push(k);
            removed.push(`${svcName}: ${k}=${String(pair.value ?? '')}`);
          }
        }
        for (const k of toDel) labelsNode.delete(k);
        if (labelsNode.items.length === 0) svc.delete('labels');
      }
    }
  }

  const changed = added.length > 0 || removed.length > 0;
  let backupPath: string | undefined;

  if (apply && changed) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${composePath}.${stamp}.bak`;
    copyPreservingOwner(composePath, backupPath);
    atomicWritePreservingOwner(composePath, doc.toString());
  }

  return {
    stackName,
    composePath,
    availableServices,
    targetedServices,
    changed,
    added,
    removed,
    backupPath,
  };
}

export class StackExistsError extends Error {
  override name = 'StackExistsError';
}

/**
 * Writes a new stack folder (docker-compose.yml, optional .env). Refuses when anything named like the stack already
 * exists in the stacks folder, whatever it holds: a taken name never touches an existing app (R01).
 * New names are already in Compose's project-name form (lowercase, [a-z0-9_-]): Compose names a project after its
 * folder with other characters dropped, so `Immich`, `imm.ich` or `immich.` would all run as project `immich`.
 * Existing stacks with other names still list and work; only create is this strict. A top-level `name:` (merge
 * keys resolved, as Compose does) must be the stack name for the same reason, and the .env may not set
 * COMPOSE_PROJECT_NAME: both would make a later hand-run `docker compose` in the folder pick another project.
 * `qreh-` is reserved for rehearsal copies.
 */
export function createStackOnDisk(stacksDir: string, stackName: string, composeYaml: string, envText?: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(stackName)) {
    throw new Error(
      'Stack name must start with a lowercase letter or digit and contain only lowercase letters, digits, underscores, or hyphens ' +
        '(Docker Compose uses it as the project name)',
    );
  }
  if (stackName.startsWith('qreh-')) throw new Error('Stack names starting with "qreh-" are reserved for Quietus rehearsal copies');
  if (envText && /^\s*(?:export\s+)?COMPOSE_PROJECT_NAME\s*[=:]/m.test(envText)) {
    throw new Error(`The .env may not set COMPOSE_PROJECT_NAME: Quietus runs this stack as project "${stackName}" (its folder name)`);
  }
  const stackDir = resolveJailedStackFile(stacksDir, stackName);
  const taken = () => new StackExistsError(`A folder named "${stackName}" already exists in the stacks folder; pick another name`);
  if (fs.existsSync(stackDir)) throw taken();
  const doc = YAML.parseDocument(composeYaml, { merge: true });
  if (doc.errors.length > 0) {
    throw new Error(`Invalid Compose YAML: ${doc.errors[0]?.message ?? 'parse error'}`);
  }
  const js: unknown = doc.toJS();
  const topName: unknown = js && typeof js === 'object' && !Array.isArray(js) ? (js as Record<string, unknown>).name : undefined;
  if (topName !== undefined && topName !== stackName) {
    throw new Error(`The compose file's top-level name: ${JSON.stringify(topName)} must be the stack name "${stackName}" (or left out)`);
  }
  fs.mkdirSync(path.dirname(stackDir), { recursive: true });
  try {
    fs.mkdirSync(stackDir); // not recursive: fails if the folder appeared meanwhile (or is a dangling symlink)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw taken();
    throw err;
  }
  const composePath = path.join(stackDir, 'docker-compose.yml');
  try {
    fs.writeFileSync(composePath, composeYaml, 'utf8');
    if (writesEnv(envText)) {
      fs.writeFileSync(path.join(stackDir, '.env'), envText, { encoding: 'utf8', mode: 0o600 });
    }
  } catch (err) {
    discardCreatedStack(composePath, writesEnv(envText)); // the folder is ours: a retry must not get 409
    throw err;
  }
  return composePath;
}

/**
 * The create route's whole disk side, shared by the UI and operator APIs: refuses a name an existing Compose project
 * already uses (running or stopped, with or without a folder under the stacks folder) or whose `<name>_*` volumes
 * exist (the new stack would pick up their old data), writes the stack, and runs `compose config` with `-p <name>`.
 * The project Compose reports must be the stack name. On any refusal after writing, removes what it wrote. Returns
 * the target every later compose command for the new stack must use (it forces `-p <name>`), and warnings for networks
 * of other projects it joins. Throws StackExistsError (409; ForeignVolumesError when it would use another project's
 * volume and `confirmVolumes` does not name exactly those) or Error. The returned target carries the confirmed
 * volumes; the route stores them on the stack record once the stack is in the database.
 */
export async function createValidatedStack(
  docker: Pick<DockerApi, 'listContainers' | 'listVolumes' | 'listNetworks' | 'composeConfigValidate'> & Partial<Pick<DockerApi, 'selfView' | 'resolveOnHost'>>,
  stacksDir: string,
  stackName: string,
  composeYaml: string,
  envText: string | undefined,
  opts: { confirmVolumes?: string[]; protectedStacks: readonly StackRecord[]; declared?: DeclaredStore; note?: (n: GuardNote) => void; trustedWriters?: readonly TrustedWriter[] },
): Promise<ComposeTarget & { composeFile: string; warnings: string[] }> {
  if ((await docker.listContainers()).some((c) => c.labels?.['com.docker.compose.project'] === stackName)) {
    throw new StackExistsError(`A Compose project named "${stackName}" already exists on this Docker host; pick another name`);
  }
  const existingVolumes = await docker.listVolumes();
  const volumes = existingVolumes.map((v) => v.name).filter((v) => v.startsWith(`${stackName}_`));
  if (volumes.length) {
    throw new StackExistsError(
      `Docker volumes from an earlier "${stackName}" project still exist (${volumes.join(', ')}); a new stack with this name would use their data. ` +
        'Pick another name, or remove those volumes first.',
    );
  }
  const composePath = createStackOnDisk(stacksDir, stackName, composeYaml, envText);
  const discard = () => discardCreatedStack(composePath, writesEnv(envText));
  const target = { stackName, stacksDir, composeFile: composePath, project: stackName };
  let valid: ComposeConfigResult;
  try {
    valid = await docker.composeConfigValidate(target);
  } catch (err) {
    discard();
    throw err;
  }
  if (!valid.ok) {
    discard();
    throw new Error(`Compose validation failed: ${valid.error}`);
  }
  if (valid.name !== stackName) {
    discard();
    throw new Error(`Compose resolved this stack as project ${JSON.stringify(valid.name ?? null)}, not "${stackName}"; nothing was started`);
  }
  // A volume or network `name:` (external or not) may point at another project's: Compose only warns (volume) or
  // says nothing (network) and mounts/joins it (r01b evidence, Compose 2.40.3). Another project's volume is refused
  // until the operator confirms; joining another project's network is common (a shared proxy) and only warned about.
  const foreign = (names: string[] | undefined, existing: DockerResourceOwner[]) =>
    (names ?? []).flatMap((n) => {
      const o = existing.find((e) => e.name === n);
      return o?.project && o.project !== stackName ? [o] : [];
    });
  // C02 fix round, P2: a protected stack's volume or folder is refused outright, with no confirm path; only a pair the
  // owner listed under Trusted writers (R34) passes.
  const volumeOwners = (valid.volumes ?? []).map((n) => existingVolumes.find((e) => e.name === n) ?? { name: n, project: '' });
  const declared =
    volumeOwners.length || valid.binds?.length
      ? await protectedDeclared(docker, stacksDir, opts.protectedStacks, stackName, opts.declared ?? memoryDeclaredStore())
      : new Map<string, ProtectedDeclared>();
  // C05 round 3 P2-2: host paths resolve through the one resolver, never against Quietus's own image; round 5: the
  // paths Quietus cannot see go to one host check while another protected stack exists.
  const self = docker.selfView ? await docker.selfView() : null;
  const others = opts.protectedStacks.filter((p) => p.name !== stackName);
  // Round 6: the host check runs only when there is a bind to compare.
  const onHost = docker.resolveOnHost && others.length && valid.binds?.length ? (paths: string[]) => docker.resolveOnHost!(paths, self) : undefined;
  const resolve = await hostResolver(self, [...(valid.binds ?? []), ...protectedComparePaths(stacksDir, others, declared)], onHost);
  const guarded = protectedResourceRefusal(stackName, stacksDir, opts.protectedStacks, volumeOwners, valid.binds ?? [], declared, new Set(valid.readOnly ?? []), {
    resolve,
    trustedWriters: opts.trustedWriters,
  });
  // A read-only reader's or trusted writer's note is filed by the start (composeUp); create files only a broken protected config.
  for (const n of guarded.notes) if (n.outcome === 'error') opts.note?.(n);
  const onProtected = guarded.refusal;
  if (onProtected) {
    discard();
    throw new Error(onProtected);
  }
  const takenVolumes = foreign(valid.volumes, existingVolumes);
  const takenNames = takenVolumes.map((o) => o.name).sort();
  if (takenNames.length && takenNames.join('\n') !== [...new Set(opts.confirmVolumes ?? [])].sort().join('\n')) {
    discard();
    throw new ForeignVolumesError(
      `This stack would use ${takenVolumes.map((o) => `the volume ${o.name}, which belongs to ${o.project}`).join(', and ')}. ` +
        `It could read or change ${takenVolumes.length > 1 ? 'their' : 'its'} data. Nothing was created.`,
      takenNames,
    );
  }
  const warnings = valid.networks?.length
    ? foreign(valid.networks, await docker.listNetworks()).map((o) => `This stack joins the network ${o.name}, which belongs to ${o.project}.`)
    : [];
  return { ...target, ...(takenNames.length ? { confirmedVolumes: takenNames } : {}), warnings };
}

/**
 * Create refused another project's volume: the UI asks the operator and resends with `confirmVolumes` set to exactly
 * `volumes`; a different list is refused again (the set changed since the operator looked).
 */
export class ForeignVolumesError extends StackExistsError {
  override name = 'ForeignVolumesError';
  readonly code = 'foreign-volumes';
  constructor(
    message: string,
    readonly volumes: string[],
  ) {
    super(message);
  }
}

/** True when createStackOnDisk writes a .env for this text. */
function writesEnv(envText: string | undefined): envText is string {
  return Boolean(envText && envText.trim().length > 0);
}

/**
 * Undoes createStackOnDisk (e.g. validation failed): removes only the files it wrote (the .env only when
 * `wroteEnv`), then the folder if empty. Never recursive.
 */
export function discardCreatedStack(composePath: string, wroteEnv: boolean): void {
  const dir = path.dirname(composePath);
  for (const f of ['docker-compose.yml', ...(wroteEnv ? ['.env'] : [])]) fs.rmSync(path.join(dir, f), { force: true });
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty: something else wrote into it; leave it.
  }
}

const execFileAsync = promisify(execFile);

export interface ComposeEditResult {
  composePath: string;
  /** The compose file's backup (kept for callers that show it). */
  backupPath: string;
  /** Every file the edit backed up, the compose file and the .env when it was edited: a rollback restores all of them. */
  backups: Array<{ file: string; backupPath: string }>;
  previousImage: string;
  /** The variable in the image's tag position, when there is one (named in a refusal). */
  varName: string | null;
  gitCommitted: boolean;
}

/**
 * Translates a host compose file path (from Docker's com.docker.compose.project.config_files label)
 * into the mounted stacks directory inside Quietus.
 */
/** Where protectedDeclared keeps each protected stack's last good set: the database, so a restart keeps it (C05 P2-5). */
export type DeclaredStore = Pick<QuietusDB, 'getLastGoodDeclared' | 'setLastGoodDeclared'>;

/** An in-process store, for callers without a database (one-off checks; tests). */
export function memoryDeclaredStore(): DeclaredStore {
  const m = new Map<string, LastGoodDeclared>();
  return { getLastGoodDeclared: (s) => m.get(s) ?? null, setLastGoodDeclared: (s, v) => void m.set(s, v) };
}

/**
 * The volumes and writable bind sources each protected stack's resolved compose config declares (named, external,
 * hand-made volumes; binds outside its folder too, so a down stack still owns them), by stack, `except` the stack
 * being started. All read at once; every good read is persisted in `store`. A config that cannot be read now gives
 * the last good set, marked stale (the guard files a warning); a stack never read gives an error, and the guard
 * blocks every start with a bind or volume (fail closed, never an empty set). Compose reads the .env and included
 * files itself, so any input change shows in the next good read.
 */
export async function protectedDeclared(
  docker: Pick<DockerApi, 'composeConfigValidate'>,
  stacksDir: string,
  protectedStacks: readonly StackRecord[],
  except: string,
  store: DeclaredStore,
): Promise<Map<string, ProtectedDeclared>> {
  const read = async (p: StackRecord): Promise<[string, ProtectedDeclared]> => {
    const label = p.containers[0]?.labels?.['com.docker.compose.project.config_files']?.split(',')[0] ?? null;
    const file = resolveStackComposePath(stacksDir, p.name, label, p.composeOverride ?? null);
    const r: ComposeConfigResult = await Promise.resolve()
      .then(() => docker.composeConfigValidate(stackComposeTarget(stacksDir, p, file)))
      .catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    if (r.ok) {
      const ro = new Set(r.readOnly ?? []);
      const good: LastGoodDeclared = { volumes: r.volumes ?? [], binds: (r.binds ?? []).filter((b) => !ro.has(b)), readAt: new Date().toISOString() };
      store.setLastGoodDeclared(p.name, good);
      return [p.name, { volumes: new Set(good.volumes), binds: good.binds }];
    }
    const error = (r.error ?? 'docker compose config failed').split('\n')[0]?.slice(0, 300) || 'docker compose config failed';
    const kept = store.getLastGoodDeclared(p.name);
    if (kept) return [p.name, { volumes: new Set(kept.volumes), binds: kept.binds, stale: { error, readAt: kept.readAt } }];
    return [p.name, { error }];
  };
  return new Map(await Promise.all(protectedStacks.filter((p) => p.name !== except).map(read)));
}

export function resolveStackComposePath(
  stacksDir: string,
  stackName: string,
  dockerLabelPath: string | null,
  overridePath: string | null,
): string | null {
  // ROOT B: an override is honoured only inside the stack's own folder; one stored by an older Quietus that names
  // another stack's file is ignored here (reportForeignOverrides says so at boot) and the stack's own file is used.
  if (overridePath && overrideInsideOwnFolder(stacksDir, stackName, overridePath)) {
    const resolved = path.isAbsolute(overridePath) ? overridePath : path.join(stacksDir, overridePath);
    if (fs.existsSync(resolved)) return resolved;
  }

  // A label path outside stacksDir is from an old mount (e.g. /stacks/x): not trusted, mapped below instead.
  if (dockerLabelPath && isInsideDir(stacksDir, dockerLabelPath) && fs.existsSync(dockerLabelPath)) {
    return dockerLabelPath;
  }

  // Try mapping trailing <stackName>/<filename> under stacksDir
  const candidates = [
    path.join(stacksDir, stackName, 'docker-compose.yml'),
    path.join(stacksDir, stackName, 'docker-compose.yaml'),
    path.join(stacksDir, stackName, 'compose.yml'),
    path.join(stacksDir, stackName, 'compose.yaml'),
  ];
  if (dockerLabelPath) {
    const base = path.basename(dockerLabelPath);
    const parent = path.basename(path.dirname(dockerLabelPath));
    candidates.unshift(path.join(stacksDir, parent, base));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function readComposeFile(composePath: string): { yaml: string; env: string | null } {
  const yaml = fs.readFileSync(composePath, 'utf8');
  const envPath = path.join(path.dirname(composePath), '.env');
  const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null;
  return { yaml, env };
}

/** The image's tag position cannot be edited safely (no single variable or literal there): queue it for a person or the agent. */
export class ImageTagNotEditableError extends Error {
  override name = 'ImageTagNotEditableError';
}

/** `$NAME`, `${NAME}`, `${NAME:-default}`, `${NAME-default}`, `${NAME:?msg}`, `${NAME?msg}` as the whole tag. */
const TAG_VAR = /^(.*):(\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*)|:?\?[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*)))$/;

type TagEdit =
  | { kind: 'env'; varName: string; envPath: string; envRaw: string }
  | { kind: 'image'; image: string; varName: string | null };

/**
 * Every line setting NAME: `NAME=v`, `NAME = v`, `export NAME=v`, `NAME: v` (the spellings Compose's .env reader
 * accepts). Groups: 1 everything before the value, 2 the quote around it (if any), 3 what follows it (a comment).
 */
function envLines(varName: string): RegExp {
  return new RegExp(`^(\\s*(?:export\\s+)?${varName}\\s*[=:]\\s*)(?:(["'])[^\\n]*?\\2|[^\\s#]*)(.*)$`, 'gm');
}

/** The .env with NAME's value set to `value` on its last line (the one Compose uses), keeping its quotes and comment. */
function setEnvValue(envRaw: string, varName: string, value: string): string {
  const last = [...envRaw.matchAll(envLines(varName))].at(-1);
  if (!last) return envRaw;
  const [all, head, quote = '', rest] = last;
  return envRaw.slice(0, last.index) + head + quote + value + quote + rest + envRaw.slice(last.index + all.length);
}

/**
 * How to move `imageVal` to `newTag` (R04): only the tag position (after the last `:` that follows the last `/`)
 * changes. A variable there is edited in the .env beside the compose file; when the .env does not set it, a
 * `${TAG:-x}` default is edited in the compose file instead. Anything else with a variable in the tag position
 * (`${IMAGE}` holding the whole reference, `app:v${TAG}`, an unset variable with no default) is refused. Writes nothing.
 */
function planTagEdit(composePath: string, imageVal: string, newTag: string): TagEdit {
  const refuse = (why: string) =>
    new ImageTagNotEditableError(`Quietus will not edit the image "${imageVal}" automatically: ${why}. Change the tag by hand.`);
  const m = TAG_VAR.exec(imageVal);
  if (m) {
    const [, repo, , braced, defaultOp, , bare] = m;
    const varName = (braced ?? bare)!;
    if (repo!.slice(repo!.lastIndexOf('/') + 1).includes('$') || repo === '') throw refuse('the image name around the tag is itself a variable');
    const envPath = path.join(path.dirname(composePath), '.env');
    const envRaw = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null;
    if (envRaw !== null && envLines(varName).test(envRaw)) return { kind: 'env', varName, envPath, envRaw };
    if (defaultOp) return { kind: 'image', image: `${repo}:\${${varName}${defaultOp}${newTag}}`, varName };
    throw refuse(`its tag is \${${varName}}, which ${envRaw === null ? `has no ${envPath}` : `${envPath} does not set`} and has no default`);
  }
  const withoutDigest = imageVal.split('@sha256:')[0] ?? imageVal;
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  if (withoutDigest.slice(lastSlash + 1).includes('$')) throw refuse('its tag position is not a single variable or a plain tag');
  const repo = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
  return { kind: 'image', image: `${repo}:${newTag}`, varName: null };
}

/** Throws ImageTagNotEditableError when updateServiceImageTag would refuse this service's image. Writes nothing. */
export function assertImageTagEditable(composePath: string, serviceName: string): void {
  const { imageVal } = readServiceImage(composePath, serviceName);
  planTagEdit(composePath, imageVal, 'x');
}

function readServiceImage(composePath: string, serviceName: string) {
  const doc = YAML.parseDocument(fs.readFileSync(composePath, 'utf8'));
  const services = doc.get('services');
  if (!YAML.isMap(services)) {
    throw new Error(`Compose file ${composePath} has no services map`);
  }
  // Not in this file, or no image of its own: include/extends/build supplies it, which Quietus does not edit.
  const svc = services.get(serviceName);
  if (!YAML.isMap(svc)) {
    throw new ImageTagNotEditableError(`Quietus will not edit the image of "${serviceName}" automatically: the service is not in ${composePath} (include or another file defines it). Change the tag by hand.`);
  }
  const imageVal = svc.get('image');
  if (typeof imageVal !== 'string' || !imageVal.trim()) {
    throw new ImageTagNotEditableError(`Quietus will not edit the image of "${serviceName}" automatically: it has no image in ${composePath} (extends, include or build supplies it). Change the tag by hand.`);
  }
  return { doc, svc, imageVal };
}

/** The only digest form Quietus writes into a compose file or .env (C03). */
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Updates a service's image tag in the compose file or in the .env variable its tag position names, preserving
 * comments and formatting. With `digest` (C03) it pins: `repo:tag@sha256:...` in the compose file, `tag@sha256:...`
 * in the .env variable; a digest already there is replaced, never doubled. Every file it changes is backed up first
 * and listed in `backups` (restoreComposeEdit puts them all back). Throws ImageTagNotEditableError, having written
 * nothing, when the tag position cannot be edited safely or the digest is not `sha256:` and 64 lowercase hex.
 * `also`: services on the same image that move with it, in the same edit; one whose tag cannot be edited is left as it is.
 */
export async function updateServiceImageTag(
  composePath: string,
  serviceName: string,
  newTag: string,
  commitIfGit = true,
  opts: { digest?: string; also?: string[] } = {},
): Promise<ComposeEditResult> {
  if (opts.digest !== undefined && !DIGEST.test(opts.digest)) {
    throw new ImageTagNotEditableError(`"${opts.digest}" is not an image digest (sha256: and 64 hex characters); nothing was written`);
  }
  const pinned = opts.digest ? `${newTag}@${opts.digest}` : newTag;
  const { doc, svc, imageVal } = readServiceImage(composePath, serviceName);
  const plan = planTagEdit(composePath, imageVal, pinned);
  if (/[\s${}@]/.test(newTag)) throw new ImageTagNotEditableError(`"${newTag}" is not a plain tag`);

  // Only the file that changes is backed up: one .bak, removed when the update ends (discardComposeEdit, restoreComposeEdit).
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const changed = plan.kind === 'env' ? plan.envPath : composePath;
  const backupPath = `${changed}.${stamp}.bak`;
  copyPreservingOwner(changed, backupPath);

  if (plan.kind === 'env') {
    atomicWritePreservingOwner(plan.envPath, setEnvValue(plan.envRaw, plan.varName, pinned));
  } else {
    svc.set('image', plan.image);
    atomicWritePreservingOwner(composePath, doc.toString());
  }
  const edit = { backups: [{ file: changed, backupPath }] };
  for (const other of opts.also ?? []) {
    try {
      const o = readServiceImage(composePath, other);
      const p = planTagEdit(composePath, o.imageVal, pinned);
      const file = p.kind === 'env' ? p.envPath : composePath;
      if (p.kind === 'image') o.svc.set('image', p.image);
      const text = p.kind === 'env' ? setEnvValue(p.envRaw, p.varName, pinned) : o.doc.toString();
      if (text === fs.readFileSync(file, 'utf8')) continue; // the edit above moved it already (a shared variable)
      backUpOnce(file, edit);
      atomicWritePreservingOwner(file, text);
    } catch (err) {
      if (err instanceof ImageTagNotEditableError) continue;
      restoreComposeEdit(edit);
      throw err;
    }
  }

  let gitCommitted = false;
  if (commitIfGit) {
    gitCommitted = await maybeGitCommit(composePath, edit.backups.map((b) => b.file), `quietus: update ${serviceName} to ${pinned}`);
  }

  return {
    composePath,
    backupPath,
    backups: edit.backups,
    previousImage: imageVal,
    varName: plan.varName,
    gitCommitted,
  };
}

export function restoreComposeBackup(composePath: string, backupPath: string): void {
  if (!fs.existsSync(backupPath)) {
    throw new Error(`Compose backup not found: ${backupPath}`);
  }
  atomicWritePreservingOwner(composePath, fs.readFileSync(backupPath));
}

/** Undoes updateServiceImageTag: every file it backed up gets its old bytes back, then the backups go (a .env one holds secrets). */
export function restoreComposeEdit(edit: Pick<ComposeEditResult, 'backups'>): void {
  for (const b of edit.backups) restoreComposeBackup(b.file, b.backupPath);
  discardComposeEdit(edit);
}

/** Removes the backups of an edit that is kept (or was restored). */
export function discardComposeEdit(edit: Pick<ComposeEditResult, 'backups'>): void {
  for (const b of edit.backups) fs.rmSync(b.backupPath, { force: true });
}

/**
 * Backs `file` up into `edit.backups` unless the edit already holds a backup of it (the same file by real path): one
 * original per file, so restoreComposeEdit undoes every later edit of it byte for byte. True when it made the backup.
 */
export function backUpOnce(file: string, edit: Pick<ComposeEditResult, 'backups'>): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  if (edit.backups.some((b) => real(b.file) === real(file))) return false;
  const backupPath = `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  copyPreservingOwner(file, backupPath);
  edit.backups.push({ file, backupPath });
  return true;
}

/**
 * R31: a recipe's set-env step on the live stack. Sets NAME in the service's `environment` in the compose file, list
 * form (`- NAME=value`, the last entry of that name replaced, as Compose uses the last, or added) or map form, comments
 * and layout kept. Refused before writing when the environment comes through a `<<` merge or an anchor: an own
 * `environment` would drop the merged variables, and a shared one changes other services. `$` is written `$$`, so
 * Compose hands the value on as the recipe has it (the rehearsal copy writes it the same way). The file's bytes from
 * before go into `edit.backups` unless the tag edit already backed this file up: restoreComposeEdit then undoes both
 * edits byte for byte, and discardComposeEdit removes the .bak of a kept update.
 * ponytail: writes the file the service is in; an override file that sets the same variable still wins on live.
 */
export async function setServiceEnv(composePath: string, serviceName: string, name: string, value: string, edit: Pick<ComposeEditResult, 'backups'>): Promise<void> {
  const doc = YAML.parseDocument(fs.readFileSync(composePath, 'utf8'));
  const svc = doc.getIn(['services', serviceName]);
  if (!YAML.isMap(svc)) throw new Error(`${serviceName} is not in ${path.basename(composePath)} (include or another file defines it)`);
  const literal = value.replaceAll('$', '$$$$');
  // An empty `environment:` key reads as a scalar holding null: the same as no key.
  const node = svc.get('environment', true) as unknown;
  const env = YAML.isScalar(node) && node.value == null ? null : node;
  const merged = env == null && svc.items.some((p) => YAML.isScalar(p.key) && p.key.value === '<<');
  if (merged || YAML.isAlias(env) || svc.anchor || (YAML.isNode(env) && env.anchor)) {
    throw new Error(`the environment of ${serviceName} in ${path.basename(composePath)} comes through a YAML anchor or merge (<<): set-env there would drop the merged variables or change other services`);
  }
  if (YAML.isSeq(env)) {
    // The last entry of that name: the one Compose uses.
    const i = env.items.reduce<number>((last, x, k) => {
      const e = String(YAML.isScalar(x) ? x.value : x);
      return e === name || e.startsWith(`${name}=`) ? k : last;
    }, -1);
    if (i >= 0) env.set(i, `${name}=${literal}`);
    else env.add(`${name}=${literal}`);
  } else if (YAML.isMap(env)) env.set(name, literal);
  else if (env == null) svc.set('environment', doc.createNode({ [name]: literal }));
  else throw new Error(`the environment of ${serviceName} in ${path.basename(composePath)} is neither a list nor a map`);
  backUpOnce(composePath, edit);
  atomicWritePreservingOwner(composePath, doc.toString());
  await maybeGitCommit(composePath, [composePath], `quietus: set ${name} for ${serviceName}`);
}

/** Image references Compose resolved, by service (DockerClient.composeServiceImages). */
export type ServiceImages = Record<string, string>;

/**
 * Where an image reference's tag starts: after the last `:` that follows the last `/` (a registry port is not a tag),
 * digest dropped. Returns the reference without tag and digest.
 */
function imageRepo(ref: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const colon = noDigest.lastIndexOf(':');
  return colon > noDigest.lastIndexOf('/') ? noDigest.slice(0, colon) : noDigest;
}

/**
 * R04: compares what Compose resolves every service's image to before and after an edit, so Quietus never
 * re-implements Compose's interpolation. Returns the image to pull: the updated service's old resolved repo with
 * `newTag`. Throws ImageTagNotEditableError when another service moved too (a shared variable) or the updated one did
 * not land on that image (something else decides it). A service in `also` may move, to that same image only. Names
 * services and image references only.
 */
export function checkResolvedImages(before: ServiceImages, after: ServiceImages, serviceName: string, newTag: string, varName: string | null, digest?: string, also: string[] = []): string {
  const refuse = (why: string) => new ImageTagNotEditableError(`Quietus will not edit the image of "${serviceName}" automatically: ${why}. Change the tag by hand.`);
  const was = before[serviceName];
  if (!was) throw refuse('Compose resolves no image for it');
  const want = `${imageRepo(was)}:${newTag}${digest ? `@${digest}` : ''}`;
  if (/[\s${}]/.test(want)) throw refuse(`the image it would pull (${want}) is not a plain reference`);
  const moved = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((s) => s !== serviceName && before[s] !== after[s] && !(also.includes(s) && after[s] === want));
  if (moved.length) {
    throw refuse(`the edit would also change ${moved.map((s) => `${s} (${before[s] ?? 'none'} -> ${after[s] ?? 'none'})`).join(', ')}, which share${moved.length === 1 ? 's' : ''} the tag`);
  }
  const got = after[serviceName];
  if (got !== want) {
    const suspect =
      varName && process.env[varName] !== undefined
        ? `Quietus's own environment sets ${varName}, which Compose prefers over the .env`
        : `an override file sets its image, a later line in the .env sets ${varName ?? 'the variable'} again, Quietus's own environment sets it, or include/extends supplies the image`;
    throw refuse(`after the edit Compose still resolves it to ${got ?? 'no image'}, not ${want}; suspected: ${suspect}`);
  }
  return want;
}

/**
 * The checked edit (R04): asks Compose what every service resolves to, edits the tag, asks again, and keeps the edit
 * only when checkResolvedImages accepts it; otherwise every file is restored (backups removed) and the refusal is
 * thrown. `newImage` is Compose's resolved reference, never a string with a variable in it. A `resolveImages` failure
 * is the client's ComposeNotStartedError (nothing ran). Commits to git only once the edit is kept.
 * With `digest` (C03) the edit pins and `pullRef` is `repo@sha256:...`: pulling the floating tag would move the local
 * tag. Without one, `pullRef` is `newImage`.
 * `together` says which other services on the very same image may move in this edit; `movedToo` names the ones that did.
 */
export async function editServiceImageTagChecked(
  composePath: string,
  serviceName: string,
  newTag: string,
  resolveImages: () => Promise<ServiceImages>,
  opts: { digest?: string; together?: (service: string, image: string) => boolean } = {},
): Promise<ComposeEditResult & { newImage: string; pullRef: string; movedToo: string[] }> {
  assertImageTagEditable(composePath, serviceName);
  const before = await resolveImages();
  const also = Object.keys(before).filter((s) => s !== serviceName && before[s] === before[serviceName] && opts.together?.(s, before[s]!));
  const edit = await updateServiceImageTag(composePath, serviceName, newTag, false, { digest: opts.digest, also });
  let newImage: string;
  let movedToo: string[];
  try {
    const after = await resolveImages();
    newImage = checkResolvedImages(before, after, serviceName, newTag, edit.varName, opts.digest, also);
    movedToo = also.filter((s) => after[s] === newImage);
  } catch (err) {
    restoreComposeEdit(edit);
    throw err;
  }
  const gitCommitted = await maybeGitCommit(
    composePath,
    edit.backups.map((b) => b.file),
    `quietus: update ${serviceName} to ${newTag}${opts.digest ? `@${opts.digest}` : ''}`,
  );
  return { ...edit, newImage, movedToo, pullRef: opts.digest ? `${imageRepo(newImage)}@${opts.digest}` : newImage, gitCommitted };
}

/** An image reference's repo without tag, digest, `docker.io/` or `library/`, to match a `RepoDigests` entry against it. */
export function repoKey(ref: string): string {
  return imageRepo(ref).replace(/^docker\.io\//, '').replace(/^library\//, '');
}

/** An image inspect, as far as its registry digest goes. `Descriptor` exists only with Docker's containerd image store. */
export interface ImageDigests {
  RepoDigests?: string[] | null;
  Descriptor?: { digest?: string } | null;
}

/**
 * The image's registry digests (`repo@sha256:...`), with the one the containerd image store (the default of new Docker 29
 * installs) drops: once a pull moves the tag, the image a container still runs has no RepoDigests left. Its descriptor
 * is that same digest, so it is named for `ref`, the reference the container was started with.
 */
export function repoDigestsOf(img: ImageDigests, ref: string): string[] {
  const digests = img.RepoDigests ?? [];
  const own = img.Descriptor?.digest;
  if (!own || !ref || ref.startsWith('sha256:') || digests.some((d) => repoKey(d) === repoKey(ref))) return digests;
  return [...digests, `${imageRepo(ref)}@${own}`];
}

/**
 * R25: the optional commit of an edit, by path (`git commit -m <msg> -- <files>`), so whatever the user had staged
 * stays staged and out of it. `changed` are the files the edit wrote. One the repository tracks is committed; the
 * compose file is added first when it is not tracked yet; any other untracked file (a `.env`, usually ignored and
 * full of secrets) is never added. False when the folder is no git work tree, nothing is left to commit, or git fails.
 * Paths are read literally (`--literal-pathspecs`): a `*`, `?` or `[` in a folder name matches no other file. A file
 * added here whose commit then fails (no user.email in the container, a hook) is taken out of the index again, so
 * the user's index is left as it was.
 */
async function maybeGitCommit(composePath: string, changed: string[], message: string): Promise<boolean> {
  const git = (args: string[], timeout = 5000) =>
    execFileAsync('git', ['--literal-pathspecs', '-C', path.dirname(composePath), ...args], { timeout });
  const added: string[] = [];
  try {
    if ((await git(['rev-parse', '--is-inside-work-tree'])).stdout.trim() !== 'true') return false;
    const files: string[] = [];
    for (const file of changed) {
      const tracked = await git(['ls-files', '--error-unmatch', '--', file]).then(
        () => true,
        () => false,
      );
      if (!tracked && file !== composePath) continue;
      if (!tracked) {
        await git(['add', '--', file]);
        added.push(file);
      }
      files.push(file);
    }
    if (!files.length) return false;
    await git(['commit', '-m', message, '--', ...files], 10_000);
    return true;
  } catch {
    // The index entry goes back to what HEAD has: nothing when the commit never happened, the committed file when git
    // wrote the commit and was then cut off (a hook that ran too long). The file on disk is the edit and stays.
    if (added.length) await git(['reset', '-q', '--', ...added]).catch(() => undefined);
    return false;
  }
}
