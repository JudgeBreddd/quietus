import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { putBackIfUnchanged } from '../src/client/lib/utils.js';
import { createStackOnDisk, writeJailedStackFile } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { EventHub } from '../src/server/sse.js';
import type { OperatorApiScope } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// The four leftovers of the R19/R23 review: env check through a linked folder, two quote cases of the continuation
// blanker, the stack field put-back, and a failed .bak copy.

const COMPOSE = 'services:\n  app:\n    image: nginx:alpine\n';

function setup(t: TestContext, scope: OperatorApiScope, allowEnvAccess: boolean) {
  const dir = tmpDir(t, 'quietus-p16-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'demo', COMPOSE);
  const stackDir = path.dirname(composePath);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  t.after(() => db.sqlite.close());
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
  return { stackDir, read, write };
}

describe('leftover 1: a new file in a missing subfolder through a linked folder is still an env file', () => {
  it('full-access key without env access: conf/sub/new.txt (conf links to secrets) is refused', async (t) => {
    const s = setup(t, 'full-access', false);
    fs.mkdirSync(path.join(s.stackDir, 'secrets'));
    fs.symlinkSync('secrets', path.join(s.stackDir, 'conf'));
    assert.equal((await s.write('conf/sub/new.txt', 'x\n')).status, 403);
    assert.deepEqual(fs.readdirSync(path.join(s.stackDir, 'secrets')), []);
  });

  it('a new file in a missing plain subfolder is still allowed', async (t) => {
    const s = setup(t, 'full-access', false);
    assert.equal((await s.write('conf/sub/new.txt', 'x\n')).status, 200);
  });
});

describe('leftover 2: the continuation blanker reads quotes right', () => {
  it('an escaped \\" on a continuation line does not close the quote', async (t) => {
    const s = setup(t, 'read', false);
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), 'API_TOKEN="hunter2-first\nsays \\"hunter2-mid\nhunter2-last"\nTZ=Europe/Berlin\n');
    const r = await s.read('multi.txt');
    assert.doesNotMatch(r.content, /hunter2/);
    assert.match(r.content, /TZ=Europe\/Berlin/);
  });

  it('a quoted key ("API_KEY"=value) does not open a quote the value does not have', async (t) => {
    const s = setup(t, 'read', false);
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), '"API_KEY"=hunter2\nTZ=Europe/Berlin\n');
    const r = await s.read('multi.txt');
    assert.match(r.content, /\nTZ=Europe\/Berlin\n$/);
  });
});

describe('leftover 3: a refused field save puts the stored value back only over the refused text', () => {
  it('the input still holds the refused value: the stored value comes back', () => {
    assert.equal(putBackIfUnchanged('http://bad', 'http://bad', 'http://stored'), 'http://stored');
  });

  it('the user typed on meanwhile: the newer text stays', () => {
    assert.equal(putBackIfUnchanged('http://newer', 'http://bad', 'http://stored'), 'http://newer');
  });
});

describe('leftover 4: a .bak copy that fails partway is cleaned up', () => {
  it('no .bak is left and the file is unchanged', (t) => {
    const dir = tmpDir(t, 'quietus-p16-bak-');
    const stackDir = path.dirname(createStackOnDisk(dir, 'demo', COMPOSE));
    t.mock.method(fs, 'copyFileSync', (_src: fs.PathLike, dest: fs.PathLike) => {
      fs.writeFileSync(dest, 'half a cop');
      throw new Error('ENOSPC: no space left on device');
    });
    assert.throws(() => writeJailedStackFile(stackDir, 'docker-compose.yml', 'services:\n  app:\n    image: nginx:1.27\n'), /ENOSPC/);
    assert.deepEqual(fs.readdirSync(stackDir).filter((f) => f.endsWith('.bak')), []);
    assert.equal(fs.readFileSync(path.join(stackDir, 'docker-compose.yml'), 'utf8'), COMPOSE);
  });
});
