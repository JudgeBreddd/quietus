/**
 * 0.3.0: a copy of a stack's folders, taken without stopping or writing to it. A folder of a stopped app is copied as it
 * is. A running Postgres is exported and loaded into its own version again; other files are copied until two readings of
 * every SQLite file agree.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type ComposeConfig, REHEARSAL_LABEL, REHEARSAL_PREFIX, forbiddenSource } from '../rehearsal/copy-def.js';
import { type DockerRun, dumpToFile, hashedCopyScript, helperArgs } from '../rehearsal/helper.js';
import { imageDbKind } from '../rehearsal/mounts.js';
import { envEntries } from '../rehearsal/networks.js';

export interface SourceInput {
  id: string;
  owner: string;
  stackDir: string;
  composeFile: string;
  scratch: string;
  maxCopyMb: number;
  settleMaxS: number;
  /** service -> the image it runs now, by digest. */
  images: Record<string, string>;
  /** service -> its container, for each service that is running now. */
  running: Record<string, string>;
}
export interface SourceDeps {
  run: DockerRun;
  image: string;
  signal?: AbortSignal;
}
export interface Mounted {
  svc: string;
  target: string;
  source: string;
  /** The copy: `<scratch>/old/<n>/d` for a folder, `/f` for a file. */
  copy: string;
}

export const projectOf = (id: string): string => `${REHEARSAL_PREFIX}${id}`;
export const envOf = (c: ComposeConfig, svc: string): Record<string, string> => Object.fromEntries(envEntries(c.services[svc]?.environment as never));
export const pgUser = (c: ComposeConfig, svc: string): string => envOf(c, svc).POSTGRES_USER || 'postgres';
export const labelArgs = (id: string, owner: string): string[] => ['--label', `${REHEARSAL_LABEL}=${id}`, '--label', `${REHEARSAL_LABEL}.owner=${owner}`];

export async function resolveCompose(d: SourceDeps, id: string, stackDir: string, file: string, env: string[] = []): Promise<ComposeConfig> {
  return JSON.parse(await d.run(['compose', '-p', projectOf(id), '--project-directory', stackDir, ...env, '-f', file, 'config', '--format', 'json'], 120_000)) as ComposeConfig;
}

/** The environment of a service in a private file, never on a command line. `$$` is Compose's own `$`. */
export async function envFile(c: ComposeConfig, svc: string, scratch: string): Promise<string> {
  const f = path.join(scratch, `${svc}.env`);
  await writeFile(f, Object.entries(envOf(c, svc)).filter(([, v]) => !v.includes('\n')).map(([k, v]) => `${k}=${v.replaceAll('$$', '$')}\n`).join(''), { mode: 0o600 });
  return f;
}

export async function pgReady(d: SourceDeps, container: string, user: string, maxS: number): Promise<void> {
  // Over TCP: the image's own first start answers on the socket while it is still setting up.
  for (let n = 0; n < maxS; n++) {
    if (d.signal?.aborted) throw new Error('cancelled');
    if (await d.run(['exec', container, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', user], 30_000).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('the database did not start');
}

/** What a fresh Postgres already has when the dump arrives. */
const EXPECTED = /^ERROR: {2}(role|database) "[^"]+" already exists$/;

export async function pgLoad(d: SourceDeps, container: string, user: string, dump: string): Promise<void> {
  await d.run(['cp', dump, `${container}:/tmp/quietus.sql`], 1_800_000);
  const out = await d.run(['exec', container, 'sh', '-c', 'psql -X -q -U "$1" -d postgres -f /tmp/quietus.sql 2>&1 >/dev/null; rm -f /tmp/quietus.sql', 'sh', user], 3_600_000);
  const bad = out.split('\n').map((l) => l.replace(/^psql:[^ ]+: /, '')).filter((l) => /ERROR|FATAL|PANIC/.test(l) && !EXPECTED.test(l));
  if (bad.length) throw new Error(`${bad.length} errors while loading, the first: ${bad[0]?.slice(0, 200)}`);
}

/** The version the data was written by, on a folder of its own and with no network. */
export async function startOldPg(d: SourceDeps, i: SourceInput, c: ComposeConfig, svc: string, folder: string, target: string): Promise<string> {
  const image = i.images[svc];
  if (!image) throw new Error(`${svc}: its image is not known`);
  const container = `${projectOf(i.id)}-${svc}-old`;
  await d.run(['run', '-d', '--name', container, '--network', 'none', ...labelArgs(i.id, i.owner), '--env-file', await envFile(c, svc, i.scratch), '--mount', `type=bind,source=${folder},target=${target}`, image], 600_000);
  await pgReady(d, container, pgUser(c, svc), i.settleMaxS);
  return container;
}

export async function copySource(i: SourceInput, d: SourceDeps): Promise<{ config: ComposeConfig; mounts: Mounted[] }> {
  const config = await resolveCompose(d, i.id, i.stackDir, i.composeFile);
  const helper = (binds: { source: string; target: string; readonly?: boolean }[], sh: string): Promise<string> => d.run(helperArgs(i.id, d.image, binds, ['sh', '-c', sh], i.owner));
  const mounts: Mounted[] = [];
  for (const [svc, def] of Object.entries(config.services)) {
    const db = imageDbKind(def.image ?? '');
    for (const m of def.volumes ?? []) {
      if (d.signal?.aborted) throw new Error('cancelled');
      if (m.type === 'tmpfs' || (m.type === 'bind' && forbiddenSource(m.source ?? '')?.startsWith('is under'))) continue;
      // ponytail: folders only. A named volume needs `volume inspect` and a volume to move to; add it when a stack has one.
      if (m.type !== 'bind' || !m.source) throw new Error(`${svc}: ${m.target} is a named volume, which a move cannot copy yet`);
      const holds = forbiddenSource(m.source);
      if (holds) throw new Error(`${svc}: ${m.source} ${holds}`);
      const copy = path.join(i.scratch, 'old', String(mounts.length));
      await mkdir(copy, { recursive: true });
      const live = i.running[svc];
      if (live && db === 'postgres' && m.target.startsWith('/var/lib/postgresql')) {
        const dump = path.join(i.scratch, `${svc}.live.sql`);
        await dumpToFile(live, ['pg_dumpall', '-U', pgUser(config, svc)], dump, undefined, i.maxCopyMb * 1024 * 1024 * 4, d.signal);
        await mkdir(path.join(copy, 'd'));
        const c = await startOldPg(d, i, config, svc, path.join(copy, 'd'), m.target);
        await pgLoad(d, c, pgUser(config, svc), dump);
        await d.run(['stop', '-t', '60', c], 120_000);
        await d.run(['rm', c], 60_000);
        mounts.push({ svc, target: m.target, source: m.source, copy: path.join(copy, 'd') });
        continue;
      }
      if (live && (db === 'mysql' || db === 'mongo' || db === 'influx')) throw new Error(`${svc}: a running ${db} database cannot be copied for a move yet`);
      const mb = Number(/^\d+/.exec(await helper([{ source: m.source, target: '/src', readonly: true }], 'timeout 150 du -sm /src'))?.[0] ?? Number.NaN);
      if (!(mb <= i.maxCopyMb)) throw new Error(`${svc}: ${m.target} is ${Number.isNaN(mb) ? 'too big to measure' : `${mb} MB`}, over the copy limit of ${i.maxCopyMb} MB`);
      const script = hashedCopyScript('find /dst -mindepth 1 -delete; if [ -d /src ]; then cp -a /src /dst/d; else cp -a /src /dst/f; fi');
      let same = false;
      for (let n = 0; n < 3 && !same; n++) same = (await helper([{ source: m.source, target: '/src', readonly: true }, { source: copy, target: '/dst' }], script)).trim().endsWith('same');
      if (!same) throw new Error(`${svc}: ${m.target} kept changing while it was copied`);
      mounts.push({ svc, target: m.target, source: m.source, copy: path.join(copy, (await helper([{ source: copy, target: '/dst', readonly: true }], 'ls /dst')).trim()) });
    }
  }
  return { config, mounts };
}
