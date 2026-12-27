import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// Pins behaviour main already had (queue.ts validateAgentToken was constant-time before R20): a regression guard, never
// a red for R20, so it is not part of the R20 claim.

describe('agent token compare (regression guard)', () => {
  it('a short or empty token is refused without throwing', async (t) => {
    const r = await protectedRig(t);
    assert.equal(r.worker.validateAgentToken('a'), null);
    assert.equal(r.worker.validateAgentToken(''), null);
    assert.equal(r.worker.validateAgentToken('agent-tok-and-more'), null);
  });

  it('the right token is accepted', async (t) => {
    const r = await protectedRig(t);
    assert.equal(r.worker.validateAgentToken('agent-tok')?.stackName, 'vault');
  });
});
