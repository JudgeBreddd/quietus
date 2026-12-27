import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, type TestContext } from 'node:test';
import { DockerClient, type DockerApi } from '../src/server/docker.js';
import { protectedRig } from './helpers/protected-rig.js';

const hex = (c: string) => c.repeat(64);
const vol = (c: string, sizeBytes = 5) => ({ name: hex(c), sizeBytes, createdAt: '2026-01-06T17:36:17-06:00' });

describe('orphan volumes: the Docker client', () => {
  it('lists only anonymous volumes no container uses, largest first, and removes without force', async (t) => {
    const anonymous = { 'com.docker.volume.anonymous': '' };
    const asked: string[] = [];
    const server = http.createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      if (req.method === 'DELETE') return void res.writeHead(204).end();
      res.end(JSON.stringify({ Volumes: [
        { Name: hex('a'), CreatedAt: 'x', Labels: anonymous, UsageData: { RefCount: 0, Size: 1 } },
        { Name: hex('b'), CreatedAt: 'x', Labels: anonymous, UsageData: { RefCount: 0, Size: 9 } },
        { Name: hex('c'), Labels: anonymous, UsageData: { RefCount: 1, Size: 9 } }, // a container, perhaps stopped, uses it
        { Name: hex('d'), Labels: anonymous, UsageData: null }, // Docker did not say: never offered
        { Name: hex('e'), Labels: null, UsageData: { RefCount: 0, Size: 9 } }, // hash-like, but someone named it
        { Name: 'app_db', Labels: { 'com.docker.compose.project': 'app' }, UsageData: { RefCount: 0, Size: 9 } }, // a downed stack's
      ] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const docker = new DockerClient(`tcp://127.0.0.1:${(server.address() as AddressInfo).port}`, () => []);
    assert.deepEqual((await docker.listOrphanVolumes()).map((v) => [v.name, v.sizeBytes]), [[hex('b'), 9], [hex('a'), 1]]);
    await docker.removeVolume(hex('a'));
    assert.deepEqual(asked, ['GET /system/df?type=volume', `DELETE /volumes/${hex('a')}`]);
  });
});

describe('orphan volumes: the routes', () => {
  async function rig(t: TestContext, overrides: Partial<DockerApi> = {}) {
    const removed: string[] = [];
    const r = await protectedRig(t, {
      listOrphanVolumes: async () => [vol('a'), vol('b')],
      removeVolume: async (name: string) => void removed.push(name),
      ...overrides,
    });
    r.resetCalls();
    return { ...r, removed };
  }
  const body = async (res: Response) => (await res.json()) as { ok?: boolean; removed?: string[]; failed?: Array<{ name: string; error: string }>; error?: string };

  it('lists them', async (t) => {
    const r = await rig(t);
    const res = await r.ui('GET', '/api/volumes/orphans');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { volumes: [vol('a'), vol('b')] });
  });

  it('a Docker failure is an error, not an empty list', async (t) => {
    const r = await rig(t, { listOrphanVolumes: async () => { throw new Error('no daemon'); } });
    assert.equal((await r.ui('GET', '/api/volumes/orphans')).status, 502);
    assert.equal((await r.ui('POST', '/api/volumes/orphans/remove', { names: [hex('a')] })).status, 502);
    assert.deepEqual(r.removed, []);
  });

  it('removes only the ones asked for, and logs them', async (t) => {
    const r = await rig(t);
    const res = await body(await r.ui('POST', '/api/volumes/orphans/remove', { names: [hex('a'), hex('a')] }));
    assert.deepEqual(res, { ok: true, removed: [hex('a')], failed: [] });
    assert.deepEqual(r.removed, [hex('a')]);
    assert.ok(r.db.listWorkLogs(10).some((l) => l.summary === 'Removed 1 unused anonymous volume(s)' && l.details?.includes(hex('a'))));
  });

  it('a named or in-use volume is refused while the others go', async (t) => {
    const r = await rig(t);
    const res = await body(await r.ui('POST', '/api/volumes/orphans/remove', { names: ['app_db', hex('b')] }));
    assert.deepEqual(res.removed, [hex('b')]);
    assert.deepEqual(res.failed?.map((f) => f.name), ['app_db']);
    assert.deepEqual(r.removed, [hex('b')]);
  });

  it("Docker's own refusal is reported and the rest still go", async (t) => {
    const gone: string[] = [];
    const r = await rig(t, { removeVolume: async (name: string) => { if (name === hex('a')) throw new Error('volume is in use'); gone.push(name); } });
    const res = await body(await r.ui('POST', '/api/volumes/orphans/remove', { names: [hex('a'), hex('b')] }));
    assert.equal(res.ok, false);
    assert.deepEqual(res.failed, [{ name: hex('a'), error: 'volume is in use' }]);
    assert.deepEqual(gone, [hex('b')]);
  });

  it('no names, or a stack operation running: nothing is removed', async (t) => {
    const r = await rig(t);
    assert.equal((await r.ui('POST', '/api/volumes/orphans/remove', { names: [] })).status, 400);
    await r.locks.withStackLock('plain', 'update', async () => {
      assert.equal((await r.ui('POST', '/api/volumes/orphans/remove', { names: [hex('a')] })).status, 409);
    });
    assert.deepEqual(r.removed, []);
  });
});
