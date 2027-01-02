import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { listStackFiles, readJailedStackFile, writeJailedStackFile } from '../src/server/compose.js';
import { markFromLink } from '../src/server/levels.js';
import { wholeApp } from './helpers/whole-app.js';

const SECRETS = ['link/identity/key.pem', 'link/helper.json', 'instance-id'];

/** The README's layout: Quietus's data folder in its own stack folder. Quietus knows it by another path, as /data is. */
function ownStack(t: TestContext) {
  const q = wholeApp(t, {}, '', 'quietus');
  const stackDir = path.join(q.dir, 'stacks', 'quietus');
  const data = path.join(stackDir, 'data');
  for (const f of SECRETS) {
    fs.mkdirSync(path.dirname(path.join(data, f)), { recursive: true });
    fs.writeFileSync(path.join(data, f), 'MARKER');
  }
  fs.writeFileSync(path.join(stackDir, 'plain.json'), 'plain');
  fs.symlinkSync('data/link', path.join(stackDir, 'short'));
  fs.symlinkSync('data/link/helper.json', path.join(stackDir, 'one.json'));
  const mounted = path.join(q.dir, 'mounted');
  fs.symlinkSync(data, mounted);
  const before = process.env.QUIETUS_DATA_DIR;
  process.env.QUIETUS_DATA_DIR = mounted;
  t.after(() => {
    if (before === undefined) delete process.env.QUIETUS_DATA_DIR;
    else process.env.QUIETUS_DATA_DIR = before;
  });
  return { ...q, stackDir, data };
}
const PATHS = [...SECRETS.map((f) => `data/${f}`), 'short/identity/key.pem', 'short/helper.json', 'one.json', './data/../data/link/helper.json', 'data/new.json', 'data/link/new/er.json', 'short/new.json'];

describe("Quietus's own data folder inside a stack folder", () => {
  it('no file function reads, writes or lists it, by its path, another path or a link', (t) => {
    const { stackDir, data } = ownStack(t);
    for (const p of PATHS) {
      assert.throws(() => readJailedStackFile(stackDir, p), /own data folder/, p);
      assert.throws(() => writeJailedStackFile(stackDir, p, 'x'), /own data folder/, p);
    }
    for (const f of SECRETS) assert.equal(fs.readFileSync(path.join(data, f), 'utf8'), 'MARKER');
    assert.ok(!fs.existsSync(path.join(data, 'new.json')));
    assert.deepEqual(listStackFiles(stackDir).map((f) => f.relPath), ['docker-compose.yml', 'plain.json']);
    assert.equal(readJailedStackFile(stackDir, 'plain.json'), 'plain');
    writeJailedStackFile(stackDir, 'new/plain.json', 'x');
  });

  it('the screen, an operator key of any scope and the link at any level are refused', async (t) => {
    const q = ownStack(t);
    q.db.createAdminUserIfEmpty('owner', 'x');
    const owner = { Cookie: `quietus_session=${q.db.createSession('owner')}` };
    const keys = (['read', 'full-access'] as const).flatMap((scope) => [true, false].map((allowEnvAccess) => ({ Authorization: `Bearer ${q.db.createOperatorApiKey({ name: `${scope} ${allowEnvAccess}`, scope, allowEnvAccess }).rawKey}` })));
    const ask = async (who: Record<string, string> | 'link', method: string, url: string, body?: unknown) => {
      const req = new Request(`http://q${url}`, { method, headers: { 'Content-Type': 'application/json', ...(who === 'link' ? {} : who) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const res = await q.built.app.fetch(who === 'link' ? markFromLink(req, 'everything') : req);
      return { status: res.status, text: await res.text() };
    };
    for (const [who, api] of [[owner, '/api'], ['link', '/api'], ...keys.map((k) => [k, '/api/v1'] as const)] as const) {
      const at = `${api}/stacks/quietus`;
      for (const p of PATHS) {
        const q1 = `path=${encodeURIComponent(p)}`;
        for (const r of [await ask(who, 'GET', `${at}/file?${q1}`), await ask(who, 'PUT', `${at}/file`, { path: p, content: 'x', confirmName: 'quietus' }), ...(api === '/api' ? [await ask(who, 'POST', `${at}/file/restore`, { path: 'plain.json', backupRelPath: p, confirmName: 'quietus' })] : [])]) {
          assert.ok(r.status >= 400 && r.status < 500, `${p} ${r.status}`);
          assert.ok(!r.text.includes('MARKER'));
        }
      }
      const list = await ask(who, 'GET', `${at}/files`);
      assert.equal(list.status, 200);
      assert.match(list.text, /plain\.json/);
      assert.doesNotMatch(list.text, /helper\.json|key\.pem/);
    }
    assert.equal((await ask(owner, 'GET', '/api/stacks/quietus/file?path=plain.json')).status, 200);
    for (const f of SECRETS) assert.equal(fs.readFileSync(path.join(q.data, f), 'utf8'), 'MARKER');
  });
});
