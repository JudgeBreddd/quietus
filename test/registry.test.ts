import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import {
  checkContainerFloating,
  DEFAULT_FLOATING_TAGS,
  imageFloats,
  indexDigests,
  isFloatingTag,
  limitConcurrency,
  parseImageRef,
  recordFloatingChecks,
  remoteDigest,
  type FloatingCheck,
  type RemoteDigest,
} from '../src/server/registry.js';
import { classifySemverDiff, decideUpdateAction, parseWatcherPayload } from '../src/server/watchers.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const ACCEPTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
];

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** A fetch stub: answers each call from `answer`, records url, method and headers. */
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

function stubFetch(answer: (c: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const c = { url: String(input), method: init?.method ?? 'GET', headers };
    calls.push(c);
    return answer(c, calls.length);
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};
const withDigest = (d: string, type = 'application/vnd.oci.image.index.v1+json') =>
  new Response(null, { status: 200, headers: { 'Docker-Content-Digest': d, 'Content-Type': type } });

describe('C03 registry: floating tags', () => {
  it('isFloatingTag: latest yes, 1.2.3 no, v2 no, stable yes', () => {
    assert.equal(isFloatingTag('latest'), true);
    assert.equal(isFloatingTag('1.2.3'), false);
    assert.equal(isFloatingTag('v2'), false);
    assert.equal(isFloatingTag('stable'), true);
    // any tag without a digit floats; a listed tag floats even with one
    assert.equal(isFloatingTag('alpine'), true);
    assert.equal(isFloatingTag('3.19-alpine'), false);
    assert.equal(isFloatingTag('prod1'), false);
    assert.equal(isFloatingTag('prod1', ['prod1']), true);
    // a bare major floats (review-fix-plan C03 step 1); a date tag is a version
    assert.equal(isFloatingTag('15'), true);
    assert.equal(isFloatingTag('15-alpine'), true);
    assert.equal(isFloatingTag('20240101'), false);
    assert.deepEqual([...DEFAULT_FLOATING_TAGS], ['latest', 'stable', 'main', 'master', 'nightly', 'edge', 'release', 'lts']);
  });

  it('docker hub bare name becomes library/', () => {
    const r = parseImageRef('nginx');
    assert.equal(r.apiHost, 'registry-1.docker.io');
    assert.equal(r.repo, 'library/nginx');
    assert.equal(r.tag, 'latest');
    assert.equal(parseImageRef('user/app:edge').repo, 'user/app');
    assert.equal(parseImageRef('docker.io/library/nginx:1.25').key, parseImageRef('nginx:1.25').key);
    const g = parseImageRef(`ghcr.io/o/r:1.2@${D1}`);
    assert.deepEqual([g.apiHost, g.repo, g.tag, g.digest], ['ghcr.io', 'o/r', '1.2', D1]);
    const l = parseImageRef('127.0.0.1:5000/busybox:latest');
    assert.deepEqual([l.apiHost, l.repo, l.tag], ['127.0.0.1:5000', 'busybox', 'latest']);
    assert.equal(parseImageRef(`busybox@${D1}`).digest, D1);
  });
});

describe('C03 registry: remote digest', () => {
  it('parses Bearer challenge and retries with token', async () => {
    const s = stubFetch((_c, n) => {
      if (n === 1) {
        return new Response(null, {
          status: 401,
          headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.example/token",service="registry.example",scope="repository:library/nginx:pull"' },
        });
      }
      if (n === 2) return Response.json({ token: 'tok-1' });
      return withDigest(D1);
    });
    const r = await remoteDigest(parseImageRef('nginx:latest'), { fetch: s.fetch, sleep });
    assert.deepEqual(r, { digest: D1 });
    assert.equal(s.calls.length, 3);
    assert.equal(s.calls[0]!.method, 'HEAD');
    assert.equal(s.calls[0]!.url, 'https://registry-1.docker.io/v2/library/nginx/manifests/latest');
    for (const a of ACCEPTS) assert.ok(s.calls[0]!.headers.accept?.includes(a), `Accept lacks ${a}`);
    const tokenUrl = new URL(s.calls[1]!.url);
    assert.equal(tokenUrl.origin + tokenUrl.pathname, 'https://auth.example/token');
    assert.equal(tokenUrl.searchParams.get('service'), 'registry.example');
    assert.equal(tokenUrl.searchParams.get('scope'), 'repository:library/nginx:pull');
    assert.equal(s.calls[2]!.headers.authorization, 'Bearer tok-1');
  });

  it('a single-image manifest and an index both answer with their Docker-Content-Digest', async () => {
    for (const type of ['application/vnd.docker.distribution.manifest.v2+json', 'application/vnd.oci.image.index.v1+json']) {
      const s = stubFetch(() => withDigest(D2, type));
      assert.deepEqual(await remoteDigest(parseImageRef('ghcr.io/o/r:edge'), { fetch: s.fetch, sleep }), { digest: D2 });
    }
  });

  it('three failures give could-not-check, not up-to-date', async () => {
    sleeps.length = 0;
    const s = stubFetch(() => new Response(null, { status: 503 }));
    const r = await remoteDigest(parseImageRef('nginx:latest'), { fetch: s.fetch, sleep });
    assert.ok('error' in r, JSON.stringify(r));
    assert.match(r.error, /503/);
    assert.equal(s.calls.length, 3);
    assert.deepEqual(sleeps, [1000, 3000]);
    sleeps.length = 0;
    const t = stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    const r2 = await remoteDigest(parseImageRef('nginx:latest'), { fetch: t.fetch, sleep });
    assert.ok('error' in r2 && /fetch failed/.test(r2.error), JSON.stringify(r2));
    assert.equal(t.calls.length, 3);
  });

  it('a 401 after the token step is could-not-check "registry needs login", tried once', async () => {
    const s = stubFetch((c) =>
      c.url.startsWith('https://auth.example')
        ? Response.json({ access_token: 'anon' })
        : new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.example/t",service="r"' } }),
    );
    const r = await remoteDigest(parseImageRef('ghcr.io/private/app:latest'), { fetch: s.fetch, sleep });
    assert.ok('error' in r && /registry needs login/.test(r.error), JSON.stringify(r));
    assert.equal(s.calls.length, 3);
  });

  it('a local registry is reached over http, every other one over https', async () => {
    for (const [ref, url] of [
      ['localhost:5000/app:latest', 'http://localhost:5000/v2/app/manifests/latest'],
      ['127.0.0.1:18150/busybox:latest', 'http://127.0.0.1:18150/v2/busybox/manifests/latest'],
      ['registry.example:5000/app:latest', 'https://registry.example:5000/v2/app/manifests/latest'],
    ] as const) {
      const s = stubFetch(() => withDigest(D1));
      await remoteDigest(parseImageRef(ref), { fetch: s.fetch, sleep });
      assert.equal(s.calls[0]!.url, url);
    }
  });
});

describe('C03 registry: state per service', () => {
  const deps = (digests: string[], remote: RemoteDigest | (() => never)) => {
    const asked = { repoDigests: 0, remote: 0 };
    return {
      asked,
      deps: {
        floatingTags: DEFAULT_FLOATING_TAGS,
        repoDigests: async () => {
          asked.repoDigests++;
          return digests;
        },
        remoteDigest: async () => {
          asked.remote++;
          return typeof remote === 'function' ? remote() : remote;
        },
      },
    };
  };
  const ctn = (image: string) => makeContainer({ name: 'float-app', stackName: 'float', serviceName: 'app', image, currentTag: 'latest' });

  it('a version tag is pinned without asking anyone', async () => {
    const d = deps([], () => {
      throw new Error('asked');
    });
    const r = await checkContainerFloating(ctn('busybox:1.36'), d.deps);
    assert.equal(r.state, 'pinned');
    assert.deepEqual(d.asked, { repoDigests: 0, remote: 0 });
  });

  it('the running digest is the RepoDigests entry of the compose repo; equal is current, different is behind', async () => {
    const running = [`docker.io/library/other@${D2}`, `busybox@${D1}`];
    const cur = await checkContainerFloating(ctn('busybox:latest'), deps(running, { digest: D1 }).deps);
    assert.deepEqual([cur.state, cur.runningDigest, cur.remoteDigest], ['floating-current', D1, D1]);
    const behind = await checkContainerFloating(ctn('busybox:latest'), deps(running, { digest: D2 }).deps);
    assert.deepEqual([behind.state, behind.runningDigest, behind.remoteDigest], ['floating-behind', D1, D2]);
  });

  it('a locally built image (no RepoDigests entry for its repo) is unpinnable, and the registry is not asked', async () => {
    const d = deps([`busybox@${D1}`], { digest: D1 });
    const r = await checkContainerFloating(ctn('qtest-local:latest'), d.deps);
    assert.equal(r.state, 'unpinnable');
    assert.equal(d.asked.remote, 0);
  });

  it('a registry failure is could-not-check with the error', async () => {
    const r = await checkContainerFloating(ctn('busybox:latest'), deps([`busybox@${D1}`], { error: 'HTTP 503 (3 tries)' }).deps);
    assert.deepEqual([r.state, r.error], ['could-not-check', 'HTTP 503 (3 tries)']);
  });

  it('a floating tag with a digest (the pin Quietus writes) still floats: the pinned digest is the running one', async () => {
    // (a) registry moved on: behind, with the remote digest; registry still there: current.
    const behind = await checkContainerFloating(ctn(`busybox:latest@${D1}`), deps([], { digest: D2 }).deps);
    assert.deepEqual([behind.state, behind.runningDigest, behind.remoteDigest], ['floating-behind', D1, D2]);
    const cur = await checkContainerFloating(ctn(`busybox:latest@${D1}`), deps([], { digest: D1 }).deps);
    assert.deepEqual([cur.state, cur.runningDigest, cur.remoteDigest], ['floating-current', D1, D1]);
    // The pin wins over another RepoDigests entry of the repo.
    const pinWins = await checkContainerFloating(ctn(`busybox:latest@${D1}`), deps([`busybox@${D2}`], { digest: D1 }).deps);
    assert.deepEqual([pinWins.state, pinWins.runningDigest], ['floating-current', D1]);
  });

  it('the running image carrying the remote digest among its RepoDigests is current (a pin by another digest form)', async () => {
    const r = await checkContainerFloating(ctn(`busybox:latest@${D1}`), deps([`busybox@${D1}`, `busybox@${D2}`], { digest: D2 }).deps);
    assert.equal(r.state, 'floating-current');
  });

  it('review 3: a pin by a platform digest the tag\'s index lists is current; one it does not list is behind', async () => {
    const DP = `sha256:${'5'.repeat(64)}`;
    const withIndex = (index: (digest: string) => Promise<string[] | { error: string }>) => {
      const asked: string[] = [];
      const d = deps([], { digest: D2 }).deps;
      return { asked, deps: { ...d, indexDigests: async (_ref: unknown, digest: string) => (asked.push(digest), index(digest)) } };
    };
    const listed = withIndex(async () => [D1, DP]);
    const cur = await checkContainerFloating(ctn(`busybox:latest@${DP}`), listed.deps);
    assert.deepEqual([cur.state, cur.runningDigest, cur.remoteDigest], ['floating-current', DP, D2]);
    assert.deepEqual(listed.asked, [D2], 'the index is read by the remote digest');
    const notListed = await checkContainerFloating(ctn(`busybox:latest@${DP}`), withIndex(async () => [D1]).deps);
    assert.equal(notListed.state, 'floating-behind');
    // A failed index GET (an error, or a throw) reads behind, as before: never a crash, never "current".
    assert.equal((await checkContainerFloating(ctn(`busybox:latest@${DP}`), withIndex(async () => ({ error: 'HTTP 500' })).deps)).state, 'floating-behind');
    assert.equal((await checkContainerFloating(ctn(`busybox:latest@${DP}`), withIndex(async () => { throw new Error('boom'); }).deps)).state, 'floating-behind');
    // Equal digests ask no index.
    const same = withIndex(async () => assert.fail('asked the index'));
    assert.equal((await checkContainerFloating(ctn(`busybox:latest@${D2}`), same.deps)).state, 'floating-current');
  });

  it('review 3: indexDigests GETs the manifest by digest and lists its platform digests', async () => {
    const DP = `sha256:${'5'.repeat(64)}`;
    const body = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: D1 }, { digest: DP }] });
    const DI = sha(body);
    const calls: Array<{ url: string; method: string }> = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      return new Response(body);
    }) as typeof globalThis.fetch;
    assert.deepEqual(await indexDigests(parseImageRef('nginx:latest'), DI, { fetch }), [D1, DP]);
    assert.deepEqual(calls, [{ url: `https://registry-1.docker.io/v2/library/nginx/manifests/${DI}`, method: 'GET' }]);
    // review 2 C: a body that is not the digest asked for is an error, never a list.
    const r = await indexDigests(parseImageRef('nginx:latest'), D2, { fetch });
    assert.ok(!Array.isArray(r) && /sent sha256:/.test(r.error), JSON.stringify(r));
    const bad = (async () => new Response('no', { status: 500 })) as typeof globalThis.fetch;
    assert.ok('error' in (await indexDigests(parseImageRef('nginx:latest'), D2, { fetch: bad }) as object));
  });

  it('(c) a digest with no tag, or with a version tag, is pinned: nobody is asked', async () => {
    for (const image of [`busybox@${D1}`, `busybox:1.36@${D1}`, `127.0.0.1:5000/busybox:1.36@${D1}`]) {
      const d = deps([], { digest: D2 });
      const r = await checkContainerFloating(ctn(image), d.deps);
      assert.equal(r.state, 'pinned', image);
      assert.deepEqual([d.asked.repoDigests, d.asked.remote], [0, 0], image);
    }
  });
});

describe('C03 registry: recorded on the stack', () => {
  const check = (over: Partial<FloatingCheck>): FloatingCheck => ({
    stackName: 'float',
    serviceName: 'app',
    containerName: 'float-app',
    image: 'busybox:latest',
    tag: 'latest',
    state: 'floating-behind',
    runningDigest: D1,
    remoteDigest: D2,
    ...over,
  });
  const db = (t: Parameters<typeof tmpDir>[0]) => {
    const d = new QuietusDB(path.join(tmpDir(t, 'quietus-reg-'), 'quietus.db'));
    d.upsertDiscoveredContainers([
      makeContainer({ id: 'c1', name: 'float-app', stackName: 'float', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest' }),
      makeContainer({ id: 'c2', name: 'float-web', stackName: 'float', serviceName: 'web', image: 'nginx:latest', currentTag: 'latest' }),
    ]);
    return d;
  };

  it('floating-behind stores a pending update: unknown diff, the digest, watcher registry; a repeat keeps its time', (t) => {
    const d = db(t);
    recordFloatingChecks(d, [check({})], new Set());
    const p = d.getStack('float')!.pendingUpdate!;
    assert.deepEqual(
      [p.serviceName, p.containerName, p.currentTag, p.newTag, p.semverDiff, p.watcher, p.digest],
      ['app', 'float-app', 'latest', 'latest', 'unknown', 'registry', D2],
    );
    recordFloatingChecks(d, [check({})], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate!.detectedAt, p.detectedAt);
  });

  it('could-not-check leaves the pending update untouched and logs once per error', (t) => {
    const d = db(t);
    recordFloatingChecks(d, [check({})], new Set());
    const before = JSON.stringify(d.getStack('float')!.pendingUpdate);
    const seen = new Set<string>();
    const failed = check({ state: 'could-not-check', remoteDigest: undefined, error: 'HTTP 503 (3 tries)' });
    recordFloatingChecks(d, [failed], seen);
    recordFloatingChecks(d, [failed], seen);
    assert.equal(JSON.stringify(d.getStack('float')!.pendingUpdate), before);
    const logs = d.listWorkLogs().filter((l) => l.stackName === 'float' && /could not check/i.test(l.summary));
    assert.equal(logs.length, 1, JSON.stringify(logs));
    assert.match(logs[0]!.summary, /float-app/);
    assert.match(`${logs[0]!.summary} ${logs[0]!.details ?? ''}`, /HTTP 503/);
  });

  it('floating-current clears a registry pending update of that container, never a watcher one', (t) => {
    const d = db(t);
    recordFloatingChecks(d, [check({})], new Set());
    recordFloatingChecks(d, [check({ state: 'floating-current', remoteDigest: D1 })], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate, null);
    d.updateStack('float', {
      pendingUpdate: { serviceName: 'app', containerName: 'float-app', currentTag: 'latest', newTag: 'latest', semverDiff: 'unknown', watcher: 'wud', detectedAt: 'x', digest: D2 },
    });
    recordFloatingChecks(d, [check({ state: 'floating-current', remoteDigest: D1 })], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate!.watcher, 'wud');
  });

  it('review 3 P2: pinned and unpinnable clear a registry pending update of that container, never a watcher one or another container\'s', (t) => {
    for (const state of ['pinned', 'unpinnable'] as const) {
      const d = db(t);
      // The owner pinned the compose file (:1.37 or :latest@sha256:...) and upped: the row must not stay held.
      recordFloatingChecks(d, [check({})], new Set());
      recordFloatingChecks(d, [check({ state, tag: '1.37', remoteDigest: undefined })], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate, null, state);
      // Another container's check never clears it.
      recordFloatingChecks(d, [check({})], new Set());
      recordFloatingChecks(d, [check({ state, containerName: 'float-web', serviceName: 'web', remoteDigest: undefined })], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate?.watcher, 'registry', state);
    }
    const d = db(t);
    d.updateStack('float', {
      pendingUpdate: { serviceName: 'app', containerName: 'float-app', currentTag: '1.36', newTag: '1.37', semverDiff: 'minor', watcher: 'wud', detectedAt: 'x' },
    });
    recordFloatingChecks(d, [check({ state: 'pinned', tag: '1.36', remoteDigest: undefined })], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate?.watcher, 'wud');
  });

  it("floating-behind never overwrites another container's pending update", (t) => {
    const d = db(t);
    d.updateStack('float', {
      pendingUpdate: { serviceName: 'web', containerName: 'float-web', currentTag: '1.25', newTag: '1.26', semverDiff: 'minor', watcher: 'wud', detectedAt: 'x' },
    });
    recordFloatingChecks(d, [check({})], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate!.containerName, 'float-web');
  });
});

describe('C03 registry: policy', () => {
  it('floating tag diff is unknown, auto-minor does not apply (R13: it goes to the agent queue)', (t) => {
    assert.equal(classifySemverDiff('latest', 'latest'), 'unknown');
    assert.equal(classifySemverDiff('1.2.3', '1.2.3'), 'digest');
    assert.equal(classifySemverDiff('prod1', 'prod1', ['prod1']), 'unknown');
    const ev = parseWatcherPayload('wud', { name: 'float-app', image: { name: 'busybox', tag: { value: 'latest' } }, result: { tag: 'latest', digest: D2 } });
    assert.equal(ev?.semverDiff, 'unknown');
    assert.equal(parseWatcherPayload('custom', { container: 'x', currentTag: 'prod1', newTag: 'prod1' }, ['prod1'])?.semverDiff, 'unknown');
    const d = new QuietusDB(path.join(tmpDir(t, 'quietus-reg-'), 'quietus.db'));
    d.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 'float-app', stackName: 'float', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest' })]);
    assert.equal(decideUpdateAction(d.updateStack('float', { tier: 'auto-minor' })!, ev!), 'queue-agent');
    assert.equal(decideUpdateAction(d.updateStack('float', { tier: 'auto-all' })!, ev!), 'auto-update');
  });
});

describe('C03 registry: routes', () => {
  it('Settings accepts floatingTags only as a list of plain tags (trimmed, no duplicates)', async (t) => {
    const r = await protectedRig(t);
    assert.deepEqual(r.db.getSettings().floatingTags, [...DEFAULT_FLOATING_TAGS]);
    assert.equal((await r.ui('PATCH', '/api/settings', { floatingTags: 'latest' })).status, 400);
    assert.equal((await r.ui('PATCH', '/api/settings', { floatingTags: ['a b'] })).status, 400);
    assert.equal((await r.ui('PATCH', '/api/settings', { floatingTags: ['x@sha256'] })).status, 400);
    assert.equal((await r.ui('PATCH', '/api/settings', { floatingTags: [' latest ', 'latest', '', 'prod1'] })).status, 200);
    assert.deepEqual(r.db.getSettings().floatingTags, ['latest', 'prod1']);
  });

  it('POST /api/updates/check-floating answers each container state and stores floating-behind', async (t) => {
    const r = await protectedRig(t, { imageRepoDigests: async () => [`busybox@${D1}`] });
    r.db.upsertDiscoveredContainers([
      ...r.db.listStacks().flatMap((s) => s.containers),
      makeContainer({ id: 'c9', name: 'float-app', stackName: 'float', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest' }),
    ]);
    const s = stubFetch(() => withDigest(D2));
    t.mock.method(globalThis, 'fetch', s.fetch);
    const res = await r.ui('POST', '/api/updates/check-floating');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { checks: FloatingCheck[] };
    const by = Object.fromEntries(body.checks.map((c) => [c.containerName, c.state]));
    assert.equal(by['float-app'], 'floating-behind');
    assert.equal(by['vault-web'], 'pinned');
    assert.equal(r.db.getStack('float')!.pendingUpdate?.watcher, 'registry');
    assert.equal(s.calls.length, 1, 'one registry lookup for the one floating image');
  });
});

describe('C03 review 2 C: the index read is kept only when its body is the digest asked for', () => {
  const DP = `sha256:${'5'.repeat(64)}`;
  const body = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: DP }] });
  async function twoChecks(t: Parameters<typeof protectedRig>[0], remote: string) {
    const r = await protectedRig(t, { imageRepoDigests: async () => [`busybox@${DP}`] });
    r.db.upsertDiscoveredContainers([
      ...r.db.listStacks().flatMap((s) => s.containers),
      makeContainer({ id: 'c9', name: 'float-app', stackName: 'float', serviceName: 'app', image: `busybox:latest@${DP}`, currentTag: 'latest' }),
    ]);
    const s = stubFetch((c) => (c.method === 'HEAD' ? withDigest(remote) : new Response(body)));
    t.mock.method(globalThis, 'fetch', s.fetch);
    const states: string[] = [];
    for (let i = 0; i < 2; i++) {
      const out = (await (await r.ui('POST', '/api/updates/check-floating')).json()) as { checks: FloatingCheck[] };
      states.push(out.checks.find((c) => c.containerName === 'float-app')?.state ?? 'none');
    }
    return { states, gets: s.calls.filter((c) => c.method === 'GET').length };
  }

  it('a body whose sha256 is the remote digest: current, and the second check does not GET again', async (t) => {
    assert.deepEqual(await twoChecks(t, sha(body)), { states: ['floating-current', 'floating-current'], gets: 1 });
  });

  it('a body that is not the remote digest: behind, and not kept (the second check GETs again)', async (t) => {
    assert.deepEqual(await twoChecks(t, D2), { states: ['floating-behind', 'floating-behind'], gets: 2 });
  });
});

describe('C03 review fixes', () => {
  const ctn = (image: string) => makeContainer({ name: 'float-app', stackName: 'float', serviceName: 'app', image, currentTag: 'latest' });
  const noAsk = {
    floatingTags: DEFAULT_FLOATING_TAGS,
    repoDigests: async (): Promise<string[]> => assert.fail('asked Docker'),
    remoteDigest: async (): Promise<RemoteDigest> => assert.fail('asked the registry'),
  };

  it('P2-a: a digest-only image (busybox@sha256:...) is the operator pin: pinned, nobody asked', async () => {
    const r = parseImageRef(`busybox@${D1}`);
    assert.deepEqual([r.hasTag, r.tag], [false, 'latest']);
    assert.equal(parseImageRef(`busybox:latest@${D1}`).hasTag, true);
    assert.equal(parseImageRef('busybox').hasTag, false);
    assert.equal((await checkContainerFloating(ctn(`busybox@${D1}`), noAsk)).state, 'pinned');
    assert.equal((await checkContainerFloating(ctn(`127.0.0.1:5000/busybox@${D1}`), noAsk)).state, 'pinned');
    // A floating tag with a digest is Quietus's own pin (C03 note round): it still floats, so it is checked.
    assert.equal(imageFloats(`busybox:latest@${D1}`), true);
    assert.equal(imageFloats(`127.0.0.1:5000/busybox:latest@${D1}`), true);
    assert.equal(imageFloats(`127.0.0.1:5000/busybox:1.36@${D1}`), false);
  });

  it('P2-b: both fetches refuse redirects', async () => {
    const inits: RequestInit[] = [];
    let n = 0;
    const fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
      inits.push(init ?? {});
      n++;
      if (n === 1) return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.example/token"' } });
      if (n === 2) return Response.json({ token: 't' });
      return withDigest(D1);
    }) as typeof globalThis.fetch;
    assert.deepEqual(await remoteDigest(parseImageRef('nginx:latest'), { fetch, sleep }), { digest: D1 });
    assert.deepEqual(inits.map((i) => i.redirect), ['error', 'error', 'error']);
  });

  it('P2-b: a token realm must be https, or the local registry\'s own scheme and host; never link-local', async () => {
    const realmFetch = (realm: string) =>
      stubFetch((_c, n) =>
        n === 1 ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer realm="${realm}"` } }) : n === 2 ? Response.json({ token: 't' }) : withDigest(D1),
      );
    for (const [image, realm] of [
      ['nginx:latest', 'http://10.0.0.5/token'],
      ['nginx:latest', 'https://169.254.169.254/latest/meta-data'],
      ['nginx:latest', 'file:///etc/passwd'],
      ['127.0.0.1:5000/busybox:latest', 'http://127.0.0.1:6000/token'],
      ['nginx:latest', 'https://0xa9.0xfe.0xa9.0xfe/token'],
      ['nginx:latest', 'https://[::ffff:169.254.169.254]/token'],
      ['nginx:latest', 'https://[::ffff:a9fe:a9fe]/token'],
    ] as const) {
      const s = realmFetch(realm);
      const r = await remoteDigest(parseImageRef(image), { fetch: s.fetch, sleep });
      assert.ok('error' in r && /refused the registry's token address/.test(r.error), `${realm}: ${JSON.stringify(r)}`);
      assert.equal(s.calls.length, 1, `${realm} was fetched`);
    }
    const local = realmFetch('http://127.0.0.1:5000/token');
    assert.deepEqual(await remoteDigest(parseImageRef('127.0.0.1:5000/busybox:latest'), { fetch: local.fetch, sleep }), { digest: D1 });
  });

  it('P2-b: a token answer over 64 KB is refused, not read whole', async () => {
    const big = JSON.stringify({ token: 'x'.repeat(70 * 1024) });
    const both: Array<Record<string, string>> = [{ 'Content-Type': 'application/json' }, { 'Content-Type': 'application/json', 'Content-Length': String(big.length) }];
    for (const headers of both) {
      const s = stubFetch((_c, n) =>
        n === 1 ? new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.example/token"' } }) : new Response(big, { status: 200, headers }),
      );
      const r = await remoteDigest(parseImageRef('nginx:latest'), { fetch: s.fetch, sleep });
      assert.ok('error' in r && /over 64 KB/.test(r.error), JSON.stringify(r));
      assert.equal(s.calls.length, 2);
    }
  });

  it('P2-b: a link-local registry host is never asked', async () => {
    for (const image of [
      '169.254.169.254/x:latest',
      '169.254.1.1:80/x:latest',
      '[fe80::1]:5000/x:latest',
      // The same addresses in the other spellings a URL parser accepts.
      '0xa9.0xfe.0xa9.0xfe/x:latest',
      '0251.0376.0251.0376/x:latest',
      '169.254.169.254./x:latest',
      '[::ffff:169.254.169.254]/x:latest',
      '[::ffff:a9fe:a9fe]:5000/x:latest',
      '[0:0:0:0:0:ffff:a9fe:a9fe]/x:latest',
      '[FE80::1]/x:latest',
      // NAT64 (review 3 P3): 64:ff9b::169.254.169.254 reaches the IPv4 link-local address through a NAT64 gateway.
      '[64:ff9b::a9fe:a9fe]/x:latest',
      '[64:ff9b::169.254.169.254]:5000/x:latest',
    ]) {
      const s = stubFetch(() => withDigest(D1));
      const r = await remoteDigest(parseImageRef(image), { fetch: s.fetch, sleep });
      assert.ok('error' in r && /link-local/.test(r.error), `${image}: ${JSON.stringify(r)}`);
      assert.equal(s.calls.length, 0);
    }
  });

  it('P3: limitConcurrency runs at most 4 at once and runs them all', async () => {
    const limited = limitConcurrency(4);
    let active = 0;
    let peak = 0;
    const out = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        limited(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return i;
        }),
      ),
    );
    assert.equal(peak, 4);
    assert.deepEqual(out, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('limitConcurrency stays at 4 when a call arrives between one finishing and a waiter starting', async () => {
    const limited = limitConcurrency(4);
    let active = 0;
    let peak = 0;
    const job = (wait: Promise<unknown>) => async () => {
      active++;
      peak = Math.max(peak, active);
      await wait;
      active--;
    };
    let open!: () => void;
    let openLong!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const long = new Promise<void>((r) => (openLong = r));
    // Three long runs, one short one, and one waiting (long) for the short one's slot.
    const calls = [long, long, long, gate, long].map((w) => limited(job(w)));
    // Arrivals spread over the microtask hops around the moment the short run finishes and hands its slot on.
    for (let k = 0; k < 16; k++) {
      let p: Promise<unknown> = gate;
      for (let j = 0; j < k; j++) p = p.then(() => undefined);
      calls.push(p.then(() => limited(job(long))));
    }
    open();
    await new Promise((r) => setImmediate(r));
    assert.equal(peak, 4, 'more than 4 ran at once');
    openLong();
    await Promise.all(calls);
    assert.equal(active, 0);
    assert.equal(peak, 4);
  });

  const check = (over: Partial<FloatingCheck> = {}): FloatingCheck => ({
    stackName: 'float',
    serviceName: 'app',
    containerName: 'float-app',
    image: 'busybox:latest',
    tag: 'latest',
    state: 'floating-behind',
    runningDigest: D1,
    remoteDigest: D2,
    ...over,
  });
  const db = (t: Parameters<typeof tmpDir>[0]) => {
    const d = new QuietusDB(path.join(tmpDir(t, 'quietus-reg-'), 'quietus.db'));
    d.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 'float-app', stackName: 'float', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest' })]);
    return d;
  };
  const wud = (newTag: string) => ({
    serviceName: 'app',
    containerName: 'float-app',
    currentTag: 'latest',
    newTag,
    semverDiff: 'unknown' as const,
    watcher: 'wud' as const,
    detectedAt: '2026-01-01T00:00:00.000Z',
  });

  it('floating-behind never replaces a WUD/Diun pending update, for another tag or the same one (it would hold it)', (t) => {
    const d = db(t);
    d.updateStack('float', { pendingUpdate: wud('1.37') });
    recordFloatingChecks(d, [check()], new Set());
    assert.deepEqual(d.getStack('float')!.pendingUpdate, wud('1.37'));
    d.updateStack('float', { pendingUpdate: wud('latest') });
    recordFloatingChecks(d, [check()], new Set());
    assert.deepEqual(d.getStack('float')!.pendingUpdate, wud('latest'));
  });

  it('0.2.2: agent-only keeps the registry pending update for the owner, and asks the agent once, with its digest', (t) => {
    const d = db(t);
    d.updateStack('float', { tier: 'agent-only' });
    recordFloatingChecks(d, [check()], new Set());
    recordFloatingChecks(d, [check()], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate?.digest, D2);
    const jobs = d.listQueue().filter((q) => q.stackName === 'float');
    assert.deepEqual(jobs.map((q) => [q.kind, q.payload.digest]), [['major-update', D2]]);
  });

  it('P3: a pinned stack gets no registry pending update (and loses a stale one); a held one keeps notifying', (t) => {
    for (const tier of ['pinned'] as const) {
      const d = db(t);
      d.updateStack('float', { tier });
      recordFloatingChecks(d, [check()], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate, null, tier);
      d.updateStack('float', { pendingUpdate: { ...wud('latest'), watcher: 'registry', digest: D1 } });
      recordFloatingChecks(d, [check()], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate, null, `${tier}: stale registry pending kept`);
      d.updateStack('float', { pendingUpdate: wud('latest') });
      recordFloatingChecks(d, [check()], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate?.watcher, 'wud', `${tier}: a watcher's pending update was touched`);
    }
    for (const tier of ['auto-all', 'auto-minor', 'agent-only', 'unassigned'] as const) {
      const d = db(t);
      d.updateStack('float', { tier });
      recordFloatingChecks(d, [check()], new Set());
      assert.equal(d.getStack('float')!.pendingUpdate?.watcher, 'registry', tier);
    }
  });

  it('P3: a stack an operation holds is not written (set or clear); the next round does it', (t) => {
    const d = db(t);
    recordFloatingChecks(d, [check()], new Set(), () => true);
    assert.equal(d.getStack('float')!.pendingUpdate, null);
    recordFloatingChecks(d, [check()], new Set());
    assert.equal(d.getStack('float')!.pendingUpdate?.digest, D2);
    recordFloatingChecks(d, [check({ state: 'floating-current', remoteDigest: D1 })], new Set(), () => true);
    assert.equal(d.getStack('float')!.pendingUpdate?.digest, D2);
  });
});
