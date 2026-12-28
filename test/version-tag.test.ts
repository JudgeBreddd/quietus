import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { DEFAULT_FLOATING_TAGS, listTags, parseImageRef } from '../src/server/registry.js';
import { releaseTags, versionTagFor } from '../src/server/version-tag.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

const RUNS = `sha256:${'1'.repeat(64)}`;
const OTHER = `sha256:${'2'.repeat(64)}`;

/** A registry with these tags (tag -> digest); `listed` is what its tag list says, in pages. */
function registry(tags: Record<string, string>, listed: string[][] = [Object.keys(tags)], down = false) {
  const asked: string[] = [];
  const fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    asked.push(url.pathname.split('/').slice(-2).join('/') + url.search);
    if (down) return new Response('', { status: 503 });
    if (url.pathname.endsWith('/tags/list')) {
      const last = url.searchParams.get('last');
      const page = last ? listed.findIndex((p) => p.at(-1) === last) + 1 : 0;
      return new Response(JSON.stringify({ tags: listed[page] ?? [] }), { headers: page < listed.length - 1 ? { Link: '<https://elsewhere.example/v2>; rel="next"' } : {} });
    }
    const d = tags[url.pathname.split('/').at(-1)!];
    return d ? new Response(null, { headers: { 'Docker-Content-Digest': d } }) : new Response('', { status: 404 });
  }) as typeof globalThis.fetch;
  return { asked, fetch, sleep: async () => undefined };
}
const find = (r: ReturnType<typeof registry>, stated: string | null = null, running = [RUNS]) => versionTagFor(parseImageRef('ghcr.io/o/app:latest'), running, stated, DEFAULT_FLOATING_TAGS, r);

describe('0.2.2: the version tag of the image that runs', () => {
  it('the version the image states, with or without its v, and no look through the list', async () => {
    const r = registry({ 'v1.2.3': RUNS, latest: OTHER });
    assert.deepEqual(await find(r, '1.2.3'), { tag: 'v1.2.3' });
    assert.ok(!r.asked.some((u) => u.includes('tags/list')));
  });

  it('a stated version whose tag holds another image is not believed: the list is searched, and the exact tag wins', async () => {
    const r = registry({ '1.2.3': OTHER, '9.1': RUNS, '9.1.4': RUNS, '9.2.0': OTHER, latest: RUNS, '9': RUNS });
    assert.deepEqual(await find(r, '1.2.3'), { tag: '9.1.4' });
  });

  it('none: a plain reason, also for an image built here and a registry that is down', async () => {
    const reason = async (p: ReturnType<typeof find>) => ((await p) as { reason: string }).reason;
    assert.match(await reason(find(registry({ '1.0.0': OTHER, latest: RUNS }))), /No version tag/);
    assert.match(await reason(find(registry({}), null, [])), /built here/);
    assert.match(await reason(find(registry({}, [[]], true))), /could not list its tags: HTTP 503/);
  });

  it('the list: page by page from the same registry, whatever address the link names', async () => {
    const r = registry({}, [['1.0.0', '1.1.0'], ['1.2.0']]);
    assert.deepEqual(await listTags(parseImageRef('ghcr.io/o/app'), r), ['1.0.0', '1.1.0', '1.2.0']);
    assert.deepEqual(r.asked, ['tags/list?n=1000', 'tags/list?n=1000&last=1.1.0']);
  });

  it('releases only, plain and newest first', () => {
    const tags = ['latest', '2', '1.9.0', '1.10.0', '1.10.0-alpine', '1.11.0-rc1', '1.11.0-rc.2', '1.10.0-amd64', '2.0.0-beta', 'sha-1a2b3c', 'main', 'v1.10.1', '1.10.0-ls12'];
    assert.deepEqual(releaseTags(tags, DEFAULT_FLOATING_TAGS), ['v1.10.1', '1.10.0', '1.9.0', '1.10.0-ls12', '1.10.0-alpine']);
  });
});

describe('0.2.2: switching to it', () => {
  async function rig(t: TestContext, tags: Record<string, string>) {
    const r = await protectedRig(t, { composeConfigValidate: async () => ({ ok: true }), pullImage: async () => 'pulled', serviceShape: async () => new Map(), composeUp: async () => 'up', imageRepoDigests: async () => [`busybox@${RUNS}`] });
    fs.writeFileSync(r.plainPath, 'services:\n  app:\n    image: busybox:latest\n');
    r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest', composeFile: r.plainPath })]);
    r.db.updateStack('plain', { tags: ['blue-green'], startupGraceSec: 1 });
    t.mock.method(globalThis, 'fetch', registry(tags).fetch);
    r.resetCalls();
    const ask = async (method: string, url: string, body?: object) => {
      const res = await r.ui(method, url, body);
      return { status: res.status, body: (await res.json()) as { tag?: string; error?: string; code?: string } };
    };
    return { ...r, ask, image: () => /image: (.*)/.exec(fs.readFileSync(r.plainPath, 'utf8'))![1] };
  }

  it('looks without changing anything, then writes the version tag', async (t) => {
    const r = await rig(t, { '1.37.0': RUNS, latest: OTHER });
    assert.deepEqual((await r.ask('GET', '/api/stacks/plain/version-tag?service=app')).body, { tag: '1.37.0' });
    assert.deepEqual(r.sideEffects(), []);
    const done = await r.ask('POST', '/api/stacks/plain/version-tag', { serviceName: 'app', tag: '1.37.0' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(r.image(), 'busybox:1.37.0');
  });

  it('refuses a tag that is not what runs, and a service that already has a version', async (t) => {
    const r = await rig(t, { '1.37.0': RUNS, '1.38.0': OTHER });
    const other = await r.ask('POST', '/api/stacks/plain/version-tag', { serviceName: 'app', tag: '1.38.0' });
    assert.equal(other.status, 409);
    assert.match(other.body.error ?? '', /matches 1\.37\.0, not 1\.38\.0/);
    assert.equal(r.image(), 'busybox:latest');
    assert.deepEqual(r.sideEffects(), []);
    const vault = await r.ask('POST', '/api/stacks/vault/version-tag', { serviceName: 'web', tag: '1.37.0' });
    assert.deepEqual([vault.status, vault.body.code], [409, 'confirm-name']);
    assert.match(((await r.ask('GET', '/api/stacks/vault/version-tag?service=web')).body as { reason?: string }).reason ?? '', /already runs a version tag/);
  });
});
