import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { OperationConflictError } from '../src/server/locks.js';
import { releaseLink, restoredBackup } from '../src/server/moves/facts.js';
import { MoveScheduler, type MoveSchedulerDeps, wantsMove } from '../src/server/moves/scheduler.js';
import { type MoveRow, MoveStore } from '../src/server/moves/store.js';
import type { PendingUpdate, QuietusSettings, StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

const NIGHT = () => new Date(2026, 11, 29, 3, 0);
const NOON = () => new Date(2026, 11, 29, 12, 0);
const pending = (o: Partial<PendingUpdate> = {}): PendingUpdate => ({ serviceName: 'db', containerName: 'shop-db', currentTag: '15-alpine', newTag: '18-alpine', semverDiff: 'major', watcher: 'wud', detectedAt: '2026-12-28T00:00:00Z', ...o });
const shop = (o: Partial<StackRecord> = {}): StackRecord =>
  makeStack({ name: 'shop', tier: 'auto-all', tags: ['window:02-05'], containers: [makeContainer({ name: 'shop-db', serviceName: 'db', image: 'postgres:15-alpine', currentTag: '15-alpine' })], pendingUpdates: [pending()], ...o });

function setup(stack: StackRecord = shop(), o: { settings?: Partial<QuietusSettings>; prove?: 'proven' | 'waits' | 'busy'; apply?: 'reopened' | 'undone' | 'refused'; stale?: boolean; agent?: boolean; backupNot?: string } = {}) {
  const s = { stack, did: [] as string[], to: '', agents: -1, day: '2026-12-28' };
  const store = new MoveStore(new DatabaseSync(':memory:'));
  let n = 0;
  const save = (state: MoveRow['state'], to: string, steps: unknown[] = [{ type: 'postgres-major' }], note: string | null = null): MoveRow =>
    store.save({ id: `${n++}`.padStart(12, '0'), stack: 'shop', service: 'db', toImage: to, by: 'quietus', state, move: { v: 1, stack: 'shop', service: 'db', steps, losses: [] } as never, report: {} as never, proof: '', made: [], undoDirs: [], retired: [], filled: [], note, createdAt: `${s.day}T00:00:${String(n).padStart(2, '0')}Z`, reopenedAt: null, checkedAt: null });
  const deps: MoveSchedulerDeps = {
    store, getStack: () => s.stack, listStacks: () => [s.stack],
    settings: () => ({ rehearsalDir: '/reh', watchOnly: false, ...o.settings }) as QuietusSettings,
    providers: (clicked) => (clicked || o.agent ? [{ provider: 'claude' } as never] : []),
    digest: async () => ({ digest: `sha256:${'c'.repeat(64)}` }),
    backupNot: () => o.backupNot ?? null, link: () => 'https://example.com/r', longWait: (_s, p, w) => void s.did.push(`long: ${p.newTag} ${w.why}`),
    moved: () => void s.did.push('moved'), undone: () => void s.did.push('undone'), changed: () => undefined,
    agents: true,
    manager: {
      prove: async (q) => {
        s.did.push('prove'); s.to = q.to; s.agents = q.providers.length;
        if (o.prove === 'busy') throw new OperationConflictError('host', 'rehearsal');
        return o.prove === 'waits' ? save('waits', q.to, [], 'the data differs') : save('proven', q.to);
      },
      again: { stale: () => o.stale === true, run: async (r) => { s.did.push('again'); return store.save({ ...r, state: 'proven' }); } },
      apply: async (r) => {
        s.did.push('apply');
        return o.apply === 'refused' ? { refused: 'nag.py:25 reads it' } : { row: store.save({ ...r, state: o.apply ?? 'reopened' }) };
      },
      wait: (r, why) => { s.did.push(`wait: ${why}`); return 'move' in r ? store.save({ ...r, state: 'waits', note: why }) : save('waits', r.to, [], why); },
    },
  };
  return { s, store, save, m: new MoveScheduler(deps) };
}
const IMAGE = `postgres:18-alpine@sha256:${'c'.repeat(64)}`;

describe('which updates are moves', () => {
  it('a Postgres major, a failed try or a briefing that said so; nothing else', () => {
    const app = shop({ containers: [makeContainer({ name: 'shop-db', serviceName: 'db', image: 'app:1', currentTag: '1.0.0' })] });
    const p = pending({ currentTag: '1.0.0', newTag: '2.0.0' });
    assert.equal(wantsMove(shop(), pending()), true);
    assert.equal(wantsMove(shop(), pending({ newTag: '15.9-alpine', semverDiff: 'minor' })), false);
    assert.equal(wantsMove(app, p), false);
    const b = { serviceName: 'db', currentTag: '1.0.0', newTag: '2.0.0', why: '', points: [] as string[], releases: 1, at: '', by: 'quietus' as const };
    assert.equal(wantsMove({ ...app, briefings: [{ ...b, verdict: 'move' }] }, p), true);
    assert.equal(wantsMove({ ...app, briefings: [{ ...b, verdict: 'go' }] }, p), false);
    assert.equal(wantsMove({ ...app, briefings: [{ ...b, newTag: '1.9.0', verdict: 'move' }] }, p), false);
    assert.equal(wantsMove(shop({ containers: [makeContainer({ name: 'shop-db', serviceName: 'db', image: 'mysql:8', currentTag: '8' })] }), pending({ currentTag: '8', newTag: '9' })), false);
  });
});

describe('by itself', () => {
  it('tries on a copy, then moves, once, in the window', async () => {
    const t = setup();
    assert.equal(await t.m.tick(NOON), 0);
    assert.deepEqual(t.s.did, []);
    assert.equal(await t.m.tick(NIGHT), 1);
    assert.deepEqual(t.s.did, ['prove', 'apply', 'moved']);
    assert.equal(t.s.to, IMAGE);
    assert.equal(t.s.agents, 0, 'no agent unless the owner switched them on');
    assert.equal(await t.m.tick(NIGHT), 0);
    assert.equal(t.s.did.length, 3);
  });
  const never: [string, StackRecord, Partial<QuietusSettings>][] = [
    ['another tier', shop({ tier: 'auto-minor' }), {}],     ['a held stack', shop({ hold: { reason: 'x', at: '' } as never }), {}], ['an app its owner stopped', shop({ operatorStopped: { 'shop-db': 'x' } as never }), {}],
    ['watch-only', shop({ tags: [] }), { watchOnly: true }], ['no rehearsal folder', shop({ tags: [] }), { rehearsalDir: '' }],
  ];
  for (const [what, stack, settings] of never) {
    it(`never: ${what}`, async () => {
      const t = setup(stack, { settings });
      assert.equal(await t.m.tick(NIGHT), 0);
      assert.deepEqual(t.s.did, []);
    });
  }
  it('a search that ends after the window moves the next night, on a proof that still holds', async () => {
    const t = setup();
    const times = [NIGHT(), NOON()];
    assert.equal(await t.m.tick(() => times.shift() ?? NOON()), 0);
    assert.deepEqual(t.s.did, ['prove']);
    assert.equal(await t.m.tick(NIGHT), 1);
    assert.deepEqual(t.s.did, ['prove', 'apply', 'moved']);
  });
  it('an old proof is tried again on a copy, without a new search', async () => {
    const t = setup(shop(), { stale: true });
    t.save('proven', IMAGE);
    await t.m.tick(NIGHT);
    assert.deepEqual(t.s.did, ['again', 'apply', 'moved']);
  });
  it('one search per version within the week: a wait, an undo and a failed check are not repeated; a newer version is', async () => {
    for (const state of ['waits', 'undone', 'check-failed'] as const) {
      const t = setup();
      t.save(state, IMAGE);
      await t.m.tick(NIGHT);
      assert.deepEqual(t.s.did, [], state);
      t.s.stack = shop({ pendingUpdates: [pending({ newTag: '19-alpine' })] });
      await t.m.tick(NIGHT);
      assert.deepEqual(t.s.did, ['prove', 'apply', 'moved'], state);
    }
  });
  it('an undo is told, a refusal waits with its reason, a busy host is asked again', async () => {
    const undone = setup(shop(), { apply: 'undone' });
    assert.equal(await undone.m.tick(NIGHT), 0);
    assert.deepEqual(undone.s.did, ['prove', 'apply', 'undone']);
    const refused = setup(shop(), { apply: 'refused' });
    await refused.m.tick(NIGHT);
    assert.equal(refused.store.list('shop')[0]?.note, 'nag.py:25 reads it');
    const busy = setup(shop(), { prove: 'busy' });
    await busy.m.tick(NIGHT);
    await busy.m.tick(NIGHT);
    assert.deepEqual(busy.s.did, ['prove', 'prove']);
    assert.equal(busy.store.list('shop').length, 0);
  });
});

describe("the owner's click", () => {
  const settled = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  it('moves at any hour, on any tier, with an agent, and again after a wait', async () => {
    const t = setup(shop({ tier: 'auto-minor' }));
    t.save('waits', IMAGE, []);
    assert.equal(t.m.start(t.s.stack, pending()), null);
    assert.match(t.m.start(t.s.stack, pending()) ?? '', /already running/);
    await settled();
    assert.deepEqual(t.s.did, ['prove', 'apply', 'moved']);
    assert.equal(t.s.agents, 1);
    assert.equal(t.m.running('shop'), false);
  });
  it('says why when it cannot', async () => {
    assert.match(setup(shop(), { settings: { rehearsalDir: '' } }).m.start(shop(), pending()) ?? '', /no rehearsal folder/);
    assert.match(setup().m.start(shop({ containers: [] }), pending()) ?? '', /no container/);
    const t = setup(shop(), { prove: 'busy' });
    t.m.start(shop(), pending());
    await settled();
    assert.match(t.store.list('shop')[0]?.note ?? '', /already in progress/);
  });
});

describe('the weekly look', () => {
  const cases: [string, MoveRow['state'], string, unknown[], 'quietus' | 'agent', string[]][] = [
    ['a found move is tried again without a search, after a week', 'waits', '2026-12-21', [{}], 'agent', ['again', 'apply', 'moved']],
    ['not after six days', 'waits', '2026-12-24', [{}], 'agent', []],
    ["Quietus's own steps are looked for again after a week", 'waits', '2026-12-21', [], 'quietus', ['prove', 'apply', 'moved']],
    ['an agent does not search again after a week', 'waits', '2026-12-21', [], 'agent', []],
    ['but after four', 'waits', '2026-11-30', [], 'agent', ['prove', 'apply', 'moved']],
    ['an undone move is tried once more', 'undone', '2026-12-21', [{}], 'quietus', ['again', 'apply', 'moved']],
    ['a failed check is never touched', 'check-failed', '2026-11-01', [{}], 'quietus', []],
  ];
  for (const [what, state, day, steps, by, did] of cases) {
    it(what, async () => {
      const t = setup();
      t.s.day = day;
      const r = t.save(state, IMAGE, steps, 'x');
      t.store.save({ ...r, by });
      t.s.day = '2026-12-28';
      await t.m.tick(NIGHT);
      assert.deepEqual(t.s.did, did);
    });
  }
  it('a second undo is the end of it', async () => {
    const t = setup();
    t.s.day = '2026-12-01';
    t.save('undone', IMAGE);
    t.save('undone', IMAGE);
    await t.m.tick(NIGHT);
    assert.deepEqual(t.s.did, []);
    assert.equal(t.m.wait(t.s.stack, pending(), NIGHT())?.next, undefined);
  });
});

describe('a protected app', () => {
  const prot = () => shop({ tags: ['protected', 'window:02-05'] });
  it('moves only with a restored backup, by itself and by click', async () => {
    const not = setup(prot(), { backupNot: 'no backup of it has been restored in a copy yet' });
    assert.equal(await not.m.tick(NIGHT), 0);
    assert.deepEqual(not.s.did, []);
    assert.match(not.m.start(not.s.stack, pending()) ?? '', /no backup of it/);
    assert.match(not.m.wait(not.s.stack, pending(), NIGHT())?.why ?? '', /protected, and no backup/);
    const t = setup(prot());
    assert.equal(await t.m.tick(NIGHT), 1);
  });
  it('what counts as restored', () => {
    const now = Date.parse('2026-12-28T00:00:00Z');
    const p = (state: 'restored' | 'failed' | 'not-tried', at: string) => ({ proof: { state, at: `${at}T00:00:00Z`, detail: 'd' } });
    assert.equal(restoredBackup([p('restored', '2026-12-20')], now), null);
    assert.equal(restoredBackup([{}, p('not-tried', '2026-12-27'), p('restored', '2026-12-20')], now), null);
    assert.match(restoredBackup([p('failed', '2026-12-27'), p('restored', '2026-12-20')], now) ?? '', /could not be restored/);
    assert.match(restoredBackup([p('restored', '2026-11-20')], now) ?? '', /from 2026-11-20/);
    assert.match(restoredBackup([p('not-tried', '2026-12-27')], now) ?? '', /yet \(d\)/);
    assert.match(restoredBackup([{}], now) ?? '', /has been restored in a copy yet$/);
  });
  it('the link is the releases page, or Docker Hub', () => {
    const l = (image: string, source?: string) => releaseLink({ image, labels: source ? { 'org.opencontainers.image.source': source } : {} }, '18-alpine');
    assert.equal(l('ghcr.io/a/b:1'), 'https://github.com/a/b/releases');
    assert.equal(l('x/y:1', 'https://github.com/a/b.git'), 'https://github.com/a/b/releases');
    assert.equal(l('postgres:15-alpine'), 'https://hub.docker.com/_/postgres/tags?name=18-alpine');
    assert.equal(l('quay.io/a/b:1'), null);
  });
});

describe('a long wait', () => {
  it('is said once per version, only when the owner can end it', () => {
    const old = pending({ detectedAt: '2026-12-10T00:00:00Z' });
    const t = setup(shop({ tier: 'auto-minor', pendingUpdates: [old] }));
    assert.equal(t.m.longWaits(new Date('2026-12-20T00:00:00Z')), 0);
    assert.equal(t.m.longWaits(NIGHT()), 1);
    assert.equal(t.m.longWaits(NIGHT()), 0);
    t.s.stack = shop({ tier: 'auto-minor', pendingUpdates: [{ ...old, newTag: '19-alpine' }] });
    assert.equal(t.m.longWaits(NIGHT()), 1);
    for (const o of [{ tier: 'pinned' }, { tier: 'auto-all' }, { operatorStopped: { x: 'y' } }] as Partial<StackRecord>[]) {
      assert.equal(setup(shop({ ...o, pendingUpdates: [old] })).m.longWaits(NOON()), 0, JSON.stringify(o));
    }
  });
});
