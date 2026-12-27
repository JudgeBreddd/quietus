import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ProviderEntry } from '../src/shared/types.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * 2026-12-21 live: the oauth-mount login folders were not mounted into Quietus, so every agent job failed
 * "credential folder ... is not mounted into Quietus" and alerted one by one. Turning such a provider on is refused.
 */
const login = (authPathOrEnv: string, enabled = true): ProviderEntry => ({
  id: 'primary-claude', provider: 'claude', model: 'opus', effort: 'medium', enabled,
  authMode: 'oauth-mount', authPathOrEnv, sandboxImage: 'quietus-agent:test',
});

describe('oauth-mount login folder must be visible to Quietus', () => {
  it('enabling a provider whose login folder Quietus cannot see is 400 with the mount line, and nothing changes', async (t) => {
    const r = await protectedRig(t);
    const gone = path.join(tmpDir(t, 'quietus-login-'), 'not-mounted', '.claude');
    const before = JSON.stringify(r.db.getSettings());
    const res = await r.ui('PATCH', '/api/settings', { providerChain: [login(gone)] });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; field: string };
    assert.equal(body.field, 'providerChain');
    assert.match(body.error, new RegExp(`- ${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(JSON.stringify(r.db.getSettings()), before);
  });

  it('the same provider switched off still saves (so a broken one can be turned off)', async (t) => {
    const r = await protectedRig(t);
    const gone = path.join(tmpDir(t, 'quietus-login-'), 'not-mounted', '.claude');
    const res = await r.ui('PATCH', '/api/settings', { providerChain: [login(gone, false)] });
    assert.equal(res.status, 200, await res.clone().text());
  });

  it('a login folder Quietus can see saves enabled', async (t) => {
    const r = await protectedRig(t);
    const dir = path.join(tmpDir(t, 'quietus-login-'), '.claude');
    fs.mkdirSync(dir);
    const res = await r.ui('PATCH', '/api/settings', { providerChain: [login(dir)] });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.db.getSettings().providerChain[0]?.enabled, true);
  });
});
