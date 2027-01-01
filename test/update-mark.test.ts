import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bySize, markWhen } from '../src/client/lib/update-mark.js';
import type { StacksResponse } from '../src/shared/api.js';
import type { PendingUpdate, StackRecord, UpdateMark, UpdateTier } from '../src/shared/types.js';
import { protectedRig } from './helpers/protected-rig.js';

// 0.3.1: the label of a waiting update (Major, Installs by itself, Your choice) comes from the code that installs it.

const NOW = Date.now();
const at = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const base = { serviceName: 'web', containerName: 'vault-web', watcher: 'wud' as const, detectedAt: at(-2) };
const SIZES: Record<string, PendingUpdate> = {
  patch: { ...base, currentTag: '1.25.0', newTag: '1.25.1', semverDiff: 'patch' },
  minor: { ...base, currentTag: '1.25.0', newTag: '1.26.0', semverDiff: 'minor' },
  major: { ...base, currentTag: '1.25.0', newTag: '2.0.0', semverDiff: 'major' },
  'a major sent without the old version': { ...base, currentTag: '2.0.0', newTag: '2.0.0', semverDiff: 'digest' },
  rebuild: { ...base, currentTag: '1.25.0', newTag: '1.25.0', semverDiff: 'digest' },
  latest: { ...base, currentTag: 'latest', newTag: 'latest', semverDiff: 'unknown' },
};
const STATES: Record<string, (p: PendingUpdate) => Partial<StackRecord>> = {
  plain: () => ({}),
  'on hold': () => ({ hold: { reason: 'a rollback failed', since: at(-1) } }),
  stopped: (p) => ({ operatorStopped: { [p.containerName]: at(-1) } }),
  'put back': (p) => ({ failedUpdates: [{ serviceName: p.serviceName, tag: p.newTag, failedAt: at(-1), message: 'health check failed' }] }),
  'download failed, tried again later': (p) => ({ failedUpdates: [{ serviceName: p.serviceName, tag: p.newTag, failedAt: at(-1), message: 'timeout', retryAt: at(3) }] }),
  'a briefing says move': (p) => ({ briefings: [{ serviceName: p.serviceName, currentTag: p.currentTag, newTag: p.newTag, verdict: 'move', why: 'w', points: [], releases: 1, at: at(-1), by: 'owner' }] }),
};
const TIERS: UpdateTier[] = ['auto-minor', 'auto-all', 'agent-only', 'unassigned', 'pinned'];

type Rig = Awaited<ReturnType<typeof protectedRig>>;
/** `vault` is the protected app of the rig, `plain` the other one. */
const APPS = { vault: { serviceName: 'web', containerName: 'vault-web' }, plain: { serviceName: 'app', containerName: 'plain-app' } };
type App = keyof typeof APPS;
async function markOf(r: Rig, app: App = 'vault'): Promise<UpdateMark> {
  const { stacks } = (await (await r.ui('GET', '/api/stacks')).json()) as StacksResponse;
  const m = stacks.find((s) => s.name === app)?.pendingUpdates?.[0]?.mark;
  assert.ok(m, 'every waiting update has a label');
  return m;
}

describe('0.3.1: the label and the night window agree', () => {
  for (const app of ['vault', 'plain'] as const) {
    it(`${app === 'vault' ? 'protected' : 'not protected'}: every tier, size and state`, async (t) => {
      const r = await protectedRig(t);
      r.db.updateSettings({ watchOnly: false });
      const ran: string[] = [];
      t.mock.method(r.updater, 'executeUpdate', async (_s: StackRecord, _service: string, tag: string) => (ran.push(tag), { ok: true, rolledBack: false, backupId: 'b', message: 'done' }));
      const clean: Partial<StackRecord> = { hold: null, operatorStopped: {}, failedUpdates: [], briefings: [] };
      const seen = { major: 0, itself: 0, choice: 0 };
      for (const tier of TIERS) {
        for (const [size, sized] of Object.entries(SIZES)) {
          const p = { ...sized, ...APPS[app] };
          for (const [state, patch] of Object.entries(STATES)) {
            const what = `${tier}, ${size}, ${state}`;
            r.db.updateStack(app, { ...clean, tier, pendingUpdates: [p], ...patch(p) });
            const m = await markOf(r, app);
            seen[m.kind] += 1;
            ran.length = 0;
            await r.updater.runDueWindowedUpdates();
            // A retry is by itself, but not yet: it must not run now, and must run with its wait over.
            if (state.startsWith('download')) {
              assert.deepEqual(ran, [], `${what}: before its time`);
              r.db.updateStack(app, { failedUpdates: [{ ...STATES[state]!(p).failedUpdates![0]!, retryAt: at(-0.5) }] });
              await r.updater.runDueWindowedUpdates();
            }
            assert.equal(m.byItself, ran.length === 1, `${what}: the label says ${JSON.stringify(m)}, the window installed [${ran.join()}]`);
            if (m.kind !== 'major') assert.equal(m.kind, m.byItself ? 'itself' : 'choice', what);
            if (size.includes('major')) assert.equal(m.kind, 'major', what);
          }
        }
      }
      assert.ok(seen.major > 20 && seen.itself > 5 && seen.choice > 20, JSON.stringify(seen));
    });
  }
});

describe('0.3.1: the label of each kind, by hand', () => {
  const rows: Array<[string, Partial<StackRecord>, string, UpdateMark, App?]> = [
    ['protected, auto-minor, minor', { tier: 'auto-minor' }, 'minor', { kind: 'itself', byItself: true }],
    ['the same with a night window', { tier: 'auto-minor', tags: ['protected', 'window:02-05'] }, 'minor', { kind: 'itself', byItself: true, window: '02-05' }],
    ['protected, auto-minor, major', { tier: 'auto-minor' }, 'major', { kind: 'major', byItself: false }],
    ['protected, auto-minor, latest', { tier: 'auto-minor' }, 'latest', { kind: 'choice', byItself: false }],
    ['no update choice yet', { tier: 'unassigned' }, 'minor', { kind: 'choice', byItself: false }],
    ['an agent does its updates', { tier: 'agent-only' }, 'minor', { kind: 'choice', byItself: false }, 'plain'],
    ['auto-all takes a major by itself, and it is still a major', { tier: 'auto-all' }, 'major', { kind: 'major', byItself: true }, 'plain'],
  ];
  for (const [what, patch, size, want, app = 'vault'] of rows) {
    it(what, async (t) => {
      const r = await protectedRig(t);
      r.db.updateSettings({ watchOnly: false });
      r.db.updateStack(app, { pendingUpdates: [{ ...SIZES[size]!, ...APPS[app] }], ...patch });
      assert.deepEqual(await markOf(r, app), want);
    });
  }

  it('watch-only: nothing installs by itself', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ watchOnly: true });
    r.db.updateStack('vault', { tier: 'auto-minor', pendingUpdates: [SIZES.minor!] });
    assert.deepEqual(await markOf(r), { kind: 'choice', byItself: false });
    r.db.updateStack('vault', STATES['download failed, tried again later']!(SIZES.minor!));
    assert.deepEqual(await markOf(r), { kind: 'choice', byItself: false }, 'nor is a download tried again');
  });

  it('held by its recipe, or with no digest to install: not by itself', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ watchOnly: false });
    for (const held of [{ recipeHold: { reason: 'the recipe is stale', wayOut: [], at: at(-1) } }, { watcher: 'registry' as const }]) {
      r.db.updateStack('vault', { tier: 'auto-minor', pendingUpdates: [{ ...SIZES.rebuild!, ...held }] });
      assert.deepEqual(await markOf(r), { kind: 'choice', byItself: false }, JSON.stringify(held));
    }
  });

  it('a recipe with a cost waits for a click, and the label says so before the first try', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ watchOnly: false });
    r.db.updateStack('vault', { tier: 'auto-minor', pendingUpdates: [SIZES.minor!] });
    assert.equal((await markOf(r)).kind, 'itself');
    r.updater.useRecipes({ store: r.built.recipes, liveProof: async () => ({ oldDigest: null, composeHash: '', secrets: [] }), policy: () => 'wait' });
    r.built.recipes.save({ v: 1, stack: 'vault', steps: [{ type: 'wait-healthy', service: 'web', maxS: 60 }], costs: ['sign in again'], provenAgainst: null });
    assert.equal((await markOf(r)).kind, 'choice');
  });
});

describe('0.3.1: an app with several waiting updates', () => {
  const up = (serviceName: string, kind: UpdateMark['kind']): PendingUpdate => ({ ...SIZES.minor!, serviceName, mark: { kind, byItself: kind === 'itself' } });
  it('the biggest comes first, equal ones keep their order', () => {
    const list = [up('a', 'itself'), up('b', 'choice'), up('c', 'major'), up('d', 'major')];
    assert.deepEqual(bySize({ pendingUpdate: list[0]!, pendingUpdates: list }).map((p) => p.serviceName), ['c', 'd', 'b', 'a']);
    assert.deepEqual(bySize({ pendingUpdate: null, pendingUpdates: [] }), []);
  });
  it('the line under the label', () => {
    assert.equal(markWhen({ kind: 'itself', byItself: true, window: '02-05' }), 'In its window, 02-05');
    assert.equal(markWhen({ kind: 'itself', byItself: true }), 'At the next check');
    assert.equal(markWhen({ kind: 'major', byItself: true, window: '02-05' }), 'By itself in its window, 02-05');
    assert.equal(markWhen({ kind: 'major', byItself: false, window: '02-05' }), null);
    assert.equal(markWhen(undefined), null);
  });
});
