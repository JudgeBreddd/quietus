/**
 * 0.3.0: one move, tried in a closed stage. Everything runs on copies under scratch: an internal network, no published
 * port, no Docker socket (copy-def.ts). The stack's own folders are only read, so whatever goes wrong here, the old
 * version is as it was.
 *
 * Order: edit the compose text, copy the folders, read the old data, export, start the new version on empty folders,
 * import, carry, read the new data, compare. The caller's `finally` removes the stage (compose down, then sweep).
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type ComposeMount, buildCopyDefinition, forbiddenSource } from '../rehearsal/copy-def.js';
import { dumpToFile, helperArgs } from '../rehearsal/helper.js';
import { redact, stackSecrets } from '../rehearsal/runner.js';
import { ownCompose } from '../rehearsal/sweep.js';
import { redactSecrets } from '../redact.js';
import { carrySql } from './carry.js';
import { type Verdict, compareFiles, comparePg, compareRows, joinVerdicts, strayFiles } from './compare.js';
import { applyMove } from './compose-edit.js';
import type { Move, MoveStep } from './move.js';
import { FILES_SH, type Files, type PgSnapshot, type RowData, type Sql, parseFiles, pgRows, pgSnapshot, psqlArgs, sqliteRows } from './snapshot.js';
import { type Mounted, type SourceDeps, type SourceInput, copySource, envFile, labelArgs, pgLoad, pgReady, pgUser, projectOf, resolveCompose, startOldPg } from './source.js';

export interface MoveInput extends SourceInput {
  move: Move;
  composeText: string;
  /** The text of `.env`, '' when there is none. */
  envText: string;
}
export interface MoveDeps extends SourceDeps {
  /** True for each service that is up (runner.ts settle). */
  settle: (names: string[], services: string[], maxS: number) => Promise<{ service: string; settled: boolean }[]>;
  say?: (line: string) => void;
  /** Tests only: throws at the named step. */
  fault?: (step: Fault) => void;
  /** Called on a pass, while the stage still stands: the real move takes the new folders from here. */
  passed?: (stage: PassedStage) => Promise<void>;
}
export type Fault = 'backup' | 'export' | 'import' | 'compare' | 'copy' | 'start';
/** A database of the new version, and what was in it when nothing could write any more. */
export interface StageDatabase {
  service: string;
  user: string;
  snapshot: PgSnapshot;
}
export interface PassedStage {
  /** Stops every container of the stage, so what is on disk is whole. The databases go last, and say what they hold. */
  stop: () => Promise<StageDatabase[]>;
  /** Each new folder: its copy in the stage, and where it belongs. */
  folders: { service: string; stage: string; from: string | null; to: string }[];
  /** The folders the new version goes on using. */
  kept: string[];
  composeText: string;
  /** Lines `.env` gets on top. */
  envLines: string[];
}
export interface MoveReport extends Verdict {
  /** `waits`: it worked, but something of the owner's would be lost or changed. `failed`: a step did not work. */
  result: 'passed' | 'waits' | 'failed';
  /** The step that failed, in one line. */
  reason: string | null;
  folders: { service: string; from: string | null; to: string }[];
  seconds: number;
  /** Every file and folder on the host the move copies, so its size is known before the real one. */
  sources: string[];
  /** Database files the new version no longer uses. */
  oldFiles: string[];
  /** The last lines a failed script or service printed, secrets masked. */
  output: string[];
}

const EXCHANGE = '/quietus-move';
const EXT = { node: 'js', python3: 'py', sh: 'sh' } as const;
/** An error of a docker call without its command line, which can hold a password. */
const short = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return ((x.stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? (x.message ?? String(e)).split('\n')[0]?.replace(/^Command failed: .*/, 'a docker command failed') ?? '').slice(0, 300);
};

export async function runMove(i: MoveInput, d: MoveDeps): Promise<MoveReport> {
  const t0 = Date.now();
  const say = d.say ?? (() => undefined);
  const { move, id } = i;
  const project = projectOf(id);
  const name = (svc: string): string => `${project}-${svc}`;
  const dir = (...p: string[]): string => path.join(i.scratch, ...p);
  const of = <T extends MoveStep['type']>(t: T) => move.steps.filter((s): s is Extract<MoveStep, { type: T }> => s.type === t);
  let folders: MoveReport['folders'] = [];
  let secrets: string[] = [];
  let output: string[] = [];
  let oldFiles: string[] = [];
  let sources: string[] = [];
  const mask = (l: string): string => redactSecrets(redact(l, secrets));
  const done = (result: MoveReport['result'], reason: string | null, v: Verdict = { same: [], lost: [], refuse: [] }): MoveReport => {
    const why = reason && mask(reason);
    say(`result: ${result}${why ? `: ${why}` : ''}`);
    return { ...v, result, reason: why, folders, seconds: Math.round((Date.now() - t0) / 1000), sources, oldFiles, output: output.map(mask) };
  };
  let at = 'reading the compose file';
  const step = (s: string): void => {
    if (d.signal?.aborted) throw new Error('cancelled');
    at = s;
    say(s);
  };
  const helper = (binds: { source: string; target: string; readonly?: boolean }[], sh: string, ms?: number): Promise<string> => d.run(helperArgs(id, d.image, binds, ['sh', '-c', sh], i.owner), ms);

  /** A script of the author's: what it printed goes into the report when it fails. */
  const script = async (args: string[]): Promise<void> => {
    await d.run(args, 1_800_000).catch((e: { stdout?: string; stderr?: string; message: string }) => {
      output = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.split('\n').filter(Boolean).slice(-40).map((l) => l.slice(0, 500));
      throw new Error(`the script failed: ${output.at(-1) ?? short(e)}`);
    });
  };

  try {
    step('reading the compose file');
    const edit = applyMove(i.composeText, move, i);
    folders = edit.folders;
    await mkdir(dir('x'), { recursive: true, mode: 0o700 });
    await writeFile(dir('new.yml'), edit.text, { mode: 0o600 });
    const passwords = Object.values(edit.passwordVars).map((v) => {
      if (new RegExp(`^\\s*(export\\s+)?${v}\\s*=`, 'm').test(i.envText)) throw new Error(`.env already has a ${v}`);
      return `${v}=${randomBytes(24).toString('hex')}`;
    });
    await writeFile(dir('new.env'), [i.envText.replace(/\n?$/, '\n'), ...passwords, ''].join('\n'), { mode: 0o600 });
    const neu = await resolveCompose(d, id, i.stackDir, dir('new.yml'), ['--env-file', dir('new.env')]);
    secrets = [...stackSecrets(neu), ...passwords.map((p) => p.slice(p.indexOf('=') + 1))];

    step('copying the folders');
    const { config: old, mounts } = await copySource(i, d);
    secrets.push(...stackSecrets(old));
    sources = [...new Set(mounts.map((m) => m.source))];
    const isFile = (m: Mounted): boolean => path.basename(m.copy) === 'f';
    const listFiles = async (p: string): Promise<Files> => parseFiles(await helper([{ source: p, target: '/src', readonly: true }], FILES_SH));

    // The new version's folders: what it keeps is copied once more (the old copy stays as it was), what is new is empty.
    const keptMounts: (Mounted & { stage: string })[] = [];
    const newFolders: Record<string, string> = {};
    const stageMounts: Record<string, Record<string, ComposeMount>> = {};
    for (const [svc, def] of Object.entries(neu.services)) {
      for (const m of def.volumes ?? []) {
        if (m.type !== 'bind' || forbiddenSource(m.source ?? '')) continue;
        const was = mounts.find((x) => x.svc === svc && x.target === m.target && x.source === m.source);
        const base = dir('new', `${svc}-${Object.keys(stageMounts[svc] ?? {}).length}`);
        await mkdir(base, { recursive: true });
        let source = path.join(base, 'd');
        if (was) {
          await helper([{ source: path.dirname(was.copy), target: '/src', readonly: true }, { source: base, target: '/dst' }], 'cp -a /src/. /dst/');
          source = path.join(base, path.basename(was.copy));
          keptMounts.push({ ...was, stage: source });
        } else if (folders.some((f) => f.service === svc && f.to === m.source)) {
          await mkdir(source);
          newFolders[m.source ?? ''] = source;
        }
        else throw new Error(`${svc}: ${m.target} is neither a folder it had nor a new one`);
        (stageMounts[svc] ??= {})[m.target] = { ...m, source };
      }
    }

    // ---- the old data ----
    const pgOld = new Map<string, Awaited<ReturnType<typeof pgSnapshot>>>();
    const sqlOn = (container: string, user: string): Sql => (db, q) => d.run(psqlArgs(container, user, db, q), 1_800_000);
    d.fault?.('export');
    for (const s of of('postgres-major')) {
      step(`${s.service}: reading the old database`);
      const data = mounts.find((m) => m.svc === s.service && folders.some((f) => f.service === s.service && f.from === m.source));
      if (!data) throw new Error(`${s.service}: its data folder is not known`);
      const user = pgUser(old, s.service);
      const c = await startOldPg(d, i, old, s.service, data.copy, data.target);
      pgOld.set(s.service, await pgSnapshot(sqlOn(c, user)));
      step(`${s.service}: exporting`);
      await dumpToFile(c, ['pg_dumpall', '-U', user], dir('x', `${s.service}.sql`), undefined, undefined, d.signal);
      await d.run(['stop', '-t', '60', c], 120_000);
    }

    const exp = of('app-export')[0];
    const imp = of('app-import')[0];
    const helperStep = of('add-service')[0];
    let oldRows: RowData | null = null;
    const v: Verdict[] = [];
    await mkdir(dir('exchange'), { recursive: true });
    await chmod(dir('exchange'), 0o777); // inside a private folder; the app may run as any user
    if (exp && helperStep) {
      step(`${exp.service}: reading the old data`);
      const dropped = of('drop-mount').map((s) => mounts.find((m) => m.svc === s.service && m.target === s.target.replace(/\/+$/, ''))).filter((m) => m !== undefined);
      const dbs: { m: Mounted; file: string }[] = [];
      for (const m of dropped) {
        const files = Object.keys(await listFiles(m.copy));
        const found = (await helper([{ source: m.copy, target: '/src', readonly: true }], `cd /src && find . -type f -exec sh -c 'head -c 15 "$1" | grep -q "^SQLite format 3" && echo "$1"' _ {} ';'`)).split('\n').filter(Boolean).map((f) => f.replace(/^\.\//, ''));
        const others = files.filter((f) => !found.some((x) => f === x || ['-wal', '-shm', '-journal'].some((e) => f === x + e)));
        if (others.length) v.push({ same: [], lost: [], refuse: [`${m.svc}: ${others.length} files in ${m.target} are not a database, and the new version does not get them`] });
        dbs.push(...found.map((file) => ({ m, file })));
      }
      oldFiles = dbs.map((x) => path.basename(x.file));
      const db = dbs[0];
      if (!db || dbs.length !== 1) throw new Error(`${exp.service}: expected one SQLite database in the folders it drops, found ${dbs.length}`);
      // Quietus reads a copy of its own, WAL included: the app's user owns the other one.
      await mkdir(dir('read'), { recursive: true });
      const file = db.file.replace(/["$\x60\\]/g, '\\$&');
      await helper([{ source: db.m.copy, target: '/src', readonly: true }, { source: dir('read'), target: '/dst' }], `for e in '' -wal; do if [ -f "/src/${file}$e" ]; then cat "/src/${file}$e" > "/dst/old.sqlite$e"; fi; done; chmod 0666 /dst/*; chmod 0777 /dst`);
      oldRows = sqliteRows(dir('read', 'old.sqlite'));
      step(`${exp.service}: exporting`);
      const image = i.images[exp.service];
      if (!image) throw new Error(`${exp.service}: its image is not known`);
      const f = `export.${EXT[exp.run]}`;
      await writeFile(dir('exchange', f), exp.script, { mode: 0o644 });
      const def = old.services[exp.service] ?? {};
      await script([
        'run', '--rm', '--network', 'none', '--name', name('export'), ...labelArgs(id, i.owner), '--security-opt', 'no-new-privileges', '--env-file', await envFile(old, exp.service, i.scratch),
        ...(def.user ? ['--user', String(def.user)] : []),
        ...mounts.filter((m) => m.svc === exp.service && !isFile(m)).flatMap((m) => ['--mount', `type=bind,source=${m.copy},target=${m.target}`]),
        '--mount', `type=bind,source=${dir('exchange')},target=${EXCHANGE}`,
        '--entrypoint', exp.run, image, `${EXCHANGE}/${f}`,
      ]);
    }

    // ---- the new version ----
    d.fault?.('import');
    step('building the closed stage');
    const images = Object.fromEntries(Object.entries(neu.services).map(([svc, def]) => [svc, /@sha256:/.test(def.image ?? '') ? (def.image ?? '') : (i.images[svc] ?? '')]));
    const def = buildCopyDefinition({
      id, config: neu, images, scratchDir: i.scratch, mounts: stageMounts,
      extraMounts: imp ? { [imp.service]: [{ type: 'bind', source: dir('exchange'), target: EXCHANGE }] } : {},
    });
    if (def.notRehearsed.length) throw new Error(def.notRehearsed.join('; '));
    for (const x of def.dropped) say(x);
    // The name the runner's cleanup looks for (runner.ts run).
    const file = dir('baseline.json');
    await writeFile(file, JSON.stringify(ownCompose(def.compose as never, i.owner)), { mode: 0o600 });
    const compose = (...a: string[]): Promise<string> => d.run(['compose', '-p', project, '-f', file, ...a], 1_200_000);

    for (const s of of('postgres-major')) {
      step(`${s.service}: loading into the new version`);
      const c = name(s.service);
      const user = pgUser(neu, s.service);
      await compose('up', '-d', '--no-deps', s.service);
      await pgReady(d, c, user, i.settleMaxS);
      await pgLoad(d, c, user, dir('x', `${s.service}.sql`));
      // Read before the app starts, or its own work would look like a difference.
      const before = pgOld.get(s.service);
      if (before) v.push(comparePg(before, await pgSnapshot(sqlOn(c, user))));
      await d.run(['exec', c, 'vacuumdb', '-U', user, '--all', '--analyze-only', '-q'], 3_600_000);
    }

    step('starting the new version');
    const services = Object.keys(neu.services);
    await compose('up', '-d');
    const up = await d.settle(services.map(name), services, i.settleMaxS);
    const down = up.filter((s) => !s.settled).map((s) => s.service);
    if (down.length) output = (await d.run(['logs', '--tail', '40', name(down[0] ?? '')], 60_000).catch(() => '')).split('\n').filter(Boolean);
    if (down.length) throw new Error(`${down.join(', ')} did not start on the moved data`);

    if (imp && helperStep && oldRows) {
      const c = name(imp.service);
      const sql = sqlOn(name(helperStep.name), helperStep.user);
      const kept = keptMounts.filter((m) => !isFile(m));
      const seed = await pgRows(sql, helperStep.database);
      const before = await Promise.all(kept.map((m) => listFiles(m.stage)));
      step(`${imp.service}: importing`);
      const f = `import.${EXT[imp.run]}`;
      await writeFile(dir('exchange', f), imp.script, { mode: 0o644 });
      await script(['exec', c, imp.run, `${EXCHANGE}/${f}`]);
      for (const s of of('carry')) {
        step(`carrying ${s.table}`);
        const types = Object.fromEntries((await sql(helperStep.database, `select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = '${s.table}'`)).split('\n').filter(Boolean).map((l) => l.split('\x1f') as [string, string]));
        const q = carrySql(s, oldRows, await pgRows(sql, helperStep.database), types);
        if (!q) continue;
        await writeFile(dir('x', 'carry.sql'), q.sql, { mode: 0o600 });
        const db = name(helperStep.name);
        await d.run(['cp', dir('x', 'carry.sql'), `${db}:/tmp/carry.sql`], 60_000);
        await d.run(['exec', db, 'sh', '-c', 'psql -X -q -1 -v ON_ERROR_STOP=1 -U "$1" -d "$2" -f /tmp/carry.sql; r=$?; rm -f /tmp/carry.sql; exit $r', 'sh', helperStep.user, helperStep.database], 600_000);
        say(`${s.table}: ${q.rows} rows`);
      }
      step('comparing');
      const after = await pgRows(sql, helperStep.database);
      v.push(compareRows(oldRows, after, seed));
      for (const [n, m] of kept.entries()) {
        const now = await listFiles(m.stage);
        v.push(compareFiles(`${m.svc}: ${m.target}`, before[n] ?? {}, now));
        const stray = strayFiles(`${m.svc}: ${m.target}`, before[n] ?? {}, now, after);
        if (stray) v.push({ same: [], lost: [], refuse: [stray] });
      }
    }
    d.fault?.('compare');
    const all = joinVerdicts(...v);
    if (all.refuse.length) return done('waits', all.refuse[0] ?? null, all);
    if (d.passed) {
      step('putting the new folders in place');
      await d.passed({
        stop: async () => {
          const dbs = [...of('postgres-major').map((s) => ({ service: s.service, user: pgUser(neu, s.service) })), ...of('add-service').map((s) => ({ service: s.name, user: s.user }))];
          const apps = services.filter((s) => !dbs.some((x) => x.service === s));
          if (apps.length) await compose('stop', '-t', '60', ...apps);
          const held: StageDatabase[] = [];
          for (const x of dbs) held.push({ ...x, snapshot: await pgSnapshot(sqlOn(name(x.service), x.user)) });
          await compose('stop', '-t', '60');
          return held;
        },
        folders: folders.map((f) => ({ ...f, stage: newFolders[f.to] ?? '' })),
        kept: [...new Set(keptMounts.map((m) => m.source))],
        composeText: edit.text,
        envLines: passwords,
      });
    }
    return done('passed', null, all);
  } catch (e) {
    return done('failed', `${at}: ${short(e)}`);
  }
}


