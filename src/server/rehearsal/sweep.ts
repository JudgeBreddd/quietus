/**
 * Rehearsal cleanup (spec-phase-13 § a11): after a run (`finally`) and once at server start.
 * Order: containers, then qreh volumes (an overlay volume holds its upper dir in scratch), then scratch
 * (copies and stale dumps, each a copy of live data), then networks.
 *
 * Ownership: Quietus owns exactly one folder, `<rehearsalDir>/qreh/`, marked with this instance's id when it
 * creates it; every scratch dir lives under it as `qreh/<id>/` and carries its own marker. A sweep touches only
 * Docker objects named `qreh-` with the `quietus.rehearsal` label and this instance's owner label, and only
 * scratch dirs of the real id shape whose marker names this instance. Nothing else under rehearsalDir is ever read
 * for deletion, so a rehearsal dir set to a disk root never loses `photos/`.
 */
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { REHEARSAL_LABEL, REHEARSAL_PREFIX } from './copy-def.js';
import { type DockerRun, ID_SHAPE, removeScratch } from './helper.js';

export const OWNER_LABEL = `${REHEARSAL_LABEL}.owner`;
export const ROOT_DIR = 'qreh';
const ROOT_MARKER = '.quietus-owner';
const RUN_MARKER = '.qreh';
export { ID_SHAPE };

/**
 * `<rehearsalDir>/qreh`, created and marked for `owner` if missing. Throws when it holds anything without the
 * marker, or the marker names another Quietus: that folder is not ours to write or sweep.
 */
export async function claimRoot(rehearsalDir: string, owner: string, create = true): Promise<string> {
  const root = path.join(rehearsalDir, ROOT_DIR);
  const st = await lstat(root).catch(() => null);
  if (!st) {
    if (!create) throw new Error(`${root} does not exist`);
    await mkdir(root, { mode: 0o700 });
    await writeFile(path.join(root, ROOT_MARKER), `${owner}\n`, { mode: 0o600, flag: 'wx' });
    return root;
  }
  realDir(root, st);
  // Only a folder this process could have made: its own uid, nobody else can list or write it.
  if (st.uid !== (process.getuid?.() ?? st.uid) || (st.mode & 0o777) !== 0o700) throw new Error(`${root} is not owned by Quietus with mode 0700; refusing to use it`);
  const found = (await readFile(path.join(root, ROOT_MARKER), 'utf8').catch(() => null))?.trim();
  if (found === owner) return root;
  if (found) throw new Error(`${root} belongs to another Quietus (${found})`);
  if ((await readdir(root)).length) throw new Error(`${root} holds files but no Quietus marker; refusing to use it`);
  await writeFile(path.join(root, ROOT_MARKER), `${owner}\n`, { mode: 0o600, flag: 'wx' });
  return root;
}

/** Throws unless `st` (an lstat) is a real folder: a symlink is never read, written or swept through. */
function realDir(p: string, st: Stats): void {
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${p} is a symlink or not a folder; refusing to use it`);
}

/** Makes `qreh/<id>/` with its marker; returns the scratch dir. */
export async function makeScratch(rehearsalDir: string, owner: string, id: string): Promise<string> {
  if (!ID_SHAPE.test(id)) throw new Error(`invalid rehearsal id "${id}"`);
  const dir = path.join(await claimRoot(rehearsalDir, owner), id);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, RUN_MARKER), `${owner} ${id}\n`, { mode: 0o600 });
  return dir;
}

/**
 * Adds the owner label to every service, network and volume of a copy definition. An `external` entry is left as
 * it is: Compose refuses `external` with `labels`, and the overlay volumes (the only external ones) were labelled
 * when they were made (overlayVolumeArgs).
 */
export function ownCompose<C extends { services: Record<string, Record<string, unknown>>; networks?: Record<string, unknown>; volumes?: Record<string, unknown> }>(compose: C, owner: string): C {
  const tag = (x: unknown) => {
    const o = (x ?? {}) as { labels?: Record<string, string>; external?: unknown };
    if (o.external) return o;
    return { ...o, labels: { ...o.labels, [OWNER_LABEL]: owner } };
  };
  const each = (r?: Record<string, unknown>) => (r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, tag(v)])) : r);
  return { ...compose, services: each(compose.services), ...(compose.networks ? { networks: each(compose.networks) } : {}), ...(compose.volumes ? { volumes: each(compose.volumes) } : {}) } as C;
}

export interface SweepDeps {
  run: DockerRun;
  /** Quietus's own image (the helper that empties root-owned scratch). */
  image: string;
  /** This Quietus's instance id (sandbox.ts `instanceId`): only its objects are touched. */
  owner: string;
  /** The `rehearsalDir` setting; '' = no scratch to sweep. */
  rehearsalDir: string;
  /** Only this rehearsal's objects; omitted = every rehearsal of this owner (startup). */
  id?: string;
  /** Startup: mark unfinished rows (RehearsalStore.markUnfinished). */
  markUnfinished?: () => number;
}

export interface SweepResult {
  containers: string[];
  volumes: string[];
  scratch: string[];
  networks: string[];
  errors: string[];
  marked: number;
}

async function owned(run: DockerRun, list: string[], field: string, owner: string, id?: string): Promise<{ name: string; id: string }[]> {
  const out = await run([...list, '--filter', `label=${OWNER_LABEL}=${owner}`, '--format', `{{.${field}}}\t{{.Label "${REHEARSAL_LABEL}"}}\t{{.Label "${OWNER_LABEL}"}}`]);
  return out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([name, label, who]) => name?.startsWith(REHEARSAL_PREFIX) && label && who === owner && (!id || label === id))
    .map(([name, label]) => ({ name: name ?? '', id: label ?? '' }));
}

export async function sweep(deps: SweepDeps): Promise<SweepResult> {
  const r: SweepResult = { containers: [], volumes: [], scratch: [], networks: [], errors: [], marked: 0 };
  if (!deps.owner) {
    r.errors.push('no instance id: nothing swept');
    return r;
  }
  // Rehearsal ids with a volume that would not go: their scratch (an overlay's upper dir) is kept for the next sweep.
  const stuck = new Set<string>();
  const step = async (what: keyof Omit<SweepResult, 'errors' | 'marked'>, list: string[], rm: (n: string) => string[]): Promise<void> => {
    let names: { name: string; id: string }[] = [];
    try {
      names = await owned(deps.run, list, list[0] === 'ps' ? 'Names' : 'Name', deps.owner, deps.id);
    } catch (e) {
      r.errors.push(`list ${what}: ${(e as Error).message}`);
    }
    for (const { name: n, id } of names) {
      try {
        await deps.run(rm(n), 120_000);
        r[what].push(n);
      } catch (e) {
        r.errors.push(`remove ${what} ${n}: ${(e as Error).message}`);
        if (what === 'volumes') stuck.add(id);
      }
    }
  };
  await step('containers', ['ps', '-a'], (n) => ['rm', '-f', '-v', n]);
  await step('volumes', ['volume', 'ls'], (n) => ['volume', 'rm', n]);
  if (deps.rehearsalDir && path.isAbsolute(deps.rehearsalDir)) {
    try {
      const root = await claimRoot(deps.rehearsalDir, deps.owner, false);
      const dirs = (await readdir(root)).filter((x) => ID_SHAPE.test(x) && (!deps.id || x === deps.id));
      for (const d of dirs) {
        const dir = path.join(root, d);
        try {
          realDir(dir, await lstat(dir));
        } catch (e) {
          r.errors.push(`scratch ${d}: ${(e as Error).message}`);
          continue;
        }
        const mark = (await readFile(path.join(dir, RUN_MARKER), 'utf8').catch(() => '')).trim();
        if (mark !== `${deps.owner} ${d}`) continue;
        if (stuck.has(d)) {
          r.errors.push(`scratch ${d}: kept, a volume of it could not be removed; the next sweep tries again`);
          continue;
        }
        try {
          await removeScratch(deps.run, d, deps.image, root, dir, deps.owner);
          r.scratch.push(d);
        } catch (e) {
          r.errors.push(`remove scratch ${d}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      // No qreh/ yet is the normal first start; a foreign or unmarked one is reported and left alone.
      if (!/does not exist/.test((e as Error).message)) r.errors.push(`scratch: ${(e as Error).message}`);
    }
  }
  await step('networks', ['network', 'ls'], (n) => ['network', 'rm', n]);
  if (deps.markUnfinished) r.marked = deps.markUnfinished();
  return r;
}

/**
 * Startup (spec § a11): the current rehearsal dir (marking unfinished rows), then each dir used before a
 * rehearsalDir change, by the same marker rule. Returns the earlier dirs to keep: those a sweep could not finish.
 */
export async function bootSweep(
  deps: Omit<SweepDeps, 'rehearsalDir' | 'id'> & { checkDir: (dir: string) => Promise<string | null> },
  current: string,
  previous: string[],
  warn: (m: string) => void,
): Promise<string[]> {
  // A dir that fails checkRehearsalDir now (unmounted, a file-system root, holds the stacks dir) is not swept: a
  // folder that is no longer the one the scratch was made in must not be emptied by a root helper (review 3 P3).
  const usable = async (d: string): Promise<string | null> => (d ? deps.checkDir(d).catch((e: Error) => e.message) : null);
  const curBad = await usable(current);
  if (curBad) warn(`rehearsal sweep: scratch in ${current} not swept: ${curBad}`);
  const r = await sweep({ run: deps.run, image: deps.image, owner: deps.owner, markUnfinished: deps.markUnfinished, rehearsalDir: deps.image && !curBad ? current : '' });
  if (r.errors.length) warn(`rehearsal sweep: ${r.errors.join('; ')}`);
  const left: string[] = [];
  for (const prev of previous.filter((d) => d !== current)) {
    const bad = await usable(prev);
    const p = bad
      ? { errors: [`not swept: ${bad}`] }
      : deps.image
        ? await sweep({ run: deps.run, image: deps.image, owner: deps.owner, rehearsalDir: prev })
        : { errors: ['no Quietus image to sweep with'] };
    if (p.errors.length) {
      left.push(prev);
      warn(`rehearsal sweep of the earlier dir ${prev}: ${p.errors.join('; ')}`);
    }
  }
  return left;
}
