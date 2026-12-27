import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// X02: `protected` turns the blue-green shortcut off, so asking for both is a 400 (the change that adds the conflict).
describe('X02: conflicting tags are refused', () => {
  it('PATCH adding protected and blue-green together is 400 and stores nothing', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('PATCH', '/api/stacks/plain', { tags: ['protected', 'blue-green'] });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /blue-green/);
    assert.deepEqual(r.db.getStack('plain')?.tags, []);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/plain', { tags: ['protected', 'blue-green'] })).status, 400);
  });

  it('either tag alone is fine, and adding protected to a blue-green stack is 400', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tags: ['blue-green'] })).status, 200);
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tags: ['blue-green', 'protected'] })).status, 400);
    assert.deepEqual(r.db.getStack('plain')?.tags, ['blue-green']);
  });

  it('bulk policy skips the stack with a reason instead of storing the conflict', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['plain'], addTags: ['protected', 'blue-green'] });
    const body = (await res.json()) as { skipped?: Array<{ name: string; reason: string }> };
    assert.deepEqual(r.db.getStack('plain')?.tags, []);
    assert.equal(body.skipped?.[0]?.name, 'plain');
    assert.match(body.skipped?.[0]?.reason ?? '', /blue-green/);
  });

  it('adding blue-green to a stack that is already protected is 400 from the UI, the operator API and Bulk Policy', async (t) => {
    const r = await protectedRig(t);
    const both = ['protected', 'blue-green'];
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { tags: both }, { 'X-Confirm-Name': 'vault' })).status, 400);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/vault', { tags: both })).status, 400);
    const res = await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['vault'], addTags: ['blue-green'] });
    const body = (await res.json()) as { skipped?: Array<{ name: string; reason: string }> };
    assert.equal(body.skipped?.[0]?.name, 'vault');
    assert.match(body.skipped?.[0]?.reason ?? '', /blue-green/);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
  });
});
