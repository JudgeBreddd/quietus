import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { EventHub } from '../src/server/sse.js';
import type { OperatorApiScope } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R19 round 1: a YAML single-quoted value escapes a quote as '' (it does not close the value), and a link that leads
// nowhere (dangling) or around in a circle (looping) is treated as an env file: where it would lead cannot be checked.

function setup(t: TestContext, scope: OperatorApiScope, allowEnvAccess: boolean) {
  const dir = tmpDir(t, 'quietus-r19r1-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'demo', 'services:\n  app:\n    image: nginx:alpine\n', 'DOTENV_SECRET=hunter2-dotenv\n');
  const stackDir = path.dirname(composePath);
  fs.writeFileSync(path.join(stackDir, 'notes.txt'), 'plain notes\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 'demo', image: 'nginx:alpine', currentTag: 'alpine', composeFile: composePath })]);
  const app = createOperatorApiRouter({ db, docker: new FakeDocker(), events: new EventHub(), stacksDir, locks: new OperationLockManager() });
  const { rawKey } = db.createOperatorApiKey({ name: scope, scope, allowEnvAccess });
  db.updateSettings({ operatorApiEnabled: true });
  const auth = { Authorization: `Bearer ${rawKey}` };
  const read = async (file: string) => {
    const res = await app.request(`/stacks/demo/file?path=${encodeURIComponent(file)}`, { headers: auth });
    return { status: res.status, content: ((await res.json()) as { content?: string }).content ?? '' };
  };
  const write = (file: string, content: string) =>
    app.request('/stacks/demo/file', { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file, content }) });
  const list = async () => ((await (await app.request('/stacks/demo/files', { headers: auth })).json()) as { files: Array<{ relPath: string }> }).files.map((f) => f.relPath);
  return { read, write, list, stackDir };
}

describe("R19 round 1: a YAML '' inside single quotes is an escaped quote", () => {
  it("a single-quoted secret with '' left open on the key line loses its next lines", async (t) => {
    const s = setup(t, 'read', false);
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), "db:\n  password: 'hunter2-it''s\n    hunter2-second'\n  TZ: Europe/Berlin\n");
    const r = await s.read('multi.txt');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.content, /hunter2-second/);
    assert.match(r.content, /TZ: Europe\/Berlin/);
  });

  it("a single-quoted secret with '' closed on its own line does not swallow the lines after it", async (t) => {
    const s = setup(t, 'read', false);
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), "db:\n  password: 'hunter2-it''s'\n  TZ: Europe/Berlin\n");
    const r = await s.read('multi.txt');
    assert.match(r.content, /\n {2}TZ: Europe\/Berlin\n$/);
  });
});

describe('R19 round 1: a dangling or looping link is an env file', () => {
  it('a key without env access cannot write through a dangling plain-named link (nothing is created)', async (t) => {
    const s = setup(t, 'full-access', false);
    fs.symlinkSync('.env.local', path.join(s.stackDir, 'plain.txt'));
    assert.equal((await s.write('plain.txt', 'DOTENV_SECRET=planted\n')).status, 403);
    assert.equal(fs.existsSync(path.join(s.stackDir, '.env.local')), false);
  });

  it('a key without env access cannot read through a dangling link', async (t) => {
    const s = setup(t, 'read', false);
    fs.symlinkSync('missing.txt', path.join(s.stackDir, 'plain.txt'));
    assert.equal((await s.read('plain.txt')).status, 403);
  });

  it('a key without env access cannot read or write through a looping link', async (t) => {
    const s = setup(t, 'full-access', false);
    fs.symlinkSync('loop', path.join(s.stackDir, 'loop'));
    assert.equal((await s.read('loop')).status, 403);
    assert.equal((await s.write('loop/x.txt', 'x\n')).status, 403);
  });

  it('a plain file and a link to one still read for a key without env access', async (t) => {
    const s = setup(t, 'read', false);
    fs.symlinkSync('notes.txt', path.join(s.stackDir, 'also.txt'));
    assert.equal((await s.read('notes.txt')).status, 200);
    assert.equal((await s.read('also.txt')).content, 'plain notes\n');
  });
});
