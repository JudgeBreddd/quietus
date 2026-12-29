import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { moveMessages } from '../src/server/moves/messages.js';
import type { MoveRow } from '../src/server/moves/store.js';
import { makeStack } from './helpers/make-stack.js';

function setup() {
  const sent: string[] = [];
  const m = moveMessages({
    updater: { escalate: async (p, word) => void sent.push(`${word}: ${p.reason}`), push: { raise: async (word, stack) => void sent.push(`${word}: ${stack}`) } },
    getStack: (n) => (n === 'shop' ? makeStack({ name: 'shop' }) : undefined), uiUrl: 'http://q',
  });
  const row = (o: Partial<MoveRow>): MoveRow => ({ id: 'abcdef012345', stack: 'shop', service: 'db', toImage: 'postgres:18@sha256:x', by: 'quietus', state: 'undone', move: { v: 1, stack: 'shop', service: 'db', steps: [], losses: [] }, report: { result: 'passed', reason: null, same: [], lost: [], refuse: [], folders: [], seconds: 1, sources: [], oldFiles: [], output: [] }, proof: '', made: [], undoDirs: [], retired: [], filled: [], note: 'it did not start', createdAt: '', reopenedAt: null, checkedAt: null, ...o });
  return { m, sent, row };
}

describe('messages about moves: one each', () => {
  it('done, undone, not back, cut off, a failed check, a long wait', () => {
    const cases: [(t: ReturnType<typeof setup>) => void, RegExp][] = [
      [(t) => t.m.moved(t.row({ state: 'reopened' })), /^moved: shop$/],
      [(t) => t.m.undone(t.row({ back: true })), /^move-undone: The move of db to postgres:18 was undone and the old version runs again: it did not start$/],
      [(t) => t.m.undone(t.row({ back: false })), /^rollback-failed: .*did not come back/],
      [(t) => t.m.recovered(t.row({ back: true })), /^move-undone: /],
      [(t) => t.m.checkFailed(t.row({ state: 'check-failed' })), /^update-failed: .*a day later.*Nothing was undone/],
      [(t) => t.m.longWait(makeStack({ name: 'shop' }), { serviceName: 'db', containerName: 'd', currentTag: '15', newTag: '18', semverDiff: 'major', watcher: 'wud', detectedAt: '' }, { why: 'nag.py reads it.', ends: 'You press Move now.', owner: true, since: '2026-12-10T00:00:00Z', link: null }), /^long-wait: db 15 -> 18 has waited since 2026-12-10\. nag\.py reads it\. You press Move now\.$/],
    ];
    for (const [act, says] of cases) {
      const t = setup();
      act(t);
      assert.equal(t.sent.length, 1);
      assert.match(t.sent[0] ?? '', says);
    }
  });
  it('a stack that is gone sends nothing', () => {
    const t = setup();
    t.m.undone(t.row({ stack: 'gone', back: true }));
    assert.deepEqual(t.sent, []);
  });
});
