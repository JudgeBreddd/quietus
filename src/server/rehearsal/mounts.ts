/**
 * C01 branch 3: what each live mount becomes in a rehearsal copy (spec-phase-13 § a2, § a3).
 * Pure: the caller measures the mounts (helper.ts) and runs the steps; this file only decides.
 *
 * | Class     | Copy gets                                                                 |
 * |-----------|---------------------------------------------------------------------------|
 * | `skip`    | nothing; the copy is `not rehearsed` (shared volume, forbidden path,      |
 * |           | socket inside, undumpable database, contents unknown)                      |
 * | `file`    | a copy of the file in scratch                                              |
 * | `db-dump` | an empty scratch dir, loaded at first start from a dump of the live db     |
 * | `copy`    | a full copy in scratch (at most `rehearsal_copy_max_mb`)                   |
 * | `overlay` | a local-driver overlay volume: live dir as read-only lower, scratch upper  |
 * | `empty`   | an empty scratch dir: a redis cache starts empty (setting `rehearsalRedisPrimaryStacks`) |
 *
 * The output plugs into copy-def.ts: `mounts` and `extraMounts` of `CopyDefInput`.
 */
import path from 'node:path';
import { REHEARSAL_PREFIX, forbiddenSource } from './copy-def.js';
import type { ComposeMount } from './copy-def.js';

export type MountClass = 'file' | 'db-dump' | 'copy' | 'overlay' | 'empty' | 'skip';
export type DbEngine = 'postgres' | 'mysql';
/** What a mount looks like it holds: a dumpable engine, another database server, or sqlite files. */
export type DbKind = DbEngine | 'mongo' | 'redis' | 'influx' | 'other-db' | 'sqlite';

/** What the measure helper saw inside the source (helper.ts `measure`). */
export interface MountSniff {
  /** Paths of database-looking files found (`SNIFF_MARKERS`, then up to 200 from `SNIFF_SQLITE`). */
  hits: string[];
  /** A socket or device node somewhere under the source (e.g. a symlink to /run or /dev). */
  special: boolean;
  /** `stat -f -c %T` of the source. */
  fsType: string;
  /** The search finished within its time limit; false = what is inside is not known. */
  complete: boolean;
}

export interface LiveMount {
  svc: string;
  target: string;
  type: 'bind' | 'volume';
  /** Bind source, or the volume name. */
  source: string;
  /** Host path of the data: the bind source, or the volume's Mountpoint. */
  hostPath: string;
  /** `realpath` of the host path where Quietus can resolve it (a symlinked bind source). */
  realPath?: string;
  /** A named volume's `driver_opts` device (a local volume bound to a host path). */
  device?: string;
  isFile: boolean;
  /** `du -sm`; null = could not be measured. */
  sizeMb: number | null;
  /** `du` ran out of time: the mount is too big to copy. */
  sizeTimedOut?: boolean;
  sniff: MountSniff;
  /** Other compose projects whose containers use this named volume. */
  sharedWith: string[];
}

export interface ServiceFacts {
  /** Image name as the live stack runs it (tag or digest form). */
  image: string;
  /** Names (never values) of the live container's environment variables. */
  envKeys: string[];
}

export type MountStep =
  /** `sqlite`: the advisory line, cleared by runSteps when a hashed copy proves the files did not change meanwhile. */
  | { kind: 'copy'; svc: string; target: string; from: string; to: string; isFile: boolean; sqlite?: string }
  | { kind: 'empty'; svc: string; target: string; to: string }
  | { kind: 'overlay'; svc: string; target: string; volume: string; lower: string; upper: string; work: string }
  | { kind: 'dump'; svc: string; engine: DbEngine; dir: string; file: string; loadScript: string };

export interface MountPlan {
  /** service -> target -> replacement (copy-def `mounts`). */
  mounts: Record<string, Record<string, ComposeMount>>;
  /** service -> dump and load-script mounts (copy-def `extraMounts`). */
  extraMounts: Record<string, ComposeMount[]>;
  /** In order: copies and dumps first, then overlay volumes. */
  steps: MountStep[];
  classes: { svc: string; target: string; cls: MountClass }[];
  /** Report lines that do not stop the rehearsal, e.g. "app: sock proxy in place of /var/run/docker.sock". */
  notes: string[];
  /** Non-empty = the result is advisory only and never counts toward an auto-update (sqlite on a non-snapshot copy). */
  advisory: string[];
  /** Non-empty = `not rehearsed`. */
  notRehearsed: string[];
}

export interface PlanInput {
  id: string;
  scratchDir: string;
  mounts: LiveMount[];
  services: Record<string, ServiceFacts>;
  maxCopyMb: number;
  /** Free space on the scratch filesystem; copies and dumps must leave 10 % of what they use spare. */
  freeMb: number;
  /** This stack is listed in `rehearsalRedisPrimaryStacks`: its redis is primary data, so it is `not rehearsed`. */
  redisPrimary?: boolean;
  /** `rehearsalRedisCache`: 'note' (default) = a cache started empty passes with a note; 'advisory' = it never counts toward an auto-update. */
  redisCache?: 'note' | 'advisory';
}

const DB_IMAGE =
  /(^|[/_-])(postgres(?:ql)?|pgvecto[a-z-]*|mysql|mariadb|mongo(?:db)?|redis|valkey|keydb|influxdb|couchdb|clickhouse(?:-server)?|cassandra|elasticsearch|opensearch|neo4j|questdb|timescaledb(?:-ha)?|meilisearch|qdrant|prometheus|etcd|victoria-?metrics)([:@/_-]|$)/i;
/** The data dirs a database image keeps its files in. Other dirs on such an image are judged by content. */
const IMAGE_DATA_DIRS: Partial<Record<DbKind, string[]>> = {
  postgres: ['/var/lib/postgresql/data', '/var/lib/postgresql', '/bitnami/postgresql'],
  mysql: ['/var/lib/mysql', '/bitnami/mysql', '/bitnami/mariadb'],
  mongo: ['/data/db', '/data/configdb', '/bitnami/mongodb'],
  redis: ['/data', '/bitnami/redis', '/var/lib/redis'],
  influx: ['/var/lib/influxdb', '/var/lib/influxdb2', '/etc/influxdb2'],
};
/** On an `other-db` image (no known data dir), every dir mount counts as its data except config and init dirs. */
const CONFIG_DIR = /^\/etc(\/|$)|conf|initdb\.d|^\/docker-entrypoint/i;
const DB_TARGETS: Record<string, DbKind> = {
  '/var/lib/postgresql/data': 'postgres',
  '/var/lib/postgresql': 'postgres',
  '/bitnami/postgresql': 'postgres',
  '/var/lib/mysql': 'mysql',
  '/bitnami/mysql': 'mysql',
  '/bitnami/mariadb': 'mysql',
  '/data/db': 'mongo',
  '/bitnami/mongodb': 'mongo',
  '/bitnami/redis': 'redis',
  '/var/lib/redis': 'redis',
  '/var/lib/influxdb': 'influx',
  '/var/lib/influxdb2': 'influx',
};
/** Files whose name says which database server wrote the dir. */
const SERVER_MARKERS: [RegExp, DbKind][] = [
  [/^PG_VERSION$/, 'postgres'],
  [/^(ibdata1|aria_log_control|mysql\.ibd)$/, 'mysql'],
  [/^WiredTiger/, 'mongo'],
  [/^(dump\.rdb|appendonly.*)$/, 'redis'],
  [/^influxd\.bolt$/, 'influx'],
  // LMDB (meilisearch), LevelDB/RocksDB, bbolt (etcd and others), Prometheus TSDB.
  [/^(data\.mdb|MANIFEST-.*|.*\.ldb|.*\.sst|.*\.bolt|.*\.boltdb|chunks_head)$/, 'other-db'],
];
const SQLITE_FILE = /\.(db|sqlite|sqlite3|db3)(-wal|-shm|-journal)?$|\.(sqlite|sqlite3|db)-(wal|shm)$/i;
/** File systems a copy must never see, whatever path led there (a symlink to /proc, /sys, ...). */
const FORBIDDEN_FS = /^(proc|sysfs|devpts|cgroup.*|securityfs|debugfs|tracefs|bpf_fs|fusectl|configfs|pstore|mqueue)$/;
/** Mount `o=` options and `--mount` values are comma separated; a path with one cannot be passed safely. A backslash is refused too (escapes in `o=`). */
const UNSAFE_PATH = /[,:\n\\]/;
const MARKER_NAMES = [
  'PG_VERSION', 'ibdata1', 'aria_log_control', 'mysql.ibd', 'WiredTiger*', 'dump.rdb', 'appendonly*', 'influxd.bolt',
  'data.mdb', 'MANIFEST-*', '*.ldb', '*.sst', '*.bolt', '*.boltdb', 'chunks_head',
];
const SQLITE_NAMES = ['*.db', '*.db3', '*.sqlite', '*.sqlite3', '*-wal', '*-shm'];
const anyName = (names: string[]): string[] => ['(', ...names.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n])), ')'];
/**
 * `find` arguments for the measure helper, two passes so a server marker is never pushed off a capped list by
 * sqlite hits: SNIFF_MARKERS prints "special" per socket or device node and the path of every server marker;
 * SNIFF_SQLITE prints sqlite-looking files (the helper keeps 200). Thumbs.db is a Windows thumbnail cache.
 */
export const SNIFF_MARKERS = ['/src', '(', '-type', 's', '-o', '-type', 'c', '-o', '-type', 'b', ')', '-exec', 'echo', 'special', ';', '-o', ...anyName(MARKER_NAMES), '-print'];
export const SNIFF_SQLITE = ['/src', '-type', 'f', ...anyName(SQLITE_NAMES), '!', '-name', 'Thumbs.db', '-print'];
/** In the copy: the dump dir, and the script the image's entrypoint runs from its init dir. */
export const DUMP_TARGET = '/quietus-dump';
export const DUMP_FILE = 'dump.sql';
const INIT_SCRIPT_TARGET = '/docker-entrypoint-initdb.d/zz-quietus-load.sh';

/** The database server an image name says it runs (`postgres(ql)?`, mysql/mariadb, mongo, redis, ...); null = none. */
export function imageDbKind(image: string): DbKind | null {
  const ref = image.split('@')[0] ?? image;
  const m = DB_IMAGE.exec(ref);
  // A metrics exporter (postgres-exporter, prometheus-node-exporter) holds no database.
  if (!m || /exporter/i.test(ref)) return null;
  const name = (m[2] ?? '').toLowerCase();
  if (/^(postgres|pgvecto|timescaledb)/.test(name)) return 'postgres';
  if (/^(mysql|mariadb)$/.test(name)) return 'mysql';
  if (name.startsWith('mongo')) return 'mongo';
  if (/^(redis|valkey|keydb)$/.test(name)) return 'redis';
  if (name === 'influxdb') return 'influx';
  return 'other-db';
}

/**
 * The database server a container runs: what its image name says (imageDbKind), or, for an image whose name says
 * nothing (postgis/postgis, a custom build), a mount at a folder only a database keeps its files in (DB_TARGETS).
 * The one test backups use for "is this a database engine of the stack", at backup and at restore.
 */
export function containerDbKind(c: { image: string; mounts: Array<{ destination: string }> }): DbKind | null {
  return imageDbKind(c.image) ?? c.mounts.map((m) => DB_TARGETS[m.destination.replace(/\/+$/, '') || '/']).find(Boolean) ?? null;
}

/**
 * What the mount looks like it holds, by the one root rule: a known data-dir target, then a server marker at
 * the mount root, then the image when the target is that image's data dir. A server marker deeper down is
 * `foreign`: a parent dir holding another service's database dir (`./:/app` beside `./db:/var/lib/postgresql/data`).
 */
export function dbKindOf(m: LiveMount, image: string): DbKind | 'foreign' | null {
  const byTarget = DB_TARGETS[m.target];
  if (byTarget) return byTarget;
  let sqlite = false;
  let deep = false;
  for (const hit of m.sniff.hits) {
    const base = path.posix.basename(hit);
    const server = SERVER_MARKERS.find(([re]) => re.test(base));
    if (server && path.posix.dirname(hit) === '/src') return server[1];
    if (server) deep = true;
    else if (SQLITE_FILE.test(base)) sqlite = true;
  }
  const byImage = imageDbKind(image);
  if (byImage && (IMAGE_DATA_DIRS[byImage]?.includes(m.target) ?? (byImage === 'other-db' && !CONFIG_DIR.test(m.target)))) return byImage;
  if (deep) return 'foreign';
  return sqlite ? 'sqlite' : null;
}

/** Postgres and MySQL/MariaDB are dumped; any other database server is `not rehearsed`. */
function dumpable(kind: DbKind): kind is DbEngine {
  return kind === 'postgres' || kind === 'mysql';
}

/** For a caller that still needs the engine (dump step): postgres unless the image says mysql. */
export function dbEngine(image: string, target: string): DbEngine | null {
  const kind = DB_TARGETS[target] ?? imageDbKind(image);
  return kind && dumpable(kind) ? kind : null;
}

const ADVISORY_SQLITE = 'advisory: sqlite on a non-snapshot copy';
const ADVISORY_REDIS = 'advisory: redis started empty; the copy never saw live redis data';

/**
 * Spec § a2, § f, § h. One root rule: a mount that looks like a database (target path, content, or image name)
 * is dumped, or the service is `not rehearsed`; never an overlay, never a file copy of a database server's dir.
 * An overlay is not a snapshot: the copy sees the live service's writes to a file until it writes that file
 * itself (live check check-rehearse-overlay.sh).
 * sqlite files in an app dir are copied when they fit (the copy can catch a write half-done), and the result
 * is advisory only: it never counts toward an auto-update. Live containers are never paused for a copy.
 */
export function classifyMount(
  m: LiveMount,
  facts: ServiceFacts | undefined,
  maxCopyMb: number,
  opts: { redisPrimary?: boolean; redisCache?: 'note' | 'advisory' } = {},
): { cls: MountClass; note?: string; advisory?: string; engine?: DbEngine } {
  for (const p of [m.hostPath, m.realPath, m.device]) {
    const why = p ? forbiddenSource(p) : undefined;
    if (why) return { cls: 'skip', note: `source ${why}` };
  }
  if (m.sniff.special) return { cls: 'skip', note: 'holds a socket or device node' };
  if (FORBIDDEN_FS.test(m.sniff.fsType)) return { cls: 'skip', note: `source is a ${m.sniff.fsType} file system` };
  if (m.type === 'volume' && m.sharedWith.length) return { cls: 'skip', note: `shared with ${m.sharedWith.join(', ')}` };
  const kind = m.isFile ? (SQLITE_FILE.test(path.posix.basename(m.hostPath)) ? 'sqlite' : null) : dbKindOf(m, facts?.image ?? '');
  if (kind === 'foreign') return { cls: 'skip', note: "holds another service's database dir" };
  // The copy's redis never saw live's data. Default: a cache, so the rehearsal passes with the note. The owner can make
  // it advisory (never counts toward an auto-update) for caches that also hold sessions or queues.
  if (kind === 'redis' && !opts.redisPrimary) return { cls: 'empty', note: 'redis started empty (cache)', ...(opts.redisCache === 'advisory' ? { advisory: ADVISORY_REDIS } : {}) };
  if (kind === 'redis') return { cls: 'skip', note: 'redis holds primary data on this stack (setting), which Quietus cannot dump' };
  if (kind && kind !== 'sqlite') {
    if (dumpable(kind)) return { cls: 'db-dump', engine: kind };
    return { cls: 'skip', note: `looks like a ${kind} database, which Quietus cannot dump` };
  }
  // `du -sm` rounds up, so 0 is an empty file: live's data is in a WAL inside the container, which a copy never sees.
  if (m.isFile && kind && m.sizeMb === 0) return { cls: 'skip', note: 'sqlite file is empty on the host; its data may be in a WAL inside the container' };
  if (m.isFile) return kind ? { cls: 'file', advisory: ADVISORY_SQLITE } : { cls: 'file' };
  // Only a dir known to hold no database server may be copied or overlaid.
  if (!m.sniff.complete) return { cls: 'skip', note: 'contents could not be checked in time' };
  if (m.sizeMb !== null && m.sizeMb <= maxCopyMb) return kind ? { cls: 'copy', advisory: ADVISORY_SQLITE } : { cls: 'copy' };
  if (kind) return { cls: 'skip', note: `holds sqlite files and is over the ${maxCopyMb} MB copy limit` };
  if (m.sizeMb === null && !m.sizeTimedOut) return { cls: 'skip', note: 'size could not be measured' };
  return { cls: 'overlay' };
}

/** backups.ts's fallback chain, plus the images' `*_PASSWORD_FILE` variants (Docker secrets). The password goes in MYSQL_PWD, never argv. */
const MYSQL_CREDS =
  'RP="${MYSQL_ROOT_PASSWORD:-${MARIADB_ROOT_PASSWORD:-}}"; F="${MYSQL_ROOT_PASSWORD_FILE:-${MARIADB_ROOT_PASSWORD_FILE:-}}"; ' +
  'if [ -z "$RP" ] && [ -n "$F" ] && [ -r "$F" ]; then RP="$(cat "$F")"; fi; ' +
  'if [ -n "$RP" ]; then U=root; P="$RP"; else U="${MYSQL_USER:-${MARIADB_USER:-root}}"; P="${MYSQL_PASSWORD:-${MARIADB_PASSWORD:-}}"; ' +
  'F="${MYSQL_PASSWORD_FILE:-${MARIADB_PASSWORD_FILE:-}}"; if [ -z "$P" ] && [ -n "$F" ] && [ -r "$F" ]; then P="$(cat "$F")"; fi; fi; ' +
  'export MYSQL_PWD="$P"; ';
const MYSQL_CLIENT = '$(command -v mariadb || command -v mysql)';
const PG_USER = '"${POSTGRES_USER:-postgres}"';

/**
 * The script the copy's database runs once at first start. Errors do not stop it (a fresh copy already has
 * the dump's own role and database); the runner checks the result with `tableCountCommand` + `checkLoad`.
 */
export function loadScript(engine: DbEngine): string {
  const file = `${DUMP_TARGET}/${DUMP_FILE}`;
  const cmd =
    engine === 'postgres'
      ? `psql -v ON_ERROR_STOP=0 --username ${PG_USER} --dbname postgres -f ${file}`
      : `${MYSQL_CREDS}${MYSQL_CLIENT} --force -u"$U" < ${file}`;
  return `#!/bin/sh\n# Written by Quietus for a rehearsal copy: loads the live database dump.\n${cmd} || true\n`;
}

/**
 * The command run in the live database container (read-only; one consistent snapshot). Credentials stay in that container's env, never in argv.
 * `extra` is appended to mysqldump's arguments (backups.ts adds the drop statements a restore needs).
 */
export function dumpCommand(engine: DbEngine, extra = ''): string[] {
  return engine === 'postgres'
    ? ['sh', '-c', `exec pg_dumpall -U ${PG_USER}`]
    : [
        'sh', '-c',
        // MySQL 8.4's mysqldump --all-databases as a non-root user writes a "completed" dump with no database in it,
        // so a user dumps the databases it can list (MYSQL_PWD is already exported).
        // One word per name (no globbing, split on newlines only); a name starting with - would be read as an option.
        `${MYSQL_CREDS}if [ "$U" = root ]; then set -- --all-databases; else ` +
          `DBS=$(${MYSQL_CLIENT} -N -u"$U" -e "show databases") || exit 1; ` +
          'DBS=$(printf "%s\\n" "$DBS" | grep -vxE "information_schema|performance_schema|mysql|sys"); [ -n "$DBS" ] || { echo "the user $U can see no database to dump" >&2; exit 1; }; ' +
          "set -f; IFS='\n'; set -- --databases; for d in $DBS; do case \"$d\" in -*) echo \"refusing to dump database \\\"$d\\\": its name starts with -\" >&2; exit 1;; esac; set -- \"$@\" \"$d\"; done; fi; " +
          'exec $(command -v mariadb-dump || command -v mysqldump) "$@" --single-transaction --no-tablespaces' + (extra ? ` ${extra}` : '') + ' -u"$U"',
      ];
}

/** Loads a dump from stdin into the live database: the same credentials as dumpCommand (MYSQL_PWD, never argv). */
export function mysqlRestoreCommand(): string[] {
  return ['sh', '-c', `${MYSQL_CREDS}exec ${MYSQL_CLIENT} -u"$U"`];
}

/** Counts the user tables of the Postgres database it runs in. */
export const PG_TABLE_COUNT =
  "select count(*) from pg_class c join pg_namespace s on s.oid = c.relnamespace where c.relkind in ('r','p') and s.nspname not in ('pg_catalog','information_schema') and not exists (select 1 from pg_depend e where e.classid = 'pg_class'::regclass and e.objid = c.oid and e.deptype = 'e')";

/**
 * Run in the live and the copy's database for checkLoad: prints the number of user tables, or fails (never a made-up
 * 0). Postgres leaves out extension members (pg_depend deptype
 * 'e': PostGIS spatial_ref_sys, the TimescaleDB catalog): pg_dumpall writes CREATE EXTENSION, never their CREATE TABLE.
 */
export function tableCountCommand(engine: DbEngine): string[] {
  return engine === 'postgres'
    ? [
        'sh', '-c',
        `dbs=$(psql -U ${PG_USER} -d postgres -Atc "select datname from pg_database where datallowconn and not datistemplate") || exit 1; n=0; ` +
          `for d in $dbs; do c=$(psql -U ${PG_USER} -d "$d" -Atc "${PG_TABLE_COUNT}") || exit 1; n=$((n + c)); done; ` +
          'echo "$n"',
      ]
    : [
        'sh', '-c',
        `${MYSQL_CREDS}$(command -v mariadb || command -v mysql) -N -u"$U" -e "select count(*) from information_schema.tables where table_type in ('BASE TABLE','SYSTEM VERSIONED') and table_schema not in ('mysql','information_schema','performance_schema','sys')"`,
      ];
}

const MYSQL_SYSTEM_DBS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys']);

/** Streams a dump's lines: how many user tables it creates, and whether it ends with the tool's "complete" trailer. */
export async function scanDump(lines: AsyncIterable<string> | Iterable<string>, engine: DbEngine): Promise<{ tables: number; complete: boolean }> {
  let tables = 0;
  let complete = false;
  let db = '';
  let body = false; // inside a stored routine, whose own CREATE TABLE lines make no table at load
  for await (const line of lines) {
    if (engine === 'mysql') {
      if (line.startsWith('DELIMITER ')) body = line !== 'DELIMITER ;';
      if (body) continue;
      const use = /^USE `(.+)`;/.exec(line);
      if (use) db = use[1] ?? '';
      if (/^CREATE TABLE /.test(line) && !MYSQL_SYSTEM_DBS.has(db)) tables++;
      if (line.startsWith('-- Dump completed')) complete = true;
    } else {
      if (/^CREATE (UNLOGGED )?TABLE /.test(line)) tables++;
      if (line.startsWith('-- PostgreSQL database cluster dump complete')) complete = true;
    }
  }
  return { tables, complete };
}

/**
 * Null when the load is good; else the `not rehearsed` reason. The app may add tables after the load, so more is fine.
 * `liveTables` (null = could not count) catches a dump that ended cleanly but left tables out.
 */
export function checkLoad(dump: { tables: number; complete: boolean }, copyTables: number | null, liveTables: number | null = null): string | null {
  if (!dump.complete) return 'database dump is incomplete (no end marker)';
  if (liveTables !== null && dump.tables < liveTables) return `database dump is missing tables: live has ${liveTables}, dump has ${dump.tables}`;
  // An empty dump is proof of nothing unless live was counted and is empty too.
  if (liveTables === null && dump.tables === 0) return 'database dump has no tables and the live table count is unknown';
  if (copyTables === null) return 'could not count the tables in the copy database';
  if (copyTables < dump.tables) return `database load lost tables: dump has ${dump.tables}, copy has ${copyTables}`;
  return null;
}

export function planMounts(input: PlanInput): MountPlan {
  const { id, scratchDir } = input;
  const plan: MountPlan = { mounts: {}, extraMounts: {}, steps: [], classes: [], notes: [], advisory: [], notRehearsed: [] };
  const overlays: MountStep[] = [];
  const dumped = new Set<string>();
  const index = new Map<string, number>();
  /** host path -> the replacement source made for it: two services on one live dir share one copy, as live. */
  const made = new Map<string, { rep: ComposeMount; cls: MountClass }>();
  let usedMb = 0;

  for (const m of input.mounts) {
    const facts = input.services[m.svc];
    const { cls, note, advisory, engine } = classifyMount(m, facts, input.maxCopyMb, { redisPrimary: input.redisPrimary, redisCache: input.redisCache });
    plan.classes.push({ svc: m.svc, target: m.target, cls });
    const label = `${m.svc}: ${m.target}`;
    if (cls === 'skip') {
      plan.notRehearsed.push(`not rehearsed: ${label} (${note ?? 'skipped'})`);
      continue;
    }
    if (UNSAFE_PATH.test(m.hostPath)) {
      plan.notRehearsed.push(`not rehearsed: ${label} (source path has a comma, colon or backslash)`);
      continue;
    }
    if (note) plan.notes.push(`${m.svc}: ${note}`);
    const svcMounts = (plan.mounts[m.svc] ??= {});
    const again = made.get(m.hostPath);
    if (again && (cls === 'db-dump' || again.cls === 'db-dump')) {
      plan.notRehearsed.push(`not rehearsed: ${label} (database dir shared with another service)`);
      continue;
    }
    // Only copies are shared: an overlay volume is named for one service (copy-def checks it), so a
    // second service gets its own overlay on the same lower dir and its writes stay its own.
    if (again && again.cls !== 'overlay') {
      svcMounts[m.target] = { ...again.rep, target: m.target };
      continue;
    }
    if (again) plan.notes.push(`${label}: own overlay on a dir another service also mounts; writes are not shared between them`);
    const n = index.get(m.svc) ?? 0;
    index.set(m.svc, n + 1);
    const base = path.join(scratchDir, 'mounts', `${m.svc}-${n}`);

    if (cls === 'file' || cls === 'copy') {
      const to = cls === 'file' ? path.join(base, path.basename(m.hostPath)) : base;
      usedMb += m.sizeMb ?? 0;
      // One advisory per copy: a second service reusing it adds none, so a clean hash clears it fully.
      if (advisory) plan.advisory.push(`${label}: ${advisory}`);
      plan.steps.push({ kind: 'copy', svc: m.svc, target: m.target, from: m.hostPath, to: base, isFile: cls === 'file', ...(advisory ? { sqlite: `${label}: ${advisory}` } : {}) });
      svcMounts[m.target] = { type: 'bind', source: to, target: m.target };
    } else if (cls === 'empty') {
      if (advisory) plan.advisory.push(`${label}: ${advisory}`);
      plan.steps.push({ kind: 'empty', svc: m.svc, target: m.target, to: base });
      svcMounts[m.target] = { type: 'bind', source: base, target: m.target };
    } else if (cls === 'overlay') {
      const volume = `${REHEARSAL_PREFIX}${id}-${m.svc}-ovl${n}`;
      overlays.push({ kind: 'overlay', svc: m.svc, target: m.target, volume, lower: m.hostPath, upper: path.join(base, 'up'), work: path.join(base, 'work') });
      svcMounts[m.target] = { type: 'volume', source: volume, target: m.target };
    } else {
      // db-dump: an empty dir for the data, plus the dump once per service.
      svcMounts[m.target] = { type: 'bind', source: base, target: m.target };
      if (!dumped.has(m.svc)) {
        dumped.add(m.svc);
        const dir = path.join(scratchDir, 'dumps', m.svc);
        usedMb += m.sizeMb ?? 0; // a dump is about the size of the data, usually less
        plan.steps.push({ kind: 'dump', svc: m.svc, engine: engine ?? 'postgres', dir, file: path.join(dir, DUMP_FILE), loadScript: path.join(dir, 'load.sh') });
        (plan.extraMounts[m.svc] ??= []).push(
          { type: 'bind', source: dir, target: DUMP_TARGET, read_only: true },
          { type: 'bind', source: path.join(dir, 'load.sh'), target: INIT_SCRIPT_TARGET, read_only: true },
        );
      }
    }
    const rep = svcMounts[m.target];
    if (rep && !made.has(m.hostPath)) made.set(m.hostPath, { rep, cls });
  }

  if (usedMb * 1.1 > input.freeMb) {
    plan.notRehearsed.push(`not rehearsed: copies need about ${Math.ceil(usedMb)} MB, ${Math.floor(input.freeMb)} MB free`);
  }
  plan.steps.push(...overlays);
  return plan;
}

/** `du -sm` output ("123\t/src") to MB; anything else is null (skip). */
export function parseDuMb(out: string): number | null {
  const m = /^(\d+)\s/m.exec(out);
  return m ? Number(m[1]) : null;
}
