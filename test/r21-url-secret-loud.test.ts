import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// R21 round 1: a watcher sending the RIGHT secret in the URL while the URL secret is off is a setup that silently broke
// (an upgrade turned it off). It is still refused, but loudly: one work-log row and one console warning an hour, and a
// Settings notice. A wrong secret stays silent. Any presented candidate that matches is accepted.

const SECRET = 'hook-secret-0123456789';
const BODY = { name: 'vault-web', image: { tag: { value: '1.25.0' } }, result: { tag: '1.25.1' } };
const REFUSED = /secret came in the URL/;

async function rig(t: TestContext) {
  const r = await protectedRig(t);
  r.db.updateSettings({ watcherWebhookSecret: SECRET });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') });
  const warn = t.mock.method(console, 'warn', () => undefined);
  const hook = (query = '', headers: Record<string, string> = {}) =>
    r.built.app.request(`/api/webhooks/watcher/wud${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(BODY),
    });
  const rows = () => r.db.listWorkLogs(100).filter((w) => REFUSED.test(w.summary));
  const refusedAt = async () => ((await (await r.ui('GET', '/api/watchers/url-secret-refused')).json()) as { at: string | null }).at;
  return { ...r, hook, warn, rows, refusedAt };
}

describe('R21: a refused right URL secret is loud, a wrong one silent', () => {
  it('the right secret in the URL with the setting off: still 401, one work-log row, a console warning saying how to fix it', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook(`?secret=${SECRET}`)).status, 401);
    assert.equal(r.rows().length, 1);
    assert.equal(r.warn.mock.callCount(), 1);
    const said = String(r.warn.mock.calls[0]?.arguments[0]);
    assert.match(said, /X-Quietus-Secret/);
    assert.match(said, /Accept the secret in the URL/);
    assert.doesNotMatch(said, new RegExp(SECRET));
  });

  it('the Settings notice gets the time of the last refusal', async (t) => {
    const r = await rig(t);
    assert.equal(await r.refusedAt(), null);
    await r.hook(`?secret=${SECRET}`);
    assert.equal(await r.refusedAt(), '2026-12-01T10:00:00.000Z');
  });

  it('repeats within an hour add no row and no warning; after an hour one more', async (t) => {
    const r = await rig(t);
    for (let i = 0; i < 5; i++) await r.hook(`?secret=${SECRET}`);
    assert.equal(r.rows().length, 1);
    assert.equal(r.warn.mock.callCount(), 1);
    t.mock.timers.tick(60 * 60_000);
    await r.hook(`?secret=${SECRET}`);
    assert.equal(r.rows().length, 2);
    assert.equal(r.warn.mock.callCount(), 2);
  });

  it('a wrong secret in the URL stays silent: no row, no warning, no notice', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook('?secret=wrong-secret-0123456789')).status, 401);
    assert.equal(r.rows().length, 0);
    assert.equal(r.warn.mock.callCount(), 0);
    assert.equal(await r.refusedAt(), null);
  });

  it('a Bearer header that is not the secret plus the right ?secret= with the setting on: accepted', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ webhookSecretInQuery: true });
    assert.equal((await r.hook(`?secret=${SECRET}`, { Authorization: 'Bearer proxy-token' })).status, 200);
  });

  it('a wrong X-Quietus-Secret plus the right Bearer: accepted', async (t) => {
    const r = await rig(t);
    assert.equal((await r.hook('', { 'X-Quietus-Secret': 'nope', Authorization: `Bearer ${SECRET}` })).status, 200);
  });

  it('Settings shows the notice while the URL secret is off', () => {
    const view = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'client', 'views', 'SettingsView.tsx'), 'utf8');
    assert.match(view, /data-testid="url-secret-refused"/);
    assert.match(view, /api\.urlSecretRefused\(\)/);
  });
});
