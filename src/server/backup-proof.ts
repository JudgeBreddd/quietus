/**
 * U03: tries a backup out. The dump is loaded into a throwaway database container of the same image, the archives are
 * unpacked into an empty folder, and what arrived is counted against what the backup holds. The live stack is only
 * read (its image id, its command), and nothing of the copy stays.
 */
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { redactSecrets } from '../shared/redact.js';
import type { BackupDriver, BackupMount, BackupProof, ContainerRecord } from '../shared/types.js';
import type { DockerApi } from './docker.js';
import { type DumpFiles, LISTING_MAX, loadDatabase, runWithInput, zstdOut } from './dump-files.js';
import { PG_TABLE_COUNT, scanDump, tableCountCommand } from './rehearsal/mounts.js';
import { helperOwnerLabel } from './sandbox.js';

const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;
/** A proof's temp folder in the backups folder; what a crash left is removed at the next start. */
export const PROOF_DIR_PREFIX = '.proof-';

/** The backup itself is bad: it did not load, or something is missing. Everything else that goes wrong is "not tried". */
export class ProofFailed extends Error {}
class NotTried extends Error {}

export interface ProofInput {
  docker: Pick<DockerApi, 'inspectContainer' | 'execInContainer'>;
  backupsDir: string;
  /** Free bytes where a folder lies. */
  freeBytes: (dir: string) => number;
  driver: BackupDriver;
  /** The backup's manifest.json; its files lie beside it. */
  manifest: string;
  /** The live database container a dump came from; null when the stack has none now. */
  target: ContainerRecord | null;
  /** The image an earlier try of this backup used. */
  image?: string;
  /** From the shelf (the weekly try), not just taken. */
  stored: boolean;
  limitMs: number;
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One line of a tool's output: its first error, never the line of the dump it quotes below it. */
function why(e: unknown): string {
  const lines = text(e).split('\n').map((l) => l.trim()).filter(Boolean);
  return redactSecrets(lines.find((l) => /error|fatal/i.test(l)) ?? lines[0] ?? 'no reason given').slice(0, 300);
}

/** Removes a folder unpacked from an archive, whatever modes its folders came with. */
export function removeTree(dir: string): void {
  const open = (d: string) => {
    fs.chmodSync(d, 0o700);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name));
  };
  try {
    open(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[quietus] could not remove ${dir}: ${text(err)}`);
  }
}

/** Never throws: what went wrong is the answer. */
export async function proveBackup(input: ProofInput): Promise<BackupProof> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), input.limitMs);
  let image: string | undefined;
  const answer = (state: BackupProof['state'], detail: string): BackupProof => ({ state, detail, at: new Date().toISOString(), ...(image ? { image } : {}) });
  try {
    const { dump, mounts = [] } = JSON.parse(fs.readFileSync(input.manifest, 'utf8')) as { dump?: DumpFiles; mounts?: BackupMount[] };
    const done: string[] = [];
    if (dump) {
      done.push(await proveDump(input, dump, stop.signal, (id) => (image = id)));
    }
    let entries = 0;
    for (const m of mounts) entries += await proveArchive(input, m, stop.signal);
    if (mounts.length) done.push(`${mounts.length} ${mounts.length === 1 ? 'folder' : 'folders'} unpacked (${entries} files and folders)`);
    return done.length ? answer('restored', done.join('; ')) : answer('not-tried', 'it holds nothing Quietus can load');
  } catch (err) {
    if (stop.signal.aborted) return answer('not-tried', `not finished within ${Number((input.limitMs / 60_000).toPrecision(2))} min`);
    return err instanceof ProofFailed ? answer('failed', err.message) : answer('not-tried', why(err));
  } finally {
    clearTimeout(timer);
  }
}

/** How many bytes a zstd file unpacks to, each chunk also written to `to` when given. A damaged or cut file fails. */
async function unpackedSize(file: string, name: string, signal: AbortSignal, to?: Writable): Promise<number> {
  if (!fs.existsSync(file)) throw new ProofFailed(`${name} is missing from the backup`);
  signal.throwIfAborted();
  const z = zstdOut(file);
  const onStop = () => void z.stdout.destroy();
  signal.addEventListener('abort', onStop);
  // tar may stop reading early; its exit code says whether that was right.
  to?.on('error', () => undefined);
  let bytes = 0;
  try {
    for await (const chunk of z.stdout as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (to?.writable && !to.write(chunk)) {
        await new Promise<void>((resolve) => {
          to.once('drain', resolve);
          to.once('close', resolve);
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', onStop);
    to?.end();
  }
  signal.throwIfAborted();
  if ((await z.closed) !== 0) throw new ProofFailed(`${name} cannot be read back, so it is damaged or cut short`);
  return bytes;
}

/** `a/b/` and `./a/b` alike. */
const plain = (entry: string): string => entry.split('/').filter((p) => p && p !== '.').join('/');

/** Unpacks one folder's archive into an empty folder and looks for every entry; returns how many there are. */
async function proveArchive(input: ProofInput, m: BackupMount, signal: AbortSignal): Promise<number> {
  const file = path.join(path.dirname(input.manifest), m.file);
  const name = `the archive of ${m.destination} (${m.service})`;
  // One pass gives the names and the unpacked size (`mounts[].bytes` misses the holes of a sparse file).
  const tar = spawn('tar', ['--quoting-style=literal', '-tf', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let listing = '';
  tar.stdout.setEncoding('utf8').on('data', (d: string) => {
    if (listing.length < LISTING_MAX) listing += d;
  });
  const listed = new Promise<number | null>((resolve) => {
    tar.on('close', resolve);
    tar.on('error', () => resolve(null));
  });
  let bytes: number;
  try {
    bytes = await unpackedSize(file, name, signal, tar.stdin);
  } catch (err) {
    tar.kill();
    throw err;
  }
  if ((await listed) !== 0) throw new ProofFailed(`${name} cannot be read back, so it is damaged or cut short`);
  const expected = new Set(listing.split('\n').map(plain).filter(Boolean));
  if (input.freeBytes(input.backupsDir) < bytes + GB) throw new NotTried(`too little free space where backups are written to unpack ${name}`);

  const dir = path.join(input.backupsDir, `${PROOF_DIR_PREFIX}${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    // The archive was just read to its end, so an error here is this disk's or this user's, not the backup's.
    await execFileAsync('tar', ['--zstd', '--no-same-owner', '-xf', file, '-C', dir], { signal, maxBuffer: LISTING_MAX }).catch((e: { stderr?: string }) => {
      throw new NotTried(`${name} could not be unpacked here: ${why(new Error(e.stderr || text(e)))}`);
    });
    const { stdout } = await execFileAsync('find', [dir, '-mindepth', '1', '-printf', '%P\\n'], { signal, maxBuffer: LISTING_MAX });
    const got = new Set(stdout.split('\n').map(plain));
    const missing = [...expected].filter((e) => !got.has(e));
    if (missing.length && new Set([...expected].map((e) => e.toLowerCase())).size < expected.size) throw new NotTried(`${name} holds names that differ only in case, which this disk cannot keep apart`);
    if (missing.length) throw new ProofFailed(`${missing.length} of ${expected.size} entries of ${name} did not come out of it, ${missing[0]} for one`);
    return expected.size;
  } finally {
    removeTree(dir);
  }
}

/** A config file mounted into the live database that the copy starts without: a load that fails may be about that. */
const configMount = (c: ContainerRecord) =>
  c.mounts.find((m) => /^\/(etc|usr|opt|docker-entrypoint)/.test(m.destination) && !/^\/etc\/(localtime|timezone)$/.test(m.destination))?.destination;

/** What a load says when the copy, not the dump, is the problem. */
const COPY_PROBLEM = /no space left|server closed the connection|lost connection|gone away|shared_preload_libraries|unrecognized configuration parameter|could not access file|can only create extension/i;

/** Loads the dump into a new container of the database's own image and counts the tables. */
async function proveDump(input: ProofInput, dump: DumpFiles, signal: AbortSignal, used: (image: string) => void): Promise<string> {
  const { docker, target } = input;
  if (input.driver !== 'postgres' && input.driver !== 'mysql') throw new NotTried(`a ${input.driver} dump has no database to load it into`);
  if (!target) throw new NotTried('the stack has no database container now');
  const live = await docker.inspectContainer(target.name).catch(() => null);
  if (!live?.Image) throw new NotTried(`Docker did not say which image ${target.name} runs`);
  const here = (id: string) => execFileAsync('docker', ['image', 'inspect', '-f', '{{.Id}}', id], { signal, timeout: 30_000 }).then(() => true, () => false);
  const own = input.image && (await here(input.image)) ? input.image : null;
  const image = own ?? live.Image;
  used(image);

  const folder = path.dirname(input.manifest);
  let bytes = 0;
  for (const f of [dump.sql, ...dump.databases.map((d) => d.file)]) bytes += await unpackedSize(path.join(folder, f), f, signal);
  // The copy's data lies on Docker's disk, which every container shares: `/` of this container is on it too.
  if (input.freeBytes('/') < 3 * bytes + GB) throw new NotTried("too little free space on Docker's disk to load the dump into a copy");

  const pg = input.driver === 'postgres';
  const user = target.envHints.POSTGRES_USER || 'postgres';
  const name = `quietus-proof-${crypto.randomUUID().slice(0, 8)}`;
  // Made up for this one container, never the live one; it has no network and lives for minutes.
  const password = crypto.randomBytes(18).toString('hex');
  const env = pg ? [`POSTGRES_USER=${user}`, `POSTGRES_PASSWORD=${password}`] : [`MYSQL_ROOT_PASSWORD=${password}`];
  const remove = () => execFileAsync('docker', ['rm', '-f', '-v', name], { timeout: 60_000 }).then(() => undefined, () => undefined);
  // At the time limit the container goes, and with it whatever still runs inside.
  const onStop = () => void remove();
  signal.addEventListener('abort', onStop);
  try {
    await execFileAsync(
      'docker',
      [
        'run', '-d', '--pull', 'never', '--name', name, '--label', 'quietus.helper=proof', '--label', helperOwnerLabel(), '--network', 'none', '--no-healthcheck',
        '--memory', '2g', '--shm-size', '256m', '--pids-limit', '512', '--security-opt', 'no-new-privileges', ...env.flatMap((e) => ['-e', e]), image, ...(live.Config?.Cmd ?? []),
      ],
      { signal, timeout: 120_000 },
    ).catch((e: { stderr?: string }) => {
      throw new NotTried(`the copy of the database did not start: ${why(new Error(e.stderr || 'Docker gave no reason'))}`);
    });
    await untilReady(docker, name, pg ? ['pg_isready', '-q', '-h', '127.0.0.1', '-U', user] : ['sh', '-c', '$(command -v mariadb-admin || command -v mysqladmin) ping -h127.0.0.1 --silent'], signal);

    try {
      await loadDatabase(docker, input.driver, { name, user }, input.manifest, input.limitMs);
    } catch (err) {
      const reason = why(new Error(text(err).replace(/^Database restore failed( at database [^\n]*?)? \(exit \d+\): /, '')));
      const state = (await docker.inspectContainer(name).catch(() => null))?.State;
      if (state?.Status !== 'running' || state.OOMKilled || COPY_PROBLEM.test(text(err))) throw new NotTried(`the copy of the database could not take the dump: ${reason}`);
      const config = configMount(target);
      if (config) throw new NotTried(`the copy of the database runs without the mounted ${config}, and the dump did not load: ${reason}`);
      if (input.stored && !own) throw new NotTried(`the dump did not load into the image the stack runs now, which may not be the one it came from: ${reason}`);
      throw new ProofFailed(`the dump did not load into a new ${pg ? 'Postgres' : 'MySQL or MariaDB'} of the same image: ${reason}`);
    }

    let tables = 0;
    const compare = (inDump: number, stdout: string, where: string) => {
      const n = Number(stdout.trim() || NaN);
      if (!Number.isInteger(n)) throw new NotTried(`the tables of the copy${where} could not be counted`);
      if (n < inDump) throw new ProofFailed(`the dump holds ${inDump} tables${where}, and ${n} arrived`);
      tables += inDump;
    };
    if (pg) {
      for (const d of dump.databases) {
        const toc = await runWithInput('docker', ['exec', '-i', name, 'pg_restore', '-l'], path.join(folder, d.file), `the contents of database ${d.name} could not be listed`, { zstd: true, timeoutMs: input.limitMs });
        const inDump = toc.split('\n').filter((l) => /^\d+; \d+ \d+ TABLE (?!DATA |ATTACH )/.test(l)).length;
        compare(inDump, (await docker.execInContainer(name, ['psql', '-U', user, '-d', d.name, '-At', '-c', PG_TABLE_COUNT], 60_000)).stdout, ` in database ${d.name}`);
      }
      return `${dump.databases.length} ${dump.databases.length === 1 ? 'database' : 'databases'} loaded, ${tables} tables`;
    }
    const z = zstdOut(path.join(folder, dump.sql));
    const scan = await scanDump(readline.createInterface({ input: z.stdout, crlfDelay: Infinity }), 'mysql');
    compare(scan.tables, (await docker.execInContainer(name, tableCountCommand('mysql'), 60_000)).stdout, '');
    return `the dump loaded, ${tables} tables`;
  } finally {
    signal.removeEventListener('abort', onStop);
    await remove();
  }
}

/** Until the copy answers on TCP (the images' first-start server listens on a socket only), at most 2 minutes. */
async function untilReady(docker: ProofInput['docker'], name: string, ask: string[], signal: AbortSignal): Promise<void> {
  const end = Date.now() + 120_000;
  for (;;) {
    signal.throwIfAborted();
    if (await docker.execInContainer(name, ask, 10_000).then(() => true, () => false)) return;
    const state = (await docker.inspectContainer(name).catch(() => null))?.State;
    if (state?.Status !== 'running') {
      const log = await execFileAsync('docker', ['logs', '--tail', '20', name], { timeout: 10_000 }).then((r) => `${r.stdout}\n${r.stderr}`, () => '');
      throw new NotTried(`the database does not start by itself, without its folders and settings${log.trim() ? `: ${why(new Error(log))}` : ''}`);
    }
    if (Date.now() > end) throw new NotTried('the copy of the database did not answer within 2 minutes');
    await new Promise((r) => setTimeout(r, 1_000));
  }
}
