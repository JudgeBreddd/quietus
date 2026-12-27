import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// p17 carried (X05 r3 P3 a): the failure-log middleware asks "did THIS request write a row", not "did any row appear".

describe('p17: the failure log is per request', () => {
  it('a concurrent row on the same stack does not hide this request\'s failure', async (t) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const r = await protectedRig(t, {
      composeConfigValidate: async () => ({ ok: true }),
      composeUp: async () => {
        entered();
        await gate;
        throw new Error('compose up exploded');
      },
    });
    const pending = r.ui('PUT', '/api/stacks/plain/file', { path: 'docker-compose.yml', content: 'services:\n  app:\n    image: busybox:1.37\n', recreate: true });
    await inside;
    // another request's (or the monitor's) error row on the same stack, written while this one is in flight
    r.db.addWorkLog({ queueId: null, stackName: 'plain', actor: 'user', provider: null, outcome: 'error', summary: 'somebody else failed', details: null });
    release();
    const res = await pending;
    assert.ok(res.status === 400 || res.status >= 500, `status ${res.status}`);
    const rows = r.db.listWorkLogs(200).filter((l) => l.outcome === 'error' && l.stackName === 'plain');
    assert.equal(rows.length, 2, 'the other row and this request\'s own row');
    assert.ok(rows.some((l) => /compose up exploded/.test(l.details ?? '')));
  });
});
