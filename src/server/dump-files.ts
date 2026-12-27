/** What backups.ts (taking and restoring a backup) and backup-proof.ts (trying one out) both need: a backup's files and how they are loaded. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { BackupDriver } from '../shared/types.js';
import type { DockerApi } from './docker.js';
import { mysqlRestoreCommand } from './rehearsal/mounts.js';

export const MANIFEST = 'manifest.json';
// ponytail: listings are held in memory; a folder of millions of files would need a streamed compare.
export const LISTING_MAX = 512 * 1024 * 1024;


/** R17: what a database backup's manifest lists: one SQL file (MySQL: the dump; Postgres: the globals) and Postgres's archive per database. */
export interface DumpFiles {
  sql: string;
  databases: Array<{ name: string; file: string }>;
}

/** `zstd -dc file`: its stdout, and its exit code once it closed (1 when it could not start; null when killed). */
export function zstdOut(file: string): { stdout: NodeJS.ReadableStream & { destroy(): void }; closed: Promise<number | null> } {
  const z = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>((resolve) => {
    z.on('close', resolve);
    z.on('error', () => resolve(1));
  });
  return { stdout: z.stdout, closed };
}

/**
 * MySQL 8 refuses to drop its own `mysql` database, a line `--all-databases --add-drop-database` always writes, so no such
 * dump would load. Without it the tables in there are still dropped and made again one by one.
 */
const DROP_MYSQL = '\n/*!40000 DROP DATABASE IF EXISTS `mysql`*/;';

/** The bytes of `input` less every `text`, also where two chunks split it. Bytes, not lines: a dump holds raw binary values. */
export async function* without(input: AsyncIterable<Buffer>, text: string): AsyncGenerator<Buffer> {
  const cut = Buffer.from(text);
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    rest = Buffer.concat([rest, chunk]);
    for (let at = rest.indexOf(cut); at >= 0; at = rest.indexOf(cut)) {
      yield rest.subarray(0, at);
      rest = rest.subarray(at + cut.length);
    }
    const sure = Math.max(0, rest.length - cut.length + 1);
    yield rest.subarray(0, sure);
    rest = rest.subarray(sure);
  }
  yield rest;
}

/**
 * Runs `cmd` with the file on stdin (less the text `without`, or through `keep`, line by line, when given) and returns stdout; non-zero exit throws
 * with stderr. After `timeoutMs` the child is killed, `onTimeout` runs (a helper container is removed by name) and it
 * throws, so a hung load never holds the stack lock forever.
 */
export async function runWithInput(
  cmd: string,
  args: string[],
  filePath: string,
  failure: string,
  opts: { keep?: (line: string) => boolean; without?: string; timeoutMs?: number; onTimeout?: () => Promise<void>; stillRunning?: string; zstd?: boolean } = {},
): Promise<string> {
  const { keep } = opts;
  // R17: a zstd file is fed as zstd writes it out, never unpacked to disk or memory first.
  const z = opts.zstd ? zstdOut(filePath) : null;
  const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill('SIGKILL');
      }, opts.timeoutMs)
    : null;
  let out = '';
  let errText = '';
  // Decoded by the stream: a name such as `Café.txt` may be split between two chunks.
  proc.stdout.setEncoding('utf8').on('data', (d: string) => {
    if (out.length < LISTING_MAX) out += d;
  });
  proc.stderr.setEncoding('utf8').on('data', (d: string) => {
    errText += d;
  });
  let exited = false;
  const closed = new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => {
      exited = true;
      proc.stdin.emit('drain');
      resolve(code);
    });
  });
  proc.stdin.on('error', () => undefined); // a process that exits early closes its stdin; its exit code reports why
  const write = async (data: string | Buffer) => {
    if (!proc.stdin.write(data) && !exited) await new Promise((r) => proc.stdin.once('drain', r));
  };
  const feed = (async () => {
    const input = z ? z.stdout : fs.createReadStream(filePath);
    const source = keep ? readline.createInterface({ input, crlfDelay: Infinity }) : opts.without ? without(input as AsyncIterable<Buffer>, opts.without) : input;
    for await (const piece of source as AsyncIterable<string | Buffer>) {
      if (exited) break;
      if (typeof piece !== 'string') await write(piece);
      else if (keep!(piece)) await write(`${piece}\n`);
    }
    input.destroy();
    // A file zstd could not read to its end was fed only in part: the reader is killed, never left to succeed on half.
    if (z && !exited && (await z.closed) !== 0) {
      proc.kill('SIGKILL');
      throw new Error(`${failure}: ${path.basename(filePath)} cannot be read back, so it is damaged or cut short`);
    }
    proc.stdin.end();
  })();
  let code: number | null;
  try {
    [code] = await Promise.all([closed, feed.catch((err: unknown) => (proc.kill(), Promise.reject(err)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut) {
    await opts.onTimeout?.();
    const min = Number((opts.timeoutMs! / 60_000).toPrecision(2));
    throw new Error(`${failure}: no result after ${min} min (the restore time limit in Settings), so it was stopped${opts.stillRunning ? `; ${opts.stillRunning}` : ''}`);
  }
  if (code !== 0) throw new Error(`${failure} (exit ${code}): ${errText.trim()}`);
  return out;
}

/**
 * pg_dumpall --clean drops and recreates every role, including the one psql restores as, which Postgres refuses
 * ("current user cannot be dropped") and ON_ERROR_STOP turns into a failed restore (R05). Those two lines, and only for
 * that role, are left out; its ALTER ROLE line still applies.
 */
export function notOwnRoleLine(user: string): (line: string) => boolean {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = `(?:${esc(user)}|"${esc(user.replace(/"/g, '""'))}")`;
  const own = new RegExp(`^(?:DROP ROLE(?: IF EXISTS)?|CREATE ROLE) ${name};$`);
  return (line) => !own.test(line);
}

/**
 * Loads a dump into the running database container; psql, pg_restore and the mysql client stop at the first error,
 * so exit 0 means it all applied. `artifact` is the backup's manifest, or one SQL file from before R17.
 */
export async function loadDatabase(docker: Pick<DockerApi, 'execInContainer'>, driver: BackupDriver, target: { name: string; user: string }, artifact: string, timeoutMs: number): Promise<void> {
  const { user } = target;
  const psql = ['exec', '-i', target.name, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', 'postgres'];
  const failure = 'Database restore failed';
  const dump = path.basename(artifact) === MANIFEST ? (JSON.parse(fs.readFileSync(artifact, 'utf8')) as { dump: DumpFiles }).dump : null;
  const sqlFile = dump ? path.join(path.dirname(artifact), dump.sql) : artifact;
  const zstd = sqlFile.endsWith('.zst');
  if (driver !== 'postgres') {
    // The mysql client already stops at the first error when reading from stdin. Same credentials as the backup.
    await runWithInput('docker', ['exec', '-i', target.name, ...mysqlRestoreCommand()], sqlFile, failure, { timeoutMs, zstd, without: DROP_MYSQL, stillRunning: `the mysql client may still be running inside ${target.name}` });
  } else if (!dump) {
    await runWithInput('docker', psql, sqlFile, failure, { timeoutMs, zstd, keep: notOwnRoleLine(user), stillRunning: `psql may still be running inside ${target.name}` });
  } else {
    // Globals first: a role or tablespace that exists is not created again (its ALTER lines still apply).
    const { stdout } = await docker.execInContainer(target.name, ['psql', '-U', user, '-d', 'postgres', '-At', '-c', "select 'ROLE ' || rolname from pg_roles union all select 'TABLESPACE ' || spcname from pg_tablespace"], 60_000);
    const have = new Set(stdout.split('\n'));
    const keep = (line: string) => {
      const m = /^CREATE (ROLE|TABLESPACE) ("(?:[^"]|"")+"|[^\s;]+)/.exec(line);
      return !m || !have.has(`${m[1]} ${m[2]!.replace(/^"|"$/g, '').replace(/""/g, '"')}`);
    };
    await runWithInput('docker', psql, sqlFile, failure, { timeoutMs, zstd, keep, stillRunning: `psql may still be running inside ${target.name}` });
    for (const d of dump.databases) {
      // A database is dropped and created again from its archive; postgres and template1 cannot be dropped, so their objects are.
      const where = d.name === 'postgres' || d.name === 'template1' ? ['-d', d.name] : ['--create', '-d', 'postgres'];
      const cmd = ['exec', '-i', target.name, 'pg_restore', '--clean', '--if-exists', '--exit-on-error', '-U', user, ...where];
      await runWithInput('docker', cmd, path.join(path.dirname(artifact), d.file), `${failure} at database ${d.name}`, { timeoutMs, zstd: true, stillRunning: `pg_restore may still be running inside ${target.name}` });
    }
  }
}
