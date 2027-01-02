import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type WaitFacts, waitOf } from '../src/shared/waits.js';
import type { PendingUpdate, StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const p = (o: Partial<PendingUpdate> = {}): PendingUpdate => ({ serviceName: 'app', containerName: 'a', currentTag: '1.0.0', newTag: '1.1.0', semverDiff: 'minor', watcher: 'wud', detectedAt: '2026-12-20T00:00:00Z', ...o });
const s = (o: Partial<StackRecord> = {}): StackRecord => makeStack({ name: 'a', tier: 'auto-all', containers: [makeContainer({ name: 'a', serviceName: 'app', image: 'app:1.0.0', currentTag: '1.0.0' })], ...o });
const f = (o: Partial<WaitFacts> = {}): WaitFacts => ({ now: NOW, watchOnly: false, isMove: false, movesOff: null, moving: false, move: null, decision: 'auto-update', closedWindow: null, backupNot: null, link: 'https://example.com', agents: true, ...o });
const move = { state: 'waits', note: 'nag.py:25 reads it', createdAt: '2026-12-27T00:00:00Z', by: 'quietus' as const, found: true, undone: 0 };
const failed = { serviceName: 'app', tag: '1.1.0', failedAt: '2026-12-21T00:00:00Z', message: 'did not start' };

describe('why an update waits', () => {
  const rows: [string, StackRecord, PendingUpdate, WaitFacts, RegExp, boolean][] = [
    ['on hold', s({ hold: { reason: 'rollback failed', since: '' } }), p(), f(), /on hold: rollback failed/, true],
    ['a move runs', s(), p(), f({ moving: true }), /trying the move now/, false],
    ['a move waits', s(), p(), f({ move }), /nag\.py:25 reads it.*again after 2027-01-03/, true],
    ['undone once', s(), p(), f({ move: { ...move, state: 'undone', undone: 1 } }), /was undone.*again after 2027-01-03/, false],
    ['undone twice', s(), p(), f({ move: { ...move, state: 'undone', undone: 2 } }), /was undone.*You press Move now/, true],
    ['the check a day later failed', s(), p(), f({ move: { ...move, state: 'check-failed' } }), /found a problem/, true],
    ['stopped by the owner', s({ operatorStopped: { a: '' } }), p(), f(), /You stopped the app/, false],
    ['pinned', s({ tier: 'pinned' }), p(), f(), /Updates are off/, false],
    ['no level yet', s({ tier: 'unassigned' }), p(), f(), /no update level/, true],
    ['moves off', s(), p(), f({ isMove: true, movesOff: 'x' }), /moves are off/, true],
    ['a move on another level', s({ tier: 'auto-minor' }), p(), f({ isMove: true }), /leaves that to you/, true],
    ['protected, no restored backup', s({ tags: ['protected'] }), p(), f({ isMove: true, backupNot: 'no backup' }), /protected, and no backup/, true],
    ['a move outside its window', s(), p(), f({ isMove: true, closedWindow: '02-05' }), /window \(02-05\)/, false],
    ['a manual move', s({ failedUpdates: [{ ...failed, manualMove: 'pg_dump first' }] }), p(), f(), /pg_dump first/, true],
    ['failed', s({ failedUpdates: [failed] }), p(), f(), /put back: did not start/, true],
    ['a download that is tried again', s({ failedUpdates: [{ ...failed, retryAt: '2026-12-28T14:00:00Z' }] }), p(), f(), /download failed/, false],
    ['a recipe hold', s(), p({ recipeHold: { reason: 'it is stale', wayOut: ['rehearse'], at: '' } }), f(), /it is stale.*rehearse/, true],
    ['no digest', s(), p({ heldReason: 'no digest' }), f(), /no digest/, false],
    ['protected', s({ tags: ['protected'] }), p(), f(), /only when you say so/, true],
    ['for the agent', s({ tier: 'auto-minor' }), p({ semverDiff: 'major' }), f({ decision: 'queue-agent' }), /big step/, true],
    ['for the agent, where none runs', s({ tier: 'auto-minor' }), p({ semverDiff: 'major' }), f({ decision: 'queue-agent', agents: false }), /big step.*You press Update now\. Agents do not run/, true],
    ['unclassified', s({ tier: 'auto-minor' }), p({ semverDiff: 'unknown' }), f({ decision: 'queue-agent' }), /does not say how big/, true],
    ['a new build of the same name', s({ tier: 'auto-minor' }), p({ newTag: '1.0.0', semverDiff: 'unknown' }), f({ decision: 'queue-agent' }), /A new build of 1\.0\.0 is out/, true],
    ['watch-only', s(), p(), f({ watchOnly: true }), /only watches/, false],
    ['outside its window', s(), p(), f({ closedWindow: '02-05' }), /update window \(02-05\)/, false],
  ];
  for (const [what, stack, pending, facts, says, owner] of rows) {
    it(what, () => {
      const w = waitOf(stack, pending, facts);
      assert.match(`${w?.why} ${w?.ends}`, says);
      assert.equal(w?.owner, owner);
      assert.equal(w?.since, '2026-12-20T00:00:00Z');
      assert.equal(w?.link, 'https://example.com');
      assert.ok((w?.ends ?? '').length > 5);
    });
  }
  it('nothing holds it: it runs at the next check, an update and a move', () => {
    assert.equal(waitOf(s(), p(), f()), null);
    assert.equal(waitOf(s(), p(), f({ isMove: true })), null);
    assert.equal(waitOf(s(), p(), f({ isMove: true, move: { ...move, state: 'proven' } })), null);
    assert.equal(waitOf(s({ tags: ['protected'] }), p(), f({ isMove: true })), null);
  });
});
