import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pickE2eImage } from '../scripts/e2e-image.js';

describe('live test image choice (T04)', () => {
  it('the default images are not production tags', () => {
    assert.deepEqual(pickE2eImage('server', [], {}), { ok: true, image: 'quietus:e2e' });
    assert.deepEqual(pickE2eImage('agent', [], {}), { ok: true, image: 'quietus-agent:e2e' });
  });

  const bad = ['quietus:dev', 'quietus', 'quietus:latest', 'docker.io/library/quietus:dev', 'Quietus:DEV',
    'quietus:dev@sha256:abc', 'quietus-agent:dev', 'quietus-agent', 'index.docker.io/quietus:dev',
    'index.docker.io/quietus', 'quietus:e2e@sha256:abc', 'ghcr.io/someone/quietus:e2e', 'other:e2e', ' quietus:dev'];
  for (const ref of bad) {
    it(`refuses ${ref} for the server and the agent image`, () => {
      assert.equal(pickE2eImage('server', [], { QUIETUS_E2E_IMAGE: ref }).ok, false);
      assert.equal(pickE2eImage('agent', [], { QUIETUS_E2E_AGENT_IMAGE: ref }).ok, false);
    });
  }

  it('refuses a production tag from the flag even when the env is safe', () => {
    assert.equal(pickE2eImage('server', ['--image=quietus:dev'], { QUIETUS_E2E_IMAGE: 'quietus:e2e' }).ok, false);
    assert.equal(pickE2eImage('agent', ['--agent-image=quietus-agent:latest'], {}).ok, false);
  });

  it('the flag wins over the env', () => {
    assert.deepEqual(pickE2eImage('server', ['--image=quietus:e2e-2'], { QUIETUS_E2E_IMAGE: 'quietus:dev' }), {
      ok: true,
      image: 'quietus:e2e-2',
    });
  });

  it('allows only its own e2e tags, each for its own image', () => {
    assert.equal(pickE2eImage('server', [], { QUIETUS_E2E_IMAGE: 'quietus:e2e-t04' }).ok, true);
    assert.equal(pickE2eImage('agent', [], { QUIETUS_E2E_AGENT_IMAGE: 'quietus-agent:e2e-t04' }).ok, true);
    assert.equal(pickE2eImage('server', ['--image=quietus-agent:e2e'], {}).ok, false);
    assert.equal(pickE2eImage('agent', ['--agent-image=quietus:e2e'], {}).ok, false);
  });
});
