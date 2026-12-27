import assert from 'node:assert/strict';
import { it } from 'node:test';
import { containerShape, diffContainerConfig } from '../src/server/redeploy-guard.js';

// 2026-12-13 pihole: a recreate that wrote CAP_NET_ADMIN where the old container had NET_ADMIN was called drift,
// the update was rolled back, the rollback failed, and the host lost DNS.
it('CAP_NET_ADMIN and NET_ADMIN are the same capability, not drift', () => {
  const before = containerShape({ Config: { Image: 'pihole:1' }, HostConfig: { CapAdd: ['CAP_NET_ADMIN'] } });
  const after = containerShape({ Config: { Image: 'pihole:2' }, HostConfig: { CapAdd: ['NET_ADMIN'] } });
  assert.deepEqual(diffContainerConfig(before, after, { ignoreImage: true }), []);
});

it('a capability really added is still drift', () => {
  const before = containerShape({ HostConfig: { CapAdd: ['NET_ADMIN'] } });
  const after = containerShape({ HostConfig: { CapAdd: ['NET_ADMIN', 'SYS_ADMIN'] } });
  assert.equal(diffContainerConfig(before, after, { ignoreImage: true }).length, 1);
});
