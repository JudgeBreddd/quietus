import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { carrySql } from '../src/server/moves/carry.js';
import { compareFiles, comparePg, compareRows, lossKind, norm, strayFiles } from '../src/server/moves/compare.js';
import { type PgSnapshot, type RowData, type TableRows, parseFiles, sqliteRows } from '../src/server/moves/snapshot.js';

const table = (rows: Record<string, unknown>[], over: Partial<TableRows> = {}): TableRows => ({ columns: Object.keys(rows[0] ?? {}), rows, refs: {}, uniques: [], ...over });
/** The old data, and the same after an import that gave every row a new id and Postgres its own types. */
const old = (): RowData => ({
  users: table([{ id: 1, email: 'a@x', admin: 1 }], { uniques: [['email']] }),
  tasks: table([
    { id: 1, uid: 't1', name: 'one', user_id: 1, parent_task_id: null, done: 0, due: '2026-12-01 10:00:00.000 +00:00', meta: '{"b":1,"a":2}' },
    { id: 2, uid: 't2', name: 'two', user_id: 1, parent_task_id: 1, done: 1, due: null, meta: null },
  ], { refs: { parent_task_id: 'tasks' } }),
  tasks_tags: table([{ task_id: 2, label: 'x' }, { task_id: 2, label: 'x' }]),
  notifications: table([{ id: 1, text: 'n' }]),
  SequelizeMeta: table([{ name: 'm1' }]),
});
const moved = (): RowData => ({
  users: table([{ id: 9, email: 'a@x', admin: true }], { uniques: [['email']] }),
  tasks: table([
    { id: 41, uid: 't2', name: 'two', user_id: 9, parent_task_id: 40, done: true, due: null, meta: null },
    { id: 40, uid: 't1', name: 'one', user_id: 9, parent_task_id: null, done: false, due: '2026-12-01T10:00:00+00:00', meta: { a: 2, b: 1 } },
  ]),
  tasks_tags: table([{ task_id: 41, label: 'x' }, { task_id: 41, label: 'x' }]),
  notifications: table([], { columns: ['id', 'text'] }),
});
const change = (f: (d: RowData) => void): string[] => {
  const n = moved();
  f(n);
  return compareRows(old(), n).refuse;
};
const row = (d: RowData, t: string, i: number): Record<string, unknown> => d[t]?.rows[i] ?? {};

describe('compareRows', () => {
  it('a full import with new ids is the same data; only the old notifications are a loss', () => {
    const v = compareRows(old(), moved());
    assert.deepEqual(v.refuse, []);
    assert.deepEqual(v.lost, [{ kind: 'old-notifications', what: 'notifications: 1 of 1 rows did not arrive'.replace('did not arrive', 'are missing or changed'), rows: 1 }]);
    assert.deepEqual(v.same, ['users: 1 rows', 'tasks: 2 rows', 'tasks_tags: 2 rows']);
  });
  it('one missing row is refused by table and count, and so is what pointed at it', () => assert.deepEqual(change((d) => d.tasks?.rows.shift()), ['tasks: 1 of 2 rows did not arrive', 'tasks_tags: 2 of 2 rows are missing or changed']));
  it('one changed text is refused by column, and never printed', () => assert.deepEqual(change((d) => void (row(d, 'tasks', 0).name = 'secret text')), ['tasks: name differs in 1 of 2 rows']));
  it('a row that points at the wrong parent or owner is refused though its id is a valid one', () => {
    assert.deepEqual(change((d) => void (row(d, 'tasks', 0).parent_task_id = 41)), ['tasks: parent_task_id differs in 1 of 2 rows']);
    assert.deepEqual(change((d) => void (row(d, 'tasks_tags', 0).task_id = 40)), ['tasks_tags: 1 of 2 rows are missing or changed']);
  });
  it('a row that was not there is refused: an import must not add a user', () => assert.deepEqual(change((d) => d.users?.rows.push({ id: 10, email: 'evil@x', admin: true })), ['users: 1 rows more than before']));
  it('a row the new version made at its first start is its own', () => {
    const n = moved();
    n.users?.rows.push({ id: 10, email: 'default', admin: false });
    assert.deepEqual(compareRows(old(), n, { users: table([{ id: 10, email: 'default', admin: false }]) }).refuse, []);
  });
  it('one of two equal rows gone is noticed', () => assert.deepEqual(change((d) => d.tasks_tags?.rows.pop()), ['tasks_tags: 1 of 2 rows are missing or changed']));
  it('a table or a filled column that is gone is refused', () => {
    assert.deepEqual(change((d) => void delete d.users)[0], 'users: the table is gone (1 rows)');
    assert.deepEqual(change((d) => { if (d.tasks) d.tasks.columns = d.tasks.columns.filter((c) => c !== 'done'); }), ['tasks: the column done is gone (2 rows held a value)']);
  });
  it('a gone column nobody ever set is no loss; a switch turned off is one', () => {
    const gone = (value: unknown): string[] => compareRows({ t: table([{ id: 1, uid: 'a', on: value }], { defaults: { on: '1' } }) }, { t: table([{ id: 5, uid: 'a' }]) }).refuse;
    assert.deepEqual(gone(1), []);
    assert.deepEqual(gone(null), []);
    assert.deepEqual(gone(0), ['t: the column on is gone (1 rows held a value)']);
  });
  it('an api key table is never a sign-in that may go', () => {
    assert.deepEqual(['api_tokens', 'api_keys', 'notification_settings', 'users', 'tasks'].map(lossKind), [null, null, null, null, null]);
    assert.deepEqual(['Sessions', 'auth_audit_logs', 'push_subscriptions', 'notifications', 'http_cache'].map(lossKind), ['sign-ins', 'sign-ins', 'sign-ins', 'old-notifications', 'caches']);
  });
  it('values: dates in any zone, whole numbers past 2^53, empty text is not nothing', () => {
    assert.equal(norm('2026-12-01 12:00:00+02'), norm('2026-12-01T10:00:00.000Z'));
    assert.notEqual(norm(9007199254740993n), norm(9007199254740992n));
    assert.notEqual(norm(''), norm(null));
    assert.notEqual(norm('2026-12-01 10:00:00.001 +00:00'), norm('2026-12-01 10:00:00.002 +00:00'));
  });
});

describe('carry', () => {
  const step = (over: object) => ({ type: 'carry' as const, table: 'tasks', key: ['uid'], columns: ['name'], rows: 'existing' as const, ...over });
  it('columns by key, with quotes kept and the type of a JSON column respected', () => {
    const o = old();
    row(o, 'tasks', 0).name = "it's; drop";
    const r = carrySql(step({ columns: ['name', 'meta'] }), o, moved(), { meta: 'json' });
    assert.equal(r?.rows, 2);
    assert.match(r?.sql ?? '', /"name":"it''s; drop","meta":\{"b":1,"a":2\}/);
    assert.match(r?.sql ?? '', /update public\."tasks" t set "name" = x\."name", "meta" = x\."meta" .* where t\."uid" is not distinct from x\."uid";/);
  });
  it('a missing row arrives with its owner under the new number', () => {
    const n = moved();
    n.tasks?.rows.splice(0, 1);
    const r = carrySql(step({ columns: ['name', 'user_id', 'parent_task_id'], rows: 'missing' }), old(), n, {});
    assert.equal(r?.rows, 1);
    assert.match(r?.sql ?? '', /"uid":"t2","name":"two","user_id":9,"parent_task_id":40/);
  });
  it('refuses a number, an unknown column, a key that fits two rows, and a pointer to a row that is not there', () => {
    const no = (s: object, re: RegExp, n = moved()) => assert.throws(() => carrySql(step(s), old(), n, {}), re);
    no({ columns: ['id'] }, /never carried/);
    no({ columns: ['nope'] }, /not in both/);
    no({ table: 'tasks_tags', key: ['label'], columns: ['task_id'] }, /tell the rows apart/);
    no({ columns: ['user_id'] }, /did not arrive/, { ...moved(), users: table([], { columns: ['id', 'email'], uniques: [['email']] }) });
  });
});

describe('strayFiles', () => {
  const was = { a: 'h1' };
  it('second copies nothing points at are fine; new or named ones are not', () => {
    assert.equal(strayFiles('up', was, { a: 'h1', 'x/b.pdf': 'h1' }, {}), null);
    assert.match(strayFiles('up', was, { a: 'h1', b: 'h2' }, {}) ?? '', /wrote 1 new files/);
    assert.match(strayFiles('up', was, { a: 'h1', 'x/b.pdf': 'h1' }, { t: table([{ f: '/up/x/b.pdf' }]) }) ?? '', /points at 1 files/);
  });
});

describe('comparePg', () => {
  const snap = (over: Partial<PgSnapshot> = {}): PgSnapshot => ({ tables: { 'a.public.t': { rows: 3, sum: '1:2' } }, sequences: { 'a.public.s': '7' }, objects: { 'a: indexes': 2 }, ...over });
  it('equal is equal', () => assert.deepEqual(comparePg(snap(), snap()), { same: ['a.public.t: 3 rows'], lost: [], refuse: [] }));
  for (const [what, over, re] of [
    ['a row less', { tables: { 'a.public.t': { rows: 2, sum: '1:1' } } }, /3 rows before, 2 after/],
    ['a changed value', { tables: { 'a.public.t': { rows: 3, sum: '1:3' } } }, /contents differ/],
    ['a table gone', { tables: {} }, /table is gone/],
    ['a counter reset', { sequences: { 'a.public.s': '1' } }, /counter was at 7/],
    ['an index gone', { objects: { 'a: indexes': 1 } }, /indexes: 2 before, 1 after/],
  ] as const) it(`${what} is refused`, () => assert.match(comparePg(snap(), snap(over)).refuse.join(), re));
});

describe('reading', () => {
  it('SQLite: rows, references and unique columns', async () => {
    const f = path.join(await mkdtemp(path.join(os.tmpdir(), 'mv-')), 'a.db');
    const db = new DatabaseSync(f);
    db.exec("create table u(id integer primary key, email text unique); create table t(id integer primary key, n integer, u_id integer references u(id)); insert into u values(1,'a'); insert into t values(1,9007199254740993,1)");
    db.close();
    const d = sqliteRows(f);
    assert.deepEqual(d.u?.uniques, [['email']]);
    assert.deepEqual(d.t?.refs, { u_id: 'u' });
    assert.equal(d.t?.rows[0]?.n, 9007199254740993n);
  });
  it('files: a changed byte, a missing file, and an odd name', () => {
    const was = parseFiles(`${'a'.repeat(64)}  ./x/a b\n${'b'.repeat(64)}  ./b\nother ./l\n`);
    assert.deepEqual(Object.keys(was).sort(), ['b', 'l', 'x/a b']);
    assert.deepEqual(compareFiles('up', was, { b: 'c', l: 'other' }).refuse, ['up: 1 of 3 files are gone', 'up: 1 of 3 files changed']);
    assert.deepEqual(compareFiles('up', was, was).same, ['up: 3 files']);
    assert.throws(() => parseFiles('garbage'), /file list/);
  });
});
