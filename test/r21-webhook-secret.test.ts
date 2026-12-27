import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { defaultSettings } from '../src/server/db.js';
import { protectedRig } from './helpers/protected-rig.js';

// R21: the watcher webhook secret goes in a header. The ?secret= form works only while the webhookSecretInQuery
// setting is on, and that setting is off by default.

const SECRET = 'hook-secret-0123456789';
const BODY = { name: 'vault-web', image: { tag: { value: '1.25.0' } }, result: { tag: '1.25.1' } };

async function rig(t: TestContext) {
  const r = await protectedRig(t);
  r.db.updateSettings({ watcherWebhookSecret: SECRET });
  const hook = (query = '', headers: Record<string, string> = {}) =>
    r.built.app.request(`/api/webhooks/watcher/wud${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(BODY),
    });
  return { ...r, hook };
}

describe('R21: webhook secret in a header, not the URL', () => {
  it('the setting is off by default', () => {
    assert.equal(defaultSettings().webhookSecretInQuery, false);
  });

  it('X-Quietus-Secret header: 200', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook('', { 'X-Quietus-Secret': SECRET })).status, 200);
  });

  it('Authorization: Bearer header: 200', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook('', { Authorization: `Bearer ${SECRET}` })).status, 200);
  });

  it('a wrong or short header secret: 401, no throw', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook('', { 'X-Quietus-Secret': 'nope' })).status, 401);
    assert.equal((await r.hook('', { Authorization: 'Bearer x' })).status, 401);
    assert.equal((await r.hook()).status, 401);
  });

  it('query secret with the setting off: 401 naming the setting', async (t) => {
    const r = await rig(t);
    const res = await r.hook(`?secret=${SECRET}`);
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: string; message?: string };
    assert.equal(body.error, 'webhook-secret-in-url-off');
    assert.match(String(body.message), /header/);
  });

  it('query secret with the setting on: 200', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ webhookSecretInQuery: true });
    assert.equal((await r.hook(`?secret=${SECRET}`)).status, 200);
  });

  it('query secret wrong with the setting on: 401', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ webhookSecretInQuery: true });
    assert.equal((await r.hook('?secret=wrong')).status, 401);
  });

  it('the setting can be turned on through a settings save', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('PATCH', '/api/settings', { webhookSecretInQuery: true })).status, 200);
    assert.equal(r.db.getSettings().webhookSecretInQuery, true);
  });
});
