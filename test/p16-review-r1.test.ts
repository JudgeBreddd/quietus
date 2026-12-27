import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { type FloatingCheck, recordFloatingChecks } from '../src/server/registry.js';
import type { PendingUpdate } from '../src/shared/types.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/** p16-update-rules review round 1: the registry check queues like the watchers; per-service notes; an ambiguous Update click. */
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const D3 = `sha256:${'3'.repeat(64)}`;

describe('review r1 (a): auto-minor, a floating tag Quietus\'s own registry check finds behind goes to the agent queue', () => {
  const check = (remoteDigest = D2): FloatingCheck => ({
    stackName: 'float', serviceName: 'app', containerName: 'float-app', image: 'busybox:latest', tag: 'latest',
    state: 'floating-behind', runningDigest: D1, remoteDigest,
  });
  const majors = (d: QuietusDB) => d.listQueue(50).filter((q) => q.kind === 'major-update');
  function db(t: TestContext) {
    const d = new QuietusDB(path.join(tmpDir(t, 'quietus-r1a-'), 'quietus.db'));
    d.upsertDiscoveredContainers([makeContainer({ name: 'float-app', stackName: 'float', serviceName: 'app', image: 'busybox:latest', currentTag: 'latest' })]);
    return d;
  }

  it('one agent job per new digest, however many rounds see it; the pending update is kept for the click', (t) => {
    const d = db(t);
    d.updateStack('float', { tier: 'auto-minor' });
    recordFloatingChecks(d, [check()], new Set());
    recordFloatingChecks(d, [check()], new Set());
    const jobs = majors(d);
    assert.equal(jobs.length, 1, 'no agent job (or one per round) for the floating update');
    assert.equal(jobs[0]!.payload.serviceName, 'app');
    assert.equal(jobs[0]!.payload.digest, D2);
    assert.equal(d.getStack('float')!.pendingUpdate?.digest, D2);
    // A cancelled job holds for that digest; a newer digest is asked again (once the first job is no longer active).
    d.updateQueueItem(jobs[0]!.id, { status: 'cancelled' });
    recordFloatingChecks(d, [check()], new Set());
    assert.equal(majors(d).length, 1, 'a cancelled job was asked again');
    recordFloatingChecks(d, [check(D3)], new Set());
    assert.deepEqual(majors(d).map((q) => q.payload.digest).sort(), [D2, D3]);
  });

  it('auto-all, unassigned and a held auto-minor stack queue nothing', (t) => {
    for (const tier of ['auto-all', 'unassigned'] as const) {
      const d = db(t);
      d.updateStack('float', { tier });
      recordFloatingChecks(d, [check()], new Set());
      assert.equal(majors(d).length, 0, tier);
    }
    const d = db(t);
    d.updateStack('float', { tier: 'auto-minor' });
    d.setStackHold('float', { reason: 'rollback failed', since: new Date().toISOString() });
    recordFloatingChecks(d, [check()], new Set());
    assert.equal(majors(d).length, 0, 'held');
  });
});

/**
 * vault with two services: web (pending 1.26.0, source acme/web) and db (pending 2.0.0, source acme/db). GitHub answers
 * 404, so the preview names the repo and the tag it looked for.
 */
async function twoServices(t: TestContext) {
  const r = await protectedRig(t);
  const src = (repo: string) => ({ 'org.opencontainers.image.source': `https://github.com/acme/${repo}` });
  const web = makeContainer({ name: 'vault-web', stackName: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: r.composePath, labels: src('web') });
  const dbc = makeContainer({ id: 'vdb', name: 'vault-db', stackName: 'vault', serviceName: 'db', image: 'postgres:1.0.0', currentTag: '1.0.0', composeFile: r.composePath, labels: src('db') });
  r.db.upsertDiscoveredContainers([web, dbc, ...r.db.getStack('plain')!.containers]);
  const p = (serviceName: string, containerName: string, newTag: string): PendingUpdate => ({
    serviceName, containerName, currentTag: '1.0.0', newTag, semverDiff: 'major', watcher: 'wud', detectedAt: new Date().toISOString(),
  });
  r.db.updateStack('vault', { pendingUpdates: [p('web', 'vault-web', '1.26.0'), p('db', 'vault-db', '2.0.0')] });
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }));
  return r;
}

describe('review r1 (d): release notes are for the service asked about', () => {
  it('the UI Notes route with ?service=db shows db\'s repo and pending tag', async (t) => {
    const r = await twoServices(t);
    const res = await r.ui('GET', '/api/stacks/vault/release-notes?service=db');
    assert.equal(res.status, 200);
    const { preview } = (await res.json()) as { preview: { repo: string | null; tag: string } };
    assert.deepEqual({ repo: preview.repo, tag: preview.tag }, { repo: 'acme/db', tag: '2.0.0' });
  });

  it('the agent route with ?service=db and no tag reads db\'s image at db\'s pending tag', async (t) => {
    const r = await twoServices(t);
    const res = await r.built.app.request('/api/agent/context/release-notes/vault?service=db', { headers: { Authorization: 'Bearer agent-tok' } });
    assert.equal(res.status, 200);
    const { preview } = (await res.json()) as { preview: { repo: string | null; tag: string } };
    assert.deepEqual({ repo: preview.repo, tag: preview.tag }, { repo: 'acme/db', tag: '2.0.0' });
  });
});

describe('review r1: an Update call that does not say which service', () => {
  it('is refused with a 400 naming serviceName when the stack has more than one pending update', async (t) => {
    const r = await twoServices(t);
    r.resetCalls();
    const res = await r.ui('POST', '/api/stacks/vault/update', {});
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /serviceName/);
    assert.deepEqual(r.sideEffects(), []);
  });
});
