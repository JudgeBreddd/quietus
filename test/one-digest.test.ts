import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/**
 * 0.2.2, seen on obsidian: WUD named the image by its platform digest, the registry check by the tag's index digest. The
 * registry and WUD are faked at fetch; everything else is the real app.
 */
const sha = (c: string) => `sha256:${c.repeat(64)}`;
const [OLD, INDEX, PLATFORM, NEXT] = [sha('1'), sha('2'), sha('3'), sha('4')];

async function rig(t: TestContext) {
  const ctn = makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: 'ghcr.io/x/app:latest', currentTag: 'latest' });
  let running = OLD;
  let tagDigest = INDEX;
  let registryDown = false;
  const r = await protectedRig(t, { listContainers: async () => [ctn], imageRepoDigests: async () => [`ghcr.io/x/app@${running}`] });
  r.db.upsertDiscoveredContainers([ctn]);
  const row = { name: 'plain-app', image: { name: 'x/app', tag: { value: 'latest' } }, result: { tag: 'latest', digest: PLATFORM }, updateAvailable: true };
  const rows = [row];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('/manifests/')) return new Response(JSON.stringify(rows));
    if (registryDown) return new Response('gone', { status: 404 });
    if (url.endsWith('/latest')) return new Response(null, { headers: { 'Docker-Content-Digest': tagDigest } });
    return new Response(JSON.stringify({ manifests: [{ digest: PLATFORM }] }));
  });
  return {
    ...r,
    row,
    rows,
    sync: () => r.built.syncWudFromApi('http://wud.test'),
    check: () => r.built.checkFloatingTags(),
    waiting: () => (r.db.getStack('plain')?.pendingUpdates ?? []).map((p) => p.digest),
    run: (d: string) => (running = d),
    publish: (d: string) => (tagDigest = d),
    down: (on: boolean) => (registryDown = on),
  };
}

describe('0.2.2: one digest per image', () => {
  it('WUD and the registry check hold the same update, whichever looks first', async (t) => {
    const r = await rig(t);
    assert.equal((await r.sync()).newlyDetected, 1);
    assert.deepEqual(r.waiting(), [INDEX]);
    await r.check();
    assert.deepEqual(r.waiting(), [INDEX]);
    r.db.updateStack('plain', { pendingUpdates: [] });
    await r.check();
    assert.equal((await r.sync()).newlyDetected, 0, 'the same image counted as a new update');
    assert.deepEqual(r.waiting(), [INDEX]);
    r.publish(NEXT);
    assert.equal((await r.sync()).newlyDetected, 1, 'a really new image is new');
    assert.deepEqual(r.waiting(), [NEXT]);
  });

  it('an installed image is not offered again while WUD has not looked yet, by either digest', async (t) => {
    const r = await rig(t);
    for (const d of [INDEX, PLATFORM]) {
      r.run(d);
      assert.equal((await r.sync()).newlyDetected, 0);
      assert.deepEqual(r.waiting(), [], d);
    }
  });

  it('a row stored with the platform digest before 0.2.2 is rewritten, not counted as new', async (t) => {
    const r = await rig(t);
    r.down(true);
    assert.equal((await r.sync()).newlyDetected, 1);
    assert.deepEqual(r.waiting(), [PLATFORM], 'a silent registry leaves the digest WUD sent');
    r.down(false);
    assert.equal((await r.sync()).newlyDetected, 0);
    assert.deepEqual(r.waiting(), [INDEX]);
  });

  it('a WUD webhook stores the registry digest; a custom one keeps the digest its sender chose', async (t) => {
    const r = await rig(t);
    r.db.updateSettings({ watcherWebhookSecret: 'hook-secret' });
    const post = (kind: string, body: unknown) =>
      r.built.app.request(`/api/webhooks/watcher/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': 'hook-secret' }, body: JSON.stringify(body) });
    assert.equal((await post('wud', r.row)).status, 200);
    assert.deepEqual(r.waiting(), [INDEX]);
    assert.equal((await post('custom', { container: 'plain-app', image: 'x/app', currentTag: 'latest', newTag: 'latest', digest: NEXT })).status, 200);
    assert.deepEqual(r.waiting(), [NEXT]);
  });

  it('a failed rebuild is not tried again when the registry stops or starts answering', async (t) => {
    const r = await rig(t);
    const tries: string[] = [];
    Object.assign(r.updater, { applyUpdate: async () => (tries.push('try'), { ok: false, rolledBack: true, backupId: null, message: 'unhealthy' }) });
    r.db.updateStack('plain', { tier: 'auto-all' });
    const settle = async () => {
      await r.sync();
      await new Promise((done) => setTimeout(done, 20));
      await r.updater.runDueWindowedUpdates();
    };
    for (const down of [false, true, false, true]) {
      r.down(down);
      await settle();
    }
    assert.equal(tries.length, 1);
    // One recorded by WUD's digest, before 0.2.2 or while the registry was silent.
    r.db.updateStack('plain', { pendingUpdates: [], failedUpdates: [{ serviceName: 'app', tag: 'latest', digest: PLATFORM, failedAt: new Date().toISOString(), message: 'unhealthy' }] });
    r.down(false);
    await settle();
    assert.equal(tries.length, 1);
    assert.equal(r.db.getStack('plain')?.failedUpdates?.[0]?.digest, INDEX);
    r.publish(NEXT);
    await settle();
    assert.equal(tries.length, 2, 'a really new image is tried');
  });

  it('two services on one image: a sync starts their update once', async (t) => {
    const r = await rig(t);
    const both = ['app', 'worker'].map((serviceName) => makeContainer({ name: `plain-${serviceName}`, stackName: 'plain', serviceName, image: 'ghcr.io/x/app:latest', currentTag: 'latest' }));
    r.db.upsertDiscoveredContainers(both);
    r.db.updateStack('plain', { tier: 'auto-all' });
    r.rows.push({ ...r.row, name: 'plain-worker' });
    const ran: string[] = [];
    Object.assign(r.updater, {
      executeUpdate: async (_s: unknown, serviceName: string) => {
        ran.push(serviceName);
        r.db.updateStack('plain', { failedUpdates: both.map((c) => ({ serviceName: c.serviceName, tag: 'latest', digest: INDEX, failedAt: new Date().toISOString(), message: 'unhealthy' })) });
        return { ok: false, rolledBack: true, backupId: null, message: 'unhealthy' };
      },
    });
    await r.sync();
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(ran, ['app']);
  });
});
