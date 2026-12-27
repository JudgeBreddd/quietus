import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PendingUpdate, UpdateTier } from '../src/shared/types.js';
import { decideUpdateAction, parseWatcherPayload, type NormalizedWatcherEvent, type UpdateActionDecision } from '../src/server/watchers.js';
import { makeStack } from './helpers/make-stack.js';

type Diff = PendingUpdate['semverDiff'];

/**
 * R13: the whole tier x update-type table. Only an update Quietus can prove is a patch, a minor step or a rebuild of the
 * same version runs by itself on `auto-minor`; `major` and `unknown` (no version to compare) go to the agent queue.
 */
const TABLE: Record<UpdateTier, Record<Diff, UpdateActionDecision>> = {
  unassigned: { patch: 'notify-only', minor: 'notify-only', major: 'notify-only', unknown: 'notify-only', digest: 'notify-only' },
  pinned: { patch: 'ignore', minor: 'ignore', major: 'ignore', unknown: 'ignore', digest: 'ignore' },
  'agent-only': { patch: 'queue-agent', minor: 'queue-agent', major: 'queue-agent', unknown: 'queue-agent', digest: 'queue-agent' },
  'auto-all': { patch: 'auto-update', minor: 'auto-update', major: 'auto-update', unknown: 'auto-update', digest: 'auto-update' },
  'auto-minor': { patch: 'auto-update', minor: 'auto-update', major: 'queue-agent', unknown: 'queue-agent', digest: 'auto-update' },
};

const TIERS = Object.keys(TABLE) as UpdateTier[];

function ev(semverDiff: Diff): NormalizedWatcherEvent {
  return { containerName: 'app', image: 'example/app', currentTag: '1.2.3', newTag: '1.2.4', semverDiff, watcher: 'wud' };
}

describe('R13: decideUpdateAction, tier x update type', () => {
  for (const tier of TIERS) {
    for (const diff of Object.keys(TABLE[tier]) as Diff[]) {
      it(`${tier} + ${diff} -> ${TABLE[tier][diff]}`, () => {
        assert.equal(decideUpdateAction(makeStack({ name: 'app', tier }), ev(diff)), TABLE[tier][diff]);
      });
    }
  }
});

describe('R13: a floating tag is unclassified on every tier', () => {
  // `latest` -> `latest` with a new digest: nothing says how big the change is.
  const floating = parseWatcherPayload('wud', { name: 'app', image: { name: 'example/app', tag: { value: 'latest' } }, result: { tag: 'latest', digest: 'sha256:' + 'b'.repeat(64) } });
  for (const tier of TIERS) {
    it(`${tier} + floating latest -> ${TABLE[tier].unknown}`, () => {
      assert.equal(floating?.semverDiff, 'unknown');
      assert.equal(decideUpdateAction(makeStack({ name: 'app', tier }), floating!), TABLE[tier].unknown);
    });
  }

  it('auto-minor: 2024.1 -> latest-ls123 is not applied by itself (the row failure)', () => {
    const e = parseWatcherPayload('custom', { container: 'app', image: 'example/app', currentTag: '2024.1', newTag: 'latest-ls123' });
    assert.equal(e?.semverDiff, 'unknown');
    assert.equal(decideUpdateAction(makeStack({ name: 'app', tier: 'auto-minor' }), e!), 'queue-agent');
  });

  it('a held stack only notifies, whatever the tier and type', () => {
    for (const tier of TIERS) {
      assert.equal(decideUpdateAction(makeStack({ name: 'app', tier, hold: { reason: 'r', since: '2026-01-01T00:00:00.000Z' } }), ev('patch')), 'notify-only');
    }
  });
});
