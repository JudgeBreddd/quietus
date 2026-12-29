/**
 * 0.3.0: what is in an app's data, read before and after a move. Quietus makes this list itself. Two shapes:
 * - Postgres to Postgres: a count and an order-free checksum per table, plus sequences and schema objects. Nothing is held
 *   in memory but the sums, so size does not matter.
 * - across engines (SQLite to Postgres): the rows themselves, because the types differ and ids can change.
 */
import { DatabaseSync } from 'node:sqlite';

/** One SQL text against a database in a container; returns psql's unaligned output. */
export type Sql = (database: string, sql: string) => Promise<string>;

/** Fixed output settings, so the same value reads the same on every version. */
export const PG_OPTIONS = '-c timezone=UTC -c datestyle=ISO,YMD -c intervalstyle=postgres -c bytea_output=hex -c extra_float_digits=1';
const SEP = '\x1f';
export const psqlArgs = (container: string, user: string, database: string, sql: string): string[] => [
  'exec', '-e', `PGOPTIONS=${PG_OPTIONS}`, container, 'psql', '-X', '-q', '-A', '-t', '-F', SEP, '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, '-c', sql,
];
const rowsOf = (out: string): string[][] => out.split('\n').filter(Boolean).map((l) => l.split(SEP));
const lit = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const id = (s: string): string => `"${s.replaceAll('"', '""')}"`;

export interface PgSnapshot {
  /** `database.schema.table` -> rows and checksum. */
  tables: Record<string, { rows: number; sum: string }>;
  sequences: Record<string, string>;
  /** `database: kind` -> how many (indexes, constraints, views, functions, triggers, extensions by name). */
  objects: Record<string, number>;
}

const USER_SCHEMA = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const NOT_EXT = (cls: string, oid: string): string => `not exists (select 1 from pg_depend x where x.classid = '${cls}'::regclass and x.objid = ${oid} and x.deptype = 'e')`;

export async function pgSnapshot(sql: Sql): Promise<PgSnapshot> {
  const out: PgSnapshot = { tables: {}, sequences: {}, objects: {} };
  const dbs = rowsOf(await sql('postgres', 'select datname from pg_database where not datistemplate and datallowconn order by 1')).map((r) => r[0] ?? '');
  for (const db of dbs) {
    const tables = rowsOf(await sql(db, `select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and ${USER_SCHEMA} order by 1, 2`));
    for (let i = 0; i < tables.length; i += 40) {
      const parts = tables.slice(i, i + 40).map(([s = '', t = '']) =>
        `select ${lit(`${db}.${s}.${t}`)}, count(*), coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0) || ':' || coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0) from (select md5(t::text) h from ${id(s)}.${id(t)} t) q`);
      for (const [name = '', rows, sum = ''] of rowsOf(await sql(db, parts.join(' union all ')))) out.tables[name] = { rows: Number(rows), sum };
    }
    for (const [name = '', last = ''] of rowsOf(await sql(db, `select schemaname || '.' || sequencename, coalesce(last_value::text, 'unused') from pg_sequences`))) out.sequences[`${db}.${name}`] = last;
    // Since 18 a NOT NULL is a row in pg_constraint too ('n'): left out, or every move to 18 would look changed.
    const objects = `
      select 'indexes', count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'i' and ${USER_SCHEMA}
      union all select 'constraints', count(*) from pg_constraint c join pg_namespace n on n.oid = c.connamespace where c.contype <> 'n' and ${USER_SCHEMA}
      union all select 'views', count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('v', 'm') and ${USER_SCHEMA} and ${NOT_EXT('pg_class', 'c.oid')}
      union all select 'functions', count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where ${USER_SCHEMA} and ${NOT_EXT('pg_proc', 'p.oid')}
      union all select 'triggers', count(*) from pg_trigger where not tgisinternal
      union all select 'extension ' || extname, 1 from pg_extension`;
    for (const [kind = '', n] of rowsOf(await sql(db, objects))) out.objects[`${db}: ${kind}`] = Number(n);
  }
  return out;
}

/** Which of these tables (`database.schema.table`) hold no row now, or are gone. Reads one row of each, so size does not matter. */
export async function pgEmpty(sql: Sql, tables: readonly string[]): Promise<string[]> {
  const bad: string[] = [];
  const byDb = new Map<string, string[]>();
  // ponytail: a database or schema with a dot in its name is read wrong here and reported as gone.
  for (const t of tables) byDb.set(t.split('.')[0] ?? '', [...(byDb.get(t.split('.')[0] ?? '') ?? []), t]);
  for (const [db, list] of byDb) {
    const there = new Set(rowsOf(await sql(db, `select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and ${USER_SCHEMA}`)).map((r) => `${db}.${r[0]}`));
    bad.push(...list.filter((t) => !there.has(t)));
    const parts = list.filter((t) => there.has(t)).map((t) => {
      const [, s = '', ...rest] = t.split('.');
      return `select ${lit(t)} where not exists (select 1 from ${id(s)}.${id(rest.join('.'))})`;
    });
    if (parts.length) bad.push(...rowsOf(await sql(db, parts.join(' union all '))).map((r) => r[0] ?? ''));
  }
  return bad;
}

export interface TableRows {
  columns: string[];
  rows: Record<string, unknown>[];
  /** column -> the table it points at. */
  refs: Record<string, string>;
  /** Column lists that are unique by an index or constraint, the primary key left out. */
  uniques: string[][];
  /** column -> what a row gets when nobody sets it (SQLite only; an expression is left out). */
  defaults?: Record<string, string>;
}
export type RowData = Record<string, TableRows>;

/** Past this many rows a row-by-row comparison is not tried: the move waits for a person. */
export const MAX_ROWS = 500_000;
const tooMany = (n: number): void => {
  if (n > MAX_ROWS) throw new Error(`the data has more than ${MAX_ROWS} rows, too many to compare one by one`);
};

/** Every table of a SQLite file, opened read-only. Give it a copy: an open file with a WAL is written to by its reader. */
export function sqliteRows(file: string): RowData {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const bad = (db.prepare('pragma integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check).join('; ');
    if (bad !== 'ok') throw new Error('the SQLite file fails its own integrity check');
    const out: RowData = {};
    let total = 0;
    for (const { name } of db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\'").all() as { name: string }[]) {
      total += Number((db.prepare(`select count(*) n from ${id(name)}`).get() as { n: number }).n);
      tooMany(total);
      const refs = Object.fromEntries((db.prepare(`pragma foreign_key_list(${id(name)})`).all() as { from: string; table: string }[]).map((r) => [r.from, r.table]));
      const uniques = (db.prepare(`pragma index_list(${id(name)})`).all() as { name: string; unique: number; origin: string; partial: number }[])
        .filter((x) => x.unique && x.origin !== 'pk' && !x.partial)
        .map((x) => (db.prepare(`pragma index_info(${id(x.name)})`).all() as { name: string }[]).map((c) => c.name));
      const info = db.prepare(`pragma table_info(${id(name)})`).all() as { name: string; dflt_value: string | null }[];
      const all = db.prepare(`select * from ${id(name)}`);
      all.setReadBigInts(true);
      out[name] = {
        columns: info.map((c) => c.name),
        rows: all.all() as Record<string, unknown>[],
        refs,
        uniques,
        defaults: Object.fromEntries(info.flatMap((c) => {
          const v = c.dflt_value;
          const text = v === null ? undefined : (/^'(.*)'$/s.exec(v)?.[1]?.replaceAll("''", "'") ?? (/^-?\d+(\.\d+)?$/.test(v) ? v : undefined));
          return text === undefined ? [] : [[c.name, text] as const];
        })),
      };
    }
    return out;
  } finally {
    db.close();
  }
}

/** Every table of one Postgres database's public schema, as rows. */
export async function pgRows(sql: Sql, database: string): Promise<RowData> {
  const out: RowData = {};
  const names = rowsOf(await sql(database, "select c.relname from pg_class c where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1")).map((r) => r[0] ?? '');
  const json = async <T>(q: string): Promise<T[]> => (await sql(database, q)).split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  const cols = await json<{ t: string; c: string }>("select json_build_object('t', table_name, 'c', column_name) from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position");
  const cons = await json<{ t: string; type: string; cols: string[]; ref: string | null }>(
    `select json_build_object('t', c.relname, 'type', k.contype, 'cols', (select json_agg(a.attname order by x.n) from unnest(k.conkey) with ordinality x(att, n) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = x.att), 'ref', f.relname)
     from pg_constraint k join pg_class c on c.oid = k.conrelid left join pg_class f on f.oid = k.confrelid where k.contype in ('f', 'u') and c.relnamespace = 'public'::regnamespace`);
  let total = 0;
  for (const t of names) {
    total += Number(await sql(database, `select count(*) from ${id(t)}`));
    tooMany(total);
    out[t] = {
      columns: cols.filter((c) => c.t === t).map((c) => c.c),
      // Whole numbers past 2^53 must not be rounded by JSON.parse: they are quoted first.
      rows: (await sql(database, `select row_to_json(t) from ${id(t)} t`)).split('\n').filter(Boolean).map((l) => JSON.parse(l.replace(/([:[,])(-?\d{16,})(?=[,}\]])/g, '$1"$2"')) as Record<string, unknown>),
      refs: Object.fromEntries(cons.filter((c) => c.t === t && c.type === 'f' && c.cols.length === 1 && c.ref).map((c) => [c.cols[0] ?? '', c.ref ?? ''])),
      uniques: cons.filter((c) => c.t === t && c.type === 'u').map((c) => c.cols),
    };
  }
  return out;
}

export type Files = Record<string, string>;

/** Runs in a helper with the folder at /src, because the files belong to the app's own user. A link is named, never followed. */
export const FILES_SH = "cd /src && find . -type f -exec sha256sum {} + && find . ! -type f ! -type d -exec echo other {} ';'";
export function parseFiles(out: string): Files {
  return Object.fromEntries(out.split('\n').filter(Boolean).map((l) => {
    const m = /^\\?([a-f0-9]{64}|other) [ *]?\.\/(.*)$/.exec(l);
    if (!m) throw new Error('the file list could not be read');
    return [m[2] ?? '', m[1] ?? ''];
  }));
}
