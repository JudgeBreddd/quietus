/**
 * 0.3.0: old data against new. `refuse` = something the owner made would be lost or changed: the move waits for them.
 * `lost` = one of the three kinds the owner agreed may go without asking (sign-ins, old notifications, caches), decided
 * here by the table's name, never by what the author of the move says. Lines name tables, columns and counts, never values.
 */
import type { LossKind } from './move.js';
import type { Files, PgSnapshot, RowData, TableRows } from './snapshot.js';

export interface Verdict {
  same: string[];
  lost: { kind: LossKind; what: string; rows: number }[];
  refuse: string[];
}

const LOSS: [LossKind, RegExp][] = [
  ['sign-ins', /^(user_|web_)?sessions?$|^(login|sign_?in|auth)_(logs?|events?|attempts?|history|audits?|audit_logs?|audit_events?)$|^(web_?)?push_subscriptions?$|^(refresh|remember)_tokens?$/i],
  ['old-notifications', /^(user_|sent_)?notifications?$/i],
  ['caches', /(^|_)caches?(_|$)/i],
];
const CACHE_COLUMN = /(^|_)cached?(_|$)/i;
/** A migration tool's own list of what it ran: it belongs to the program's version, not to the owner. */
const BOOKKEEPING = /^(SequelizeMeta|knex_migrations(_lock)?|schema_migrations|_prisma_migrations|alembic_version|flyway_schema_history|migrations|django_migrations|goose_db_version)$/;
export const lossKind = (table: string): LossKind | null => LOSS.find(([, re]) => re.test(table))?.[0] ?? null;

export function comparePg(old: PgSnapshot, neu: PgSnapshot): Verdict {
  const v: Verdict = { same: [], lost: [], refuse: [] };
  for (const [t, a] of Object.entries(old.tables)) {
    const b = neu.tables[t];
    if (!b) v.refuse.push(`${t}: the table is gone (${a.rows} rows)`);
    else if (a.rows !== b.rows) v.refuse.push(`${t}: ${a.rows} rows before, ${b.rows} after`);
    else if (a.sum !== b.sum) v.refuse.push(`${t}: same ${a.rows} rows, but the contents differ`);
    else v.same.push(`${t}: ${a.rows} rows`);
  }
  for (const t of Object.keys(neu.tables)) if (!old.tables[t]) v.refuse.push(`${t}: a table that was not there before`);
  for (const [s, last] of Object.entries(old.sequences)) if (neu.sequences[s] !== last) v.refuse.push(`${s}: the counter was at ${last}, now ${neu.sequences[s] ?? 'gone'}`);
  for (const [k, n] of Object.entries(old.objects)) if ((neu.objects[k] ?? 0) !== n) v.refuse.push(`${k}: ${n} before, ${neu.objects[k] ?? 0} after`);
  return v;
}

/** One value in the form both engines agree on. */
export function norm(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (v instanceof Uint8Array) return `\\x${Buffer.from(v).toString('hex')}`;
  if (typeof v === 'object') return canonical(v);
  const s = String(v);
  const d = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?) ?(Z|[+-]\d\d(?::?\d\d)?)?)?$/.exec(s);
  if (d) {
    const zone = !d[3] || d[3] === 'Z' ? 'Z' : `${d[3].slice(0, 3)}:${d[3].replace(':', '').slice(3) || '00'}`;
    const t = Date.parse(`${d[1]}T${(d[2] ?? '00:00:00').replace(/(\.\d{3})\d+$/, '$1')}${zone}`);
    if (!Number.isNaN(t)) return `@${t}`;
  }
  if (/^[[{]/.test(s)) {
    try {
      return canonical(JSON.parse(s));
    } catch {
      // Text that only looks like JSON.
    }
  }
  return s;
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

type Row = Record<string, unknown>;

/** A `<name>_id` column with no declared target: the table called that, in the singular or the plural. */
function guessRef(column: string, tables: RowData): string | undefined {
  const base = /^(.+)_id$/.exec(column)?.[1];
  return base ? [base, `${base}s`, `${base}es`, base.replace(/y$/, 'ies')].find((t) => tables[t]) : undefined;
}

export class Matcher {
  private readonly names = new Map<string, Map<string, string>>();
  private readonly keys = new Map<string, string[] | null>();
  constructor(readonly old: RowData, readonly neu: RowData) {}

  /** The table a column points at, by either database's declaration, else by its name. */
  ref(table: string, column: string): string | undefined {
    return this.old[table]?.refs[column] ?? this.neu[table]?.refs[column] ?? guessRef(column, this.old);
  }

  /**
   * The columns that tell this table's rows apart in both databases, never the numeric id (an import gives new ones):
   * `uid` or `uuid`, else a unique index. Of several, the one that finds the most old rows again. null = none.
   */
  key(table: string): string[] | null {
    const had = this.keys.get(table);
    if (had !== undefined) return had;
    this.keys.set(table, null); // a table that points at itself
    const a = this.old[table];
    const b = this.neu[table];
    if (!a || !b) return null;
    const both = a.columns.filter((c) => b.columns.includes(c));
    const candidates = [...both.filter((c) => /^uu?id$/.test(c)).map((c) => [c]), ...a.uniques, ...b.uniques].filter((k) => k.length > 0 && k.every((c) => both.includes(c) && c !== 'id' && this.ref(table, c) !== table));
    let best: { key: string[]; hits: number } | null = null;
    for (const key of candidates) {
      const list = (side: 'old' | 'neu', t: TableRows): string[] | null => {
        if (t.rows.some((r) => key.some((c) => r[c] === null || r[c] === undefined))) return null;
        const l = t.rows.map((r) => this.keyOf(side, table, r, key));
        return new Set(l).size === l.length ? l : null;
      };
      const [x, y] = [list('old', a), list('neu', b)];
      if (!x || !y) continue;
      const there = new Set(y);
      const hits = x.filter((k) => there.has(k)).length;
      if (!best || hits > best.hits) best = { key, hits };
    }
    this.keys.set(table, best?.key ?? null);
    return best?.key ?? null;
  }

  keyOf(side: 'old' | 'neu', table: string, r: Row, key: string[]): string {
    return JSON.stringify(key.map((c) => this.value(side, table, c, r[c])));
  }

  /** A cell as both sides can compare it: a pointer becomes the name of the row it points at. */
  value(side: 'old' | 'neu', table: string, column: string, v: unknown): unknown {
    const to = v === null || v === undefined ? undefined : this.ref(table, column);
    if (!to || !this[side][to]?.columns.includes('id')) return norm(v);
    let names = this.names.get(`${side} ${to}`);
    if (!names) {
      names = new Map();
      this.names.set(`${side} ${to}`, names);
      const key = this.key(to);
      const shared = (this.old[to]?.columns ?? []).filter((c) => c !== 'id' && this.neu[to]?.columns.includes(c) && !this.ref(to, c));
      for (const r of this[side][to]?.rows ?? []) names.set(String(r.id), `${to} ${key ? this.keyOf(side, to, r, key) : JSON.stringify(shared.map((c) => norm(r[c])))}`);
    }
    return names.get(String(v)) ?? `${to} missing`;
  }
}

/** `seed`: the new database before the import, so what the new version made for itself is told from what a script added. */
export function compareRows(old: RowData, neu: RowData, seed: RowData = {}): Verdict {
  const v: Verdict = { same: [], lost: [], refuse: [] };
  const m = new Matcher(old, neu);
  // A row nobody had is as suspect as a lost one: an import must not add a user.
  for (const [t, a] of Object.entries(old)) {
    const b = neu[t];
    if (!b || b.rows.length <= a.rows.length || BOOKKEEPING.test(t) || lossKind(t)) continue;
    const mark = (r: Row): string => String(r.id ?? JSON.stringify(r));
    const own = new Set((seed[t]?.rows ?? []).map(mark));
    const key = m.key(t);
    const had = new Set(key ? a.rows.map((r) => m.keyOf('old', t, r, key)) : []);
    const more = key ? b.rows.filter((r) => !had.has(m.keyOf('neu', t, r, key)) && !own.has(mark(r))).length : b.rows.length - a.rows.length - own.size;
    if (more > 0) v.refuse.push(`${t}: ${more} rows more than before`);
  }
  for (const [t, a] of Object.entries(old)) {
    if (BOOKKEEPING.test(t) || a.rows.length === 0) continue;
    const b = neu[t];
    const kind = lossKind(t);
    const report = (rows: number, what: string): void => void (kind ? v.lost.push({ kind, what: `${t}: ${what}`, rows }) : v.refuse.push(`${t}: ${what}`));
    if (!b) {
      report(a.rows.length, `the table is gone (${a.rows.length} rows)`);
      continue;
    }
    // A column the new version no longer has is a loss only where someone set it: not empty, and not the value every
    // new row starts with. A switch turned off (0 where the default is 1) was set.
    const gone = a.columns.filter((c) => !b.columns.includes(c));
    let bad = false;
    for (const c of gone) {
      const held = a.rows.filter((r) => ![null, '', '[]', '{}', a.defaults && c in a.defaults ? norm(a.defaults[c]) : null].includes(norm(r[c]) as string | null)).length;
      if (!held) continue;
      if (CACHE_COLUMN.test(c)) v.lost.push({ kind: 'caches', what: `${t}.${c}: the column is gone (${held} rows held a value)`, rows: held });
      else report(held, `the column ${c} is gone (${held} rows held a value)`);
      bad = true;
    }
    const cols = a.columns.filter((c) => c !== 'id' && b.columns.includes(c));
    const key = m.key(t);
    if (key) {
      const now = new Map(b.rows.map((r) => [m.keyOf('neu', t, r, key), r]));
      let missing = 0;
      const changed: Record<string, number> = {};
      for (const r of a.rows) {
        const n = now.get(m.keyOf('old', t, r, key));
        if (!n) missing++;
        else for (const c of cols) if (m.value('old', t, c, r[c]) !== m.value('neu', t, c, n[c])) changed[c] = (changed[c] ?? 0) + 1;
      }
      if (missing) report(missing, `${missing} of ${a.rows.length} rows did not arrive`);
      for (const [c, n] of Object.entries(changed)) {
        if (CACHE_COLUMN.test(c)) v.lost.push({ kind: 'caches', what: `${t}.${c}: ${n} rows differ`, rows: n });
        else report(n, `${c} differs in ${n} of ${a.rows.length} rows`);
      }
      if (!missing && !Object.keys(changed).length && !bad) v.same.push(`${t}: ${a.rows.length} rows`);
      continue;
    }
    // Nothing names a row: the rows are compared as a pile, each used once.
    const pile = new Map<string, number>();
    const text = (side: 'old' | 'neu', r: Row): string => JSON.stringify(cols.map((c) => m.value(side, t, c, r[c])));
    for (const r of b.rows) pile.set(text('neu', r), (pile.get(text('neu', r)) ?? 0) + 1);
    let missing = 0;
    for (const r of a.rows) {
      const k = text('old', r);
      const n = pile.get(k) ?? 0;
      if (n) pile.set(k, n - 1);
      else missing++;
    }
    if (missing) report(missing, `${missing} of ${a.rows.length} rows are missing or changed`);
    else if (!bad) v.same.push(`${t}: ${a.rows.length} rows`);
  }
  return v;
}

/** Files that must still be there, byte for byte. New files are named by the caller, which knows who wrote them. */
export function compareFiles(where: string, old: Files, neu: Files): Verdict {
  const v: Verdict = { same: [], lost: [], refuse: [] };
  const names = Object.keys(old);
  const gone = names.filter((f) => !(f in neu)).length;
  const changed = names.filter((f) => f in neu && neu[f] !== old[f]).length;
  if (gone) v.refuse.push(`${where}: ${gone} of ${names.length} files are gone`);
  if (changed) v.refuse.push(`${where}: ${changed} of ${names.length} files changed`);
  if (!gone && !changed) v.same.push(`${where}: ${names.length} files`);
  return v;
}

/**
 * Files an import wrote beside the ones that were there. The real folder never gets them, so that is fine only when each
 * is a second copy of an old file and nothing in the new database names it.
 */
export function strayFiles(where: string, old: Files, now: Files, neu: RowData): string | null {
  const extra = Object.keys(now).filter((f) => !(f in old));
  if (!extra.length) return null;
  const known = new Set(Object.values(old));
  const fresh = extra.filter((f) => !known.has(now[f] ?? '')).length;
  if (fresh) return `${where}: the import wrote ${fresh} new files, which the real folder would not get`;
  const text = JSON.stringify(Object.values(neu).map((t) => t.rows));
  const named = extra.filter((f) => text.includes(f.slice(f.lastIndexOf('/') + 1))).length;
  return named ? `${where}: the new database points at ${named} files the import wrote, which the real folder would not get` : null;
}

export const joinVerdicts = (...all: Verdict[]): Verdict => ({ same: all.flatMap((v) => v.same), lost: all.flatMap((v) => v.lost), refuse: all.flatMap((v) => v.refuse) });
