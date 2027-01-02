import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { type SandboxRunner, usableProviders } from '../src/server/agent-session.js';
import { Briefings, fitNotes, notesText, parseBriefing, releasesBetween, versionParts } from '../src/server/briefing.js';
import { githubRepo } from '../src/server/watchers.js';
import type { PendingUpdate, ProviderEntry } from '../src/shared/types.js';
import { protectedRig } from './helpers/protected-rig.js';

const rel = (tag: string, body = `notes of ${tag}`) => ({ tag, body });
const say = (o: object) => `I read it.\nBRIEFING: ${JSON.stringify(o)}\n`;
const stub = (provider: ProviderEntry['provider']): ProviderEntry => ({ id: provider, provider, enabled: true, model: 'm', effort: 'medium', authMode: 'oauth-mount', authPathOrEnv: '', sandboxImage: 'x' });
const pending = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({ serviceName: 'web', containerName: 'vault-web', currentTag: '1.25.0', newTag: '2.0.0', semverDiff: 'major', watcher: 'wud', detectedAt: new Date().toISOString(), ...over });

type Asked = Parameters<SandboxRunner>[0];
async function rig(t: TestContext, answer: (p: Asked, n: number) => Partial<Awaited<ReturnType<SandboxRunner>>> | Promise<never>, github: { releases?: unknown; issues?: unknown } | null = null) {
  const r = await protectedRig(t, { inspectContainer: async () => ({ Config: { Env: ['DB_PASSWORD=hunter2-hunter2'] } }) as never });
  const web = r.db.getStack('vault')!.containers[0]!;
  const app = r.db.getStack('plain')!.containers[0]!;
  r.db.upsertDiscoveredContainers([{ ...web, labels: { 'org.opencontainers.image.source': 'https://github.com/acme/web' } }, app]);
  r.db.updateSettings({ providerChain: [stub('claude'), stub('codex')] });
  r.db.updateStack('vault', { pendingUpdate: pending(), runbook: 'The password is hunter2-hunter2, do not lose it.' });
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string | URL | Request) => {
    urls.push(String(u));
    if (!github) return new Response('no', { status: 403 });
    return new Response(JSON.stringify(String(u).includes('/search/') ? { items: github.issues ?? [] } : (github.releases ?? [])));
  });
  const asked: Asked[] = [];
  let busy: string | null = null;
  const b = new Briefings({
    db: r.db, providers: () => usableProviders(r.db.getSettings()), docker: r.docker, stacksDir: r.stacksDir, apiBaseUrl: 'http://quietus-api:1', busy: () => busy, changed: () => undefined,
    runSandbox: async (p) => {
      asked.push(p);
      return { ok: true, providerId: `${p.provider.provider}/m`, sessionId: 's', stdout: '', stderr: '', providerError: false, ...(await answer(p, asked.length)) };
    },
  });
  const text = (i = 0) => (asked[i]!.item as { instructions: string }).instructions;
  const brief = async (service = 'web') => {
    const s = b.start('vault', service, 'owner');
    if ('error' in s) return s.error;
    await s.done;
    return r.db.getStack('vault')!.briefings!.find((x) => x.serviceName === service)!;
  };
  return { ...r, b, asked, urls, text, brief, setBusy: (s: string | null) => (busy = s) };
}

describe('0.2.2: update briefing', () => {
  it('reads the version out of a tag, and none out of one that states none', () => {
    const cases: Array<[string, number[] | null]> = [['v3.4.3', [3, 4, 3]], ['19-alpine', [19]], ['35.0.4-apache', [35, 0, 4]], ['app-v1.2.0', [1, 2, 0]], ['infisical/v0.167.32', [0, 167, 32]], ['latest', null], ['', null], ['5af31c', null]];
    for (const [tag, want] of cases) assert.deepEqual(versionParts(tag), want, tag);
  });

  it('takes the releases after the running version up to the new one, newest first', () => {
    const all = ['8.12.2', '7.4.9', '8.0.0', '9.0.0', '7.4.2', '7.10.1', 'nightly'].map((x) => rel(x));
    const tags = (from: number[] | null, to: number[] | null) => releasesBetween(all, from, to).map((r) => r.tag);
    assert.deepEqual(tags([7], [8]), ['8.12.2', '8.0.0'], '7 to 8: all of 8, none of 7');
    assert.deepEqual(tags([7, 4, 2], [8, 0, 0]), ['8.0.0', '7.10.1', '7.4.9']);
    assert.deepEqual(tags(null, null), ['9.0.0', '8.12.2', '8.0.0', '7.10.1', '7.4.9'], 'a moving tag: the newest five');
  });

  it('keeps the lines about breaking changes when the notes do not fit, and never goes over its room', () => {
    const body = `${'- small fix\n'.repeat(400)}- BREAKING: the config file moved\n`;
    assert.match(fitNotes(body, 500), /BREAKING: the config file moved/);
    assert.ok(!fitNotes(body, 500).includes('small fix'));
    const many = Array.from({ length: 60 }, (_, i) => rel(`3.${i}.1`, `é must ${'ü'.repeat(2000)}`));
    const out = notesText([...many, rel('3.0.0', 'BREAKING: start here')], 9000);
    assert.ok(Buffer.byteLength(out) <= 9100, String(Buffer.byteLength(out)));
    assert.match(out, /BREAKING: start here/);
  });

  it('reads the last valid answer line, and says null for none', () => {
    const quoted = 'BRIEFING: {"verdict": "go", "why": "one or two short sentences"}';
    assert.equal(parseBriefing(`${quoted}\n${say({ verdict: 'wait', why: 'a\nb', points: ['x', ''] })}`)?.verdict, 'wait');
    assert.deepEqual(parseBriefing(say({ verdict: 'wait', why: 'a\nb', points: ['x', ''] })), { verdict: 'wait', why: 'a b', points: ['x'] });
    for (const bad of ['', 'go ahead', say({ verdict: 'install', why: 'x' }), say({ verdict: 'go', why: ' ' }), 'BRIEFING: {nope}']) assert.equal(parseBriefing(bad), null, bad);
  });

  it('knows where the releases of the common unlabelled images are', () => {
    assert.equal(githubRepo('nextcloud:35.0.4-apache'), 'nextcloud-releases/server');
    assert.equal(githubRepo('docker.io/library/redis:7-alpine'), 'redis/redis');
    assert.equal(githubRepo('ghcr.io/a/b/c:1'), 'a/b');
    assert.equal(githubRepo('x:1', 'https://github.com/a/b.git'), 'a/b');
    assert.equal(githubRepo('postgres:16'), null);
  });

  it('briefs a protected stack: notes, bugs and masked files go in, the answer is stored, nothing on the stack is touched', async (t) => {
    const r = await rig(t, () => ({ stdout: say({ verdict: 'go', why: 'Nothing here uses what changed.', points: ['Old configs still work.'] }) }), {
      releases: [{ tag_name: 'v2.0.0', body: 'BREAKING: dropped IE' }, { tag_name: 'v2.0.0-rc.1', body: 'RC-TEXT', prerelease: true }, { tag_name: 'v1.25.0', body: 'OLD-TEXT' }],
      issues: [{ title: 'Crash on start', body: 'since 2.0.0' }],
    });
    r.resetCalls();
    const before = r.files();
    const b = await r.brief();
    assert.ok(typeof b === 'object');
    assert.deepEqual([b.verdict, b.why, b.points, b.releases, b.by, b.provider], ['go', 'Nothing here uses what changed.', ['Old configs still work.'], 1, 'owner', 'claude/m']);
    assert.match(r.text(), /dropped IE/);
    assert.match(r.text(), /Crash on start/);
    assert.match(r.text(), /image: nginx:1\.25\.0/);
    assert.doesNotMatch(r.text(), /RC-TEXT|OLD-TEXT|hunter2/);
    assert.ok(Buffer.byteLength(r.text()) < 32_768, 'Codex cuts its instructions there');
    assert.ok(r.urls.every((u) => u.startsWith('https://api.github.com/') && !/vault|hunter2/.test(u)), r.urls.join(' '));
    assert.deepEqual([r.sideEffects(), r.files()], [[], before]);
    assert.equal(r.b.now('vault'), null);
    assert.ok(r.db.listWorkLogs(5).some((l) => l.summary === 'Briefing on web 1.25.0 to 2.0.0: go'));
    assert.equal(r.db.getStack('vault')!.pendingUpdates!.length, 1, 'the update still waits as before');
  });

  it('its token opens no agent route', async (t) => {
    const r = await rig(t, () => ({ stdout: say({ verdict: 'go', why: 'x' }) }));
    await r.brief();
    for (const url of ['/api/agent/context/compose/vault', '/api/agent-rehearsal/context']) {
      const res = await r.built.app.request(url, { headers: { Authorization: `Bearer ${r.asked[0]!.agentToken}` } });
      assert.ok([401, 403].includes(res.status), `${url} ${res.status}`);
    }
  });

  it('says so when there were no notes to read', async (t) => {
    const r = await rig(t, () => ({ stdout: say({ verdict: 'unsure', why: 'No notes.' }) }));
    const b = await r.brief();
    assert.ok(typeof b === 'object');
    assert.match(b.points[0]!, /GitHub did not answer for acme\/web/);
    assert.match(r.text(), /\(not read\)/);
  });

  it('asks the next agent only when the first could not run, and stores a failure in words', async (t) => {
    const r = await rig(t, (_p, n) => (n === 1 ? { ok: false, providerError: true, reason: 'rate limit' } : { stdout: say({ verdict: 'wait', why: 'Bug.' }) }));
    const b = await r.brief();
    assert.ok(typeof b === 'object');
    assert.deepEqual([b.verdict, b.provider, r.asked.length], ['wait', 'codex/m', 2]);
    const q = await rig(t, () => ({ stdout: 'looks fine to me' }));
    const f = await q.brief();
    assert.ok(typeof f === 'object');
    assert.deepEqual([f.verdict, f.why, q.asked.length], ['failed', 'The agent gave no answer Quietus could read.', 1]);
    const x = await rig(t, () => Promise.reject(new Error('boom')));
    const g = await x.brief();
    assert.ok(typeof g === 'object');
    assert.match(g.why, /boom/);
    assert.equal(x.b.now('vault'), null, 'a crash frees the slot');
  });

  it('refuses beside another agent, a second briefing, an update that does not wait and no agent at all', async (t) => {
    const r = await rig(t, () => ({ stdout: say({ verdict: 'go', why: 'x' }) }));
    r.setBusy('A rehearsal is running.');
    assert.equal(await r.brief(), 'A rehearsal is running.');
    r.setBusy(null);
    assert.match(String(await r.brief('db')), /No update of db is waiting/);
    const first = r.b.start('vault', 'web', 'owner');
    assert.match(JSON.stringify(r.b.start('vault', 'web', 'owner')), /A briefing on vault is running/);
    if ('done' in first) await first.done;
    r.db.updateSettings({ providerChain: [] });
    assert.match(String(await r.brief()), /No AI agent is switched on/);
    assert.equal(r.asked.length, 1);
  });

  it('by itself: off by default, only majors, once per version, never a database major, three a day', async (t) => {
    const r = await rig(t, () => ({ ok: false, reason: 'no login' }));
    await r.b.tick();
    assert.equal(r.asked.length, 0, 'off by default');
    r.db.updateSettings({ briefBigUpdates: true });
    r.db.updateStack('plain', { pendingUpdate: pending({ serviceName: 'app', containerName: 'plain-app', newTag: '1.37', semverDiff: 'minor' }) });
    await r.b.tick();
    await r.b.tick();
    assert.equal(r.asked.length, 1, 'a failed one is not tried again every hour');
    for (const v of ['3.0.0', '4.0.0', '5.0.0']) {
      r.db.updateStack('plain', { pendingUpdate: pending({ serviceName: 'app', containerName: 'plain-app', newTag: v }) });
      r.db.updateStack('vault', { pendingUpdate: pending({ newTag: v }) });
      await r.b.tick();
      await r.b.tick();
    }
    assert.equal(r.asked.length, 3);
    await r.b.tick(Date.now() + 25 * 3_600_000);
    assert.equal(r.asked.length, 4, 'the next day it goes on');
    const q = await rig(t, () => ({}));
    q.db.updateSettings({ briefBigUpdates: true });
    q.db.updateStack('vault', { pendingUpdates: [] });
    const pg = { ...q.db.getStack('plain')!.containers[0]!, image: 'postgres:16', currentTag: '16' };
    q.db.upsertDiscoveredContainers([q.db.getStack('vault')!.containers[0]!, pg]);
    q.db.updateStack('plain', { pendingUpdate: pending({ serviceName: 'app', containerName: 'plain-app', currentTag: '16', newTag: '19' }) });
    await q.b.tick();
    assert.equal(q.asked.length, 0);
  });

  it('the route: 202 and running, 400 without a service, 409 when nothing waits, 404 for no stack', async (t) => {
    const r = await rig(t, () => ({}));
    const post = async (stack: string, body: unknown) => (await r.ui('POST', `/api/stacks/${stack}/briefing`, body)).status;
    assert.equal(await post('nope', { serviceName: 'web' }), 404);
    assert.equal(await post('vault', {}), 400);
    assert.equal(await post('plain', { serviceName: 'app' }), 409);
    assert.equal((await r.ui('PATCH', '/api/settings', { briefBigUpdates: 'yes' })).status, 400);
    assert.equal((await r.ui('PATCH', '/api/settings', { briefBigUpdates: true })).status, 200);
  });
});
