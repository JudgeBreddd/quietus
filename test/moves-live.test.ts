import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { Fault, MoveReport, PassedStage } from '../src/server/moves/engine.js';
import { CHECK_AFTER_H, LiveMoves, PROOF_MAX_H, UNDO_KEEP_DAYS, proofOf } from '../src/server/moves/live.js';
import type { PgSnapshot } from '../src/server/moves/snapshot.js';
import { type MoveRow, MoveStore } from '../src/server/moves/store.js';

const x = promisify(execFile);
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-28T12:00:00Z');
const OLD = 'services:\n  db:\n    image: postgres:15\n';
const NEW = 'services:\n  db:\n    image: postgres:18\n';
const ENV = 'PW=old\n';
const SNAP: PgSnapshot = { tables: { 'shop.public.orders': { rows: 3, sum: '1:1' }, 'shop.public.sessions': { rows: 2, sum: '2:2' } }, sequences: {}, objects: {} };
const report = (o: Partial<MoveReport> = {}): MoveReport => ({ result: 'passed', reason: null, same: ['orders: 3 rows'], lost: [], refuse: [], folders: [], seconds: 1, sources: [], oldFiles: [], output: [], ...o });

/** A stack `shop` on real folders. Docker is a stand-in, but every helper script really runs, with its mounts as paths. */
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mvl-'));
  const p = (...a: string[]): string => path.join(root, ...a);
  for (const d of ['shop', 'data/db', 'data/files', 'reh', 'stage/db']) mkdirSync(p(d), { recursive: true });
  const compose = p('shop', 'docker-compose.yml');
  writeFileSync(compose, OLD, { mode: 0o640 });
  writeFileSync(p('shop', '.env'), ENV, { mode: 0o600 });
  writeFileSync(p('data/db/PG_VERSION'), '15');
  writeFileSync(p('data/files/a.jpg'), 'photo');
  writeFileSync(p('stage/db/PG_VERSION'), '18');
  const s = { now: T0, calls: [] as string[][], logs: [] as string[], fault: null as Fault | null, down: [] as string[], outside: null as string | null, mentioned: null as string | null, mounts: '', restarts: 0, free: '99999999', empty: '', inPlace: SNAP, stageFails: false, asleep: false, dbAsleep: false, helpers: '' };
  const run = async (args: string[]): Promise<string> => {
    s.calls.push(args);
    const all = args.join(' ');
    if (args[0] === 'run') {
      const binds = args.flatMap((a) => { const m = /^type=bind,source=([^,]+),target=([^,]+)/.exec(a); return m ? [[m[2] ?? '', m[1] ?? ''] as const] : []; });
      const at = args.lastIndexOf('-c');
      let script = args[at + 1] ?? '';
      if (script.startsWith('df ')) return s.free;
      for (const [to, from] of binds) script = script.replace(new RegExp(`(?<![\\w/])${to}(?![\\w])`, 'g'), from);
      return (await x('sh', ['-c', script, ...args.slice(at + 2)])).stdout;
    }
    if (args[0] === 'exec') {
      if (all.includes('not exists (select 1 from')) return s.empty;
      if (all.includes('pg_database')) return 'shop\n';
      if (all.includes("n.nspname || '.' || c.relname")) return 'public.orders\npublic.sessions\n';
      if (all.includes('md5(t::text)')) return Object.entries(s.inPlace.tables).map(([t, v]) => `${t}\x1f${v.rows}\x1f${v.sum}\n`).join('');
      if (all.includes('select n.nspname, c.relname')) return 'public\x1forders\npublic\x1fsessions\n';
      return '';
    }
    if (args[0] === 'inspect' && all.includes('.Mounts')) return s.mounts;
    if (args[0] === 'inspect') return JSON.stringify([{ Name: '/shop-db', RestartCount: s.restarts }]);
    if (args[0] === 'ps') return all.includes('label=quietus.rehearsal=abcdef012345') && all.includes('label=quietus.rehearsal.owner=o') ? s.helpers : 'c1\n';
    return '';
  };
  const store = new MoveStore(new DatabaseSync(':memory:'));
  const folder = { service: 'db', from: p('data/db'), to: p('data/db-18') };
  const stage: PassedStage = { stop: async () => [{ service: 'db', user: 'shop', snapshot: SNAP }], folders: [{ ...folder, stage: p('stage/db') }], kept: [p('data/files')], composeText: NEW, envLines: ['NEWPW=x'] };
  const deps = {
    run, image: async () => 'quietus', owner: 'o', store, rehearsalDir: () => p('reh'), settleMaxS: () => 1,
    look: async () => ({ stackDir: p('shop'), composeFile: compose, composeArgs: ['-p', 'shop', '-f', compose], containers: { db: 'shop-db', app: 'shop-app' }, running: s.asleep ? [] : s.dbAsleep ? ['shop-app'] : ['shop-db', 'shop-app'], asleep: s.dbAsleep ? ['shop-db'] : [] }),
    // `down` counts for the new version only: the old one comes back unless a test says 'old'.
    settle: async (_n: string[], services: string[]) => services.map((service) => ({ service, settled: !(s.down.includes(service) && (readFileSync(compose, 'utf8') === NEW || s.down.includes('old'))) })),
    tryOn: async (_r: MoveRow, h: { fault?: (f: Fault) => void; passed?: (g: PassedStage) => Promise<void> }) => {
      if (s.stageFails) return report({ result: 'waits', reason: 'orders: 3 rows before, 2 after' });
      for (const f of ['export', 'import', 'compare'] as Fault[]) h.fault?.(f);
      await h.passed?.(stage);
      return report({ folders: [folder] });
    },
    outside: async () => s.outside, mentioned: async () => s.mentioned,
    log: (_r: MoveRow, o: string, sum: string) => void s.logs.push(`${o}: ${sum}`),
    now: () => s.now, fault: (f: Fault) => { if (f === s.fault) throw new Error(`forced at ${f}`); },
  };
  const live = new LiveMoves(deps);
  const row = (o: Partial<MoveRow> = {}): MoveRow => store.save({
    id: 'abcdef012345', stack: 'shop', service: 'db', toImage: 'postgres:18@sha256:x', by: 'quietus', state: 'proven', move: { v: 1, stack: 'shop', service: 'db', steps: [] } as never,
    report: report({ folders: [folder], sources: [p('data/db'), p('data/files')] }), proof: proofOf(OLD, ENV), made: [], undoDirs: [], retired: [], filled: [], note: null, createdAt: new Date(T0).toISOString(), reopenedAt: null, checkedAt: null, ...o,
  });
  const undoDir = p('data/.quietus-undo-abcdef012345');
  const asBefore = (): void => {
    assert.equal(readFileSync(compose, 'utf8'), OLD);
    assert.equal(readFileSync(p('shop/.env'), 'utf8'), ENV);
    assert.deepEqual(readdirSync(p('data')).sort(), ['db', 'files']);
    assert.equal(readFileSync(p('data/db/PG_VERSION'), 'utf8'), '15');
    assert.deepEqual(readdirSync(p('shop')).sort(), ['.env', 'docker-compose.yml']);
  };
  return { s, p, compose, store, live, row, undoDir, asBefore };
}
const stopped = (calls: string[][]): boolean => calls.some((c) => c[0] === 'stop' || c[0] === 'compose');

describe('before anything is stopped', () => {
  const cases: [string, RegExp, (t: ReturnType<typeof setup>) => MoveRow][] = [
    ['the proof is too old', /49 hours ago/, (t) => { t.s.now = T0 + (PROOF_MAX_H + 1) * HOUR; return t.row(); }],
    ['the compose file changed', /changed since/, (t) => { writeFileSync(t.compose, `${OLD}# mine\n`); return t.row(); }],
    ['.env changed', /changed since/, (t) => { writeFileSync(t.p('shop/.env'), 'PW=new\n'); return t.row(); }],
    ['a script reads the data', /nag\.py:25/, (t) => { t.s.outside = 'something else reads it: nag.py:25'; return t.row(); }],
    ['the new folder is there', /already exists/, (t) => { mkdirSync(t.p('data/db-18')); return t.row(); }],
    ['the disk is too full', /not enough free space/, (t) => { t.s.free = '1000'; return t.row(); }],
    ['the free space is unreadable', /not enough free space/, (t) => { t.s.free = '?'; return t.row(); }],
    ['it was done already', /already reopened/, (t) => t.row({ state: 'reopened' })],
  ];
  for (const [name, why, make] of cases) {
    it(`refuses when ${name}`, async () => {
      const t = setup();
      const r = await t.live.apply(make(t));
      assert.ok('refused' in r);
      assert.match(r.refused, why);
      assert.equal(stopped(t.s.calls), false);
      assert.equal(existsSync(t.undoDir), false);
    });
  }
});

describe('a real move', () => {
  it('puts the new version in place, keeps the old data and an undo copy', async () => {
    const t = setup();
    const r = await t.live.apply(t.row());
    assert.ok('row' in r);
    assert.equal(r.row.state, 'reopened');
    assert.equal(readFileSync(t.compose, 'utf8'), NEW);
    assert.equal(readFileSync(t.p('shop/.env'), 'utf8'), 'PW=old\nNEWPW=x\n');
    assert.equal(readFileSync(t.p('data/db/PG_VERSION'), 'utf8'), '15');
    assert.equal(readFileSync(t.p('data/db-18/PG_VERSION'), 'utf8'), '18');
    assert.equal(readFileSync(path.join(t.undoDir, 'compose.yml'), 'utf8'), OLD);
    assert.equal(readFileSync(path.join(t.undoDir, 'files/a.jpg'), 'utf8'), 'photo');
    assert.deepEqual(r.row.filled, [{ service: 'db', user: 'shop', tables: ['shop.public.orders'] }], 'sign-ins may be empty the next day');
    const ups = t.s.calls.filter((c) => c[0] === 'compose' && c.includes('up'));
    assert.deepEqual(ups[0]?.slice(-3), ['-d', '--no-deps', 'db'], 'the database is compared before the app can write');
    assert.equal(ups.length, 2);
  });
  for (const f of ['backup', 'export', 'import', 'compare', 'copy', 'start'] as Fault[]) {
    it(`a failure at ${f} leaves everything as it was`, async () => {
      const t = setup();
      t.s.fault = f;
      const r = await t.live.apply(t.row());
      assert.ok('row' in r);
      assert.equal(r.row.state, 'undone');
      assert.match(r.row.note ?? '', new RegExp(`^forced at ${f}$`));
      t.asBefore();
      assert.match(t.s.logs[0] ?? '', /^rolled-back/);
    });
  }
  it('undoes when data differs in place, when the app does not come up, and when the last try does not pass', async () => {
    for (const [set, why] of [
      [(t: ReturnType<typeof setup>) => { t.s.inPlace = { ...SNAP, tables: { ...SNAP.tables, 'shop.public.orders': { rows: 2, sum: '1:1' } } }; }, /not the data that was tried.*3 rows before, 2 after/],
      [(t: ReturnType<typeof setup>) => { t.s.down = ['app']; }, /app did not come up/],
      [(t: ReturnType<typeof setup>) => { t.s.stageFails = true; }, /3 rows before, 2 after/],
    ] as const) {
      const t = setup();
      set(t);
      const r = await t.live.apply(t.row());
      assert.ok('row' in r);
      assert.equal(r.row.state, 'undone');
      assert.match(r.row.note ?? '', why);
      t.asBefore();
    }
  });
  it('keeps the evidence and says so when the old version does not come back', async () => {
    const t = setup();
    t.s.down = ['app', 'old'];
    const r = await t.live.apply(t.row());
    assert.ok('row' in r);
    assert.equal(readFileSync(t.compose, 'utf8'), OLD);
    assert.ok(existsSync(t.undoDir) && existsSync(t.p('data/db-18')));
    assert.match(t.s.logs[0] ?? '', /^error: .*needs a look/);
  });
});

describe('Quietus was killed in the middle', () => {
  it('stopped: starts the old version again', async () => {
    const t = setup();
    t.row({ state: 'stopped' });
    assert.equal(await t.live.recover(), 1);
    t.asBefore();
    assert.equal(t.store.get('abcdef012345')?.state, 'undone');
    assert.equal(await t.live.recover(), 0);
  });
  it('switched: puts the old files back and removes the new folder', async () => {
    const t = setup();
    const r = await t.live.apply(t.row());
    assert.ok('row' in r);
    t.store.save({ ...r.row, state: 'switched' });
    await t.live.recover();
    t.asBefore();
  });
  it('ends a helper the kill left behind before anything else', async () => {
    const t = setup();
    t.s.helpers = 'h1\nh2\n';
    t.row({ state: 'stopped' });
    await t.live.recover();
    assert.deepEqual(t.s.calls[1], ['rm', '-f', 'h1', 'h2']);
    t.asBefore();
  });
  it('leaves a move alone whose app was open again', async () => {
    const t = setup();
    await t.live.apply(t.row());
    assert.equal(await t.live.recover(), 0);
    assert.equal(readFileSync(t.compose, 'utf8'), NEW);
  });
});

describe('the next day and the undo copy', () => {
  const moved = async () => {
    const t = setup();
    await t.live.apply(t.row());
    t.s.calls.length = 0;
    return t;
  };
  const state = (t: ReturnType<typeof setup>): string | undefined => t.store.get('abcdef012345')?.state;
  it('waits for the day, then keeps the old folder in the undo copy', async () => {
    const t = await moved();
    await t.live.nextDay();
    assert.equal(state(t), 'reopened');
    t.s.now += CHECK_AFTER_H * HOUR;
    await t.live.nextDay();
    assert.equal(state(t), 'checked');
    assert.equal(existsSync(t.p('data/db')), false);
    assert.equal(readFileSync(path.join(t.undoDir, 'db/PG_VERSION'), 'utf8'), '15');
  });
  it('a problem undoes nothing, keeps the copy and is said', async () => {
    for (const [set, why] of [
      [(t: ReturnType<typeof setup>) => { t.s.down = ['app']; }, /app did not come up/],
      [(t: ReturnType<typeof setup>) => { t.s.restarts = 2; }, /restarted 2 times/],
      [(t: ReturnType<typeof setup>) => { t.s.empty = 'shop.public.orders\n'; }, /orders had rows at the move and has none now/],
    ] as const) {
      const t = await moved();
      set(t);
      t.s.now += CHECK_AFTER_H * HOUR;
      await t.live.nextDay();
      assert.equal(state(t), 'check-failed');
      assert.match(t.store.get('abcdef012345')?.note ?? '', why);
      assert.equal(readFileSync(t.compose, 'utf8'), NEW);
      assert.ok(existsSync(t.p('data/db')) && existsSync(t.undoDir));
      assert.match(t.s.logs.at(-1) ?? '', /^error/);
    }
  });
  const month = async () => {
    const t = await moved();
    t.s.now += CHECK_AFTER_H * HOUR;
    await t.live.nextDay();
    t.s.now += UNDO_KEEP_DAYS * 24 * HOUR;
    return t;
  };
  it('deletes the copy after 30 good days, and only the copy', async () => {
    const t = await month();
    t.s.now -= 1;
    await t.live.clean();
    assert.ok(existsSync(t.undoDir), 'not a moment early');
    t.s.now += 1;
    await t.live.clean();
    assert.equal(state(t), 'closed');
    assert.deepEqual(readdirSync(t.p('data')).sort(), ['db-18', 'files']);
  });
  it('keeps it when the app is down, it is in use or named, or the manifest is not its own', async () => {
    const down = await month();
    down.s.down = ['app'];
    await down.live.clean();
    assert.equal(state(down), 'checked', 'asked again on a better day');
    const cases: [(t: ReturnType<typeof setup>) => void, RegExp][] = [
      [(t) => { t.s.mounts = `${t.undoDir}/db\n`; }, /a container uses/],
      [(t) => { t.s.mentioned = '/stacks/x/compose.yaml:4'; }, /compose\.yaml:4 still names it/],
      [(t) => writeFileSync(path.join(t.undoDir, 'manifest.json'), '{"id":"000000000000"}'), /names another move/],
    ];
    for (const [set, why] of cases) {
      const t = await month();
      set(t);
      await t.live.clean();
      assert.ok(existsSync(path.join(t.undoDir, 'db/PG_VERSION')));
      assert.match(t.store.get('abcdef012345')?.note ?? '', why);
    }
  });
});

describe('an app that sleeps', () => {
  it('sleeps again after its move, and the next-day check waits until it runs', async () => {
    const t = setup();
    t.s.asleep = true;
    const r = await t.live.apply(t.row());
    assert.ok('row' in r);
    assert.equal(r.row.state, 'reopened');
    assert.deepEqual(t.s.calls.at(-1), ['stop', '-t', '60', 'shop-db', 'shop-app']);
    t.s.now += CHECK_AFTER_H * HOUR;
    await t.live.nextDay();
    assert.equal(t.store.get('abcdef012345')?.state, 'reopened');
    t.s.asleep = false;
    await t.live.nextDay();
    assert.equal(t.store.get('abcdef012345')?.state, 'checked');
  });

  it('the next-day check also waits while only its database sleeps and another container of the app runs', async () => {
    const t = setup();
    assert.ok('row' in (await t.live.apply(t.row())));
    t.s.now += CHECK_AFTER_H * HOUR;
    t.s.dbAsleep = true;
    await t.live.nextDay();
    assert.equal(t.store.get('abcdef012345')?.state, 'reopened');
    t.s.dbAsleep = false;
    await t.live.nextDay();
    assert.equal(t.store.get('abcdef012345')?.state, 'checked');
  });
});
