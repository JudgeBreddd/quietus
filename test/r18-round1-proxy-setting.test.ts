import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

// R18 round 1: the proxy header comes from QUIETUS_TRUST_PROXY_HEADER only. A value an older version stored is ignored
// out loud at boot; a settings PATCH that tries to set it is refused with a 400 that names the variable; a config import
// drops it and lists it as dropped.

/** A database whose settings row an older version wrote with the proxy header in it, opened with `env` as the variable. */
function oldRowBoot(t: TestContext, stored: string, env: string) {
  const dbPath = path.join(tmpDir(t, 'quietus-r18r1-'), 'quietus.db');
  const old = new DatabaseSync(dbPath);
  old.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
  old.prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)').run('main', JSON.stringify({ trustProxyHeader: stored }));
  old.close();
  const lines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  const db = new QuietusDB(dbPath, env);
  t.after(() => db.sqlite.close());
  return { db, lines };
}

describe('R18 round 1: a stored proxy header is ignored out loud', () => {
  it('a stored header the environment does not set: one boot line naming it and the variable', (t) => {
    const { lines } = oldRowBoot(t, 'Remote-User', '');
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /Remote-User/);
    assert.match(lines[0] ?? '', /QUIETUS_TRUST_PROXY_HEADER/);
  });

  it('a stored header the environment sets to the same name: no boot line', (t) => {
    const { lines } = oldRowBoot(t, 'Remote-User', 'Remote-User');
    assert.deepEqual(lines, []);
  });
});

describe('R18 round 1: settings writes cannot carry the proxy header', () => {
  it('PATCH /settings with a new header: 400 field-not-allowed naming QUIETUS_TRUST_PROXY_HEADER, nothing saved', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ maxBatchSize: 3 });
    const res = await r.ui('PATCH', '/api/settings', { trustProxyHeader: 'Remote-User', maxBatchSize: 9 });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code?: string; field?: string; error?: string };
    assert.equal(body.code, 'field-not-allowed');
    assert.equal(body.field, 'trustProxyHeader');
    assert.match(String(body.error), /QUIETUS_TRUST_PROXY_HEADER/);
    assert.equal(r.db.getSettings().maxBatchSize, 3);
  });

  it('PATCH /settings sending back the value it was given (a full settings save): accepted', async (t) => {
    const r = await protectedRig(t);
    const current = r.db.getSettings().trustProxyHeader;
    const res = await r.ui('PATCH', '/api/settings', { trustProxyHeader: current, maxBatchSize: 9 });
    assert.equal(res.status, 200);
    assert.equal(r.db.getSettings().maxBatchSize, 9);
  });

  it('a config import carrying a header: imported without it, listed in droppedSettings', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { settings: { trustProxyHeader: 'Remote-User', maxBatchSize: 6 } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { droppedSettings?: string[] };
    assert.deepEqual(body.droppedSettings, ['trustProxyHeader']);
    assert.equal(r.db.getSettings().maxBatchSize, 6);
    assert.notEqual(r.db.getSettings().trustProxyHeader, 'Remote-User');
  });
});
