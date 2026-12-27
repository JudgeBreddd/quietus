import assert from 'node:assert/strict';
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

/** The operator API over one stack `demo`, with a key of the given scope. */
function setup(t: TestContext, scope: OperatorApiScope, opts: { enabled: boolean } = { enabled: true }) {
  const dir = tmpDir(t, 'quietus-opapi-');
  const stacksDir = path.join(dir, 'stacks');
  createStackOnDisk(stacksDir, 'demo', 'services:\n  demo:\n    image: nginx:alpine\n', 'SECRET=1\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({
      id: 'c3',
      name: 'demo',
      image: 'nginx:alpine',
      currentTag: 'alpine',
      composeFile: path.join(stacksDir, 'demo', 'docker-compose.yml'),
    }),
  ]);
  const app = createOperatorApiRouter({ db, docker: new FakeDocker(), events: new EventHub(), stacksDir, locks: new OperationLockManager() });
  const { rawKey } = db.createOperatorApiKey({ name: scope, scope, allowEnvAccess: false });
  if (opts.enabled) db.updateSettings({ operatorApiEnabled: true });
  const auth = { Authorization: `Bearer ${rawKey}` };
  const patch = (body: unknown) =>
    app.request('/stacks/demo', { method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { app, auth, patch, db };
}

describe('Operator API (/api/v1/*) guardrails', () => {
  it('refuses every key while the API is disabled (the default)', async (t) => {
    const { app, auth } = setup(t, 'read', { enabled: false });
    assert.equal((await app.request('/stacks', { headers: auth })).status, 403);
  });

  it('lets a read key list stacks once enabled', async (t) => {
    const { app, auth } = setup(t, 'read');
    assert.equal((await app.request('/stacks', { headers: auth })).status, 200);
  });

  it('refuses a stack change from a read key', async (t) => {
    const { patch } = setup(t, 'read');
    assert.equal((await patch({ tier: 'auto-all' })).status, 403);
  });

  it('refuses to read .env with a key that has no env access', async (t) => {
    const { app, auth } = setup(t, 'read');
    assert.equal((await app.request('/stacks/demo/file?path=.env', { headers: auth })).status, 403);
  });

  it('lets a tags-and-tiers key change the tier', async (t) => {
    const { patch } = setup(t, 'tags-and-tiers');
    assert.equal((await patch({ tier: 'auto-minor' })).status, 200);
  });

  it('refuses customBackupCmd from a tags-and-tiers key (needs full-access): 400, a field outside its list', async (t) => {
    const { patch } = setup(t, 'tags-and-tiers');
    assert.equal((await patch({ customBackupCmd: 'id' })).status, 400);
  });

  // r02 review: failedUpdates is server-only; a string used to be stored and read back as ["x"].
  for (const body of [{ failedUpdates: 'x' }, { failedUpdates: [] }, 'x', [1]]) {
    it(`refuses ${JSON.stringify(body)} even from a full-access key, and the stack is unchanged`, async (t) => {
      const { patch, db } = setup(t, 'full-access');
      const before = JSON.stringify(db.getStack('demo'));
      assert.equal((await patch(body)).status, 400);
      assert.equal(JSON.stringify(db.getStack('demo')), before);
    });
  }
});
