/** 0.3.0: the `carry` step: columns or rows an app's own import leaves out, from the old rows into the new database. */
import { Matcher } from './compare.js';
import type { MoveStep } from './move.js';
import type { RowData } from './snapshot.js';

const id = (s: string): string => `"${s}"`; // parseMove allows plain names only
const plain = (v: unknown): unknown => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? `\\x${Buffer.from(v).toString('hex')}` : v);

/** The SQL of one carry step, or null when there is nothing to do. `types`: column -> Postgres type of the new table. */
export function carrySql(s: Extract<MoveStep, { type: 'carry' }>, old: RowData, neu: RowData, types: Record<string, string>): { sql: string; rows: number } | null {
  const a = old[s.table];
  const b = neu[s.table];
  if (!a || !b) throw new Error(`carry: ${s.table} is not in both databases`);
  const cols = [...new Set([...s.key, ...s.columns])];
  for (const c of cols) if (!a.columns.includes(c) || !b.columns.includes(c)) throw new Error(`carry: ${s.table}.${c} is not in both databases`);
  if (cols.includes('id')) throw new Error('carry: a row number is given by the new database, never carried');
  const m = new Matcher(old, neu);
  // A pointer is carried to the same row, whatever number that row has now.
  const pointer = (c: string, v: unknown): unknown => {
    const to = v === null ? undefined : m.ref(s.table, c);
    if (!to) return v;
    const want = m.value('old', s.table, c, v);
    const hit = neu[to]?.rows.find((r) => m.value('neu', s.table, c, r.id) === want);
    if (!hit) throw new Error(`carry: ${s.table}.${c} points at a row of ${to} that did not arrive`);
    return hit.id;
  };
  const keyed = (side: 'old' | 'neu', r: Record<string, unknown>): string => m.keyOf(side, s.table, r, s.key);
  const there = new Set(b.rows.map((r) => keyed('neu', r)));
  const rows = a.rows.filter((r) => there.has(keyed('old', r)) === (s.rows === 'existing'));
  if (new Set(rows.map((r) => keyed('old', r))).size !== rows.length) throw new Error(`carry: ${s.table}: ${s.key.join(', ')} does not tell the rows apart`);
  if (!rows.length) return null;
  const data = rows.map((r) =>
    Object.fromEntries(cols.map((c) => {
      const v = pointer(c, plain(r[c]) ?? null);
      return [c, /^jsonb?$/.test(types[c] ?? '') && typeof v === 'string' ? (JSON.parse(v) as unknown) : v];
    })),
  );
  const src = `json_populate_recordset(null::public.${id(s.table)}, '${JSON.stringify(data).replaceAll("'", "''")}')`;
  const sql =
    s.rows === 'existing'
      ? `update public.${id(s.table)} t set ${s.columns.map((c) => `${id(c)} = x.${id(c)}`).join(', ')} from ${src} x where ${s.key.map((k) => `t.${id(k)} is not distinct from x.${id(k)}`).join(' and ')};`
      : `insert into public.${id(s.table)} (${cols.map(id).join(', ')}) select ${cols.map((c) => `x.${id(c)}`).join(', ')} from ${src} x;`;
  return { sql: `set timezone = 'UTC';\nset standard_conforming_strings = on;\n${sql}\n`, rows: rows.length };
}
