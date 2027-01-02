import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { namesMajor } from '../src/server/database-guard.js';
import { QuietusDB } from '../src/server/db.js';
import { guardStack } from '../src/server/guard.js';
import { recordFloatingChecks } from '../src/server/registry.js';
import { StackUpdater } from '../src/server/updater.js';
import { decideUpdateAction, type NormalizedWatcherEvent, parseWatcherPayload } from '../src/server/watchers.js';
import type { BackupRecord, PendingUpdate, StackRecord, UpdateTier } from '../src/shared/types.js';
import { type WaitFacts, waitOf } from '../src/shared/waits.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

// 0.3.1: a protected app on `auto-minor` installs small updates by itself; everything else `protected` does stays.

const DIGEST = `sha256:${'a'.repeat(64)}`;

/** What a watcher would report: the size comes from the tags, as in real life. */
function event(currentTag: string, newTag: string): NormalizedWatcherEvent {
  return parseWatcherPayload('custom', { container: 'vault', image: 'example/app', currentTag, newTag, digest: DIGEST })!;
}
const vault = (currentTag: string, o: Partial<StackRecord> = {}): StackRecord =>
  makeStack({ name: 'vault', tier: 'auto-minor', tags: ['protected'], containers: [makeContainer({ name: 'vault', image: `example/app:${currentTag}`, currentTag })], ...o });
/** Quietus installs it by itself: the decision and the guard both say so. */
const installs = (s: StackRecord, ev: NormalizedWatcherEvent): boolean =>
  decideUpdateAction(s, ev) === 'auto-update' && guardStack(s, 'auto-update', 'scheduler').ok && guardStack(s, 'auto-update', 'watcher').ok;

describe('0.3.1: which updates a protected app takes by itself', () => {
  const rows: Array<[string, string, string, boolean]> = [
    ['patch', '1.2.3', '1.2.4', true],
    ['minor', '1.2.3', '1.3.0', true],
    ['a rebuild of a full version', '1.2.3', '1.2.3', true],
    ['a rebuild of a bare major', '9', '9', true],
    ['a rebuild of a bare major with a variant', '7-alpine', '7-alpine', true],
    ['major', '1.2.3', '2.0.0', false],
    ['a bare major to the next', '9', '10', false],
    ['latest', 'latest', 'latest', false],
    ['a version to latest', '1.2.3', 'latest', false],
  ];
  for (const [what, from, to, want] of rows) {
    it(`auto-minor, ${what} (${from} -> ${to}): ${want ? 'installs' : 'waits'}`, () => assert.equal(installs(vault(from), event(from, to)), want));
  }
  for (const tier of ['auto-all', 'agent-only', 'unassigned', 'pinned'] satisfies UpdateTier[]) {
    it(`${tier}: a patch waits, as before`, () => assert.equal(installs(vault('1.2.3', { tier }), event('1.2.3', '1.2.4')), false));
  }
  it('on hold, or stopped by its owner: waits', () => {
    assert.equal(installs(vault('1.2.3', { hold: { reason: 'r', since: '' } }), event('1.2.3', '1.2.4')), false);
    assert.equal(installs(vault('1.2.3', { operatorStopped: { vault: '' } }), event('1.2.3', '1.2.4')), false);
  });
  it('an agent, an operator key and the admin cannot ask for it as an automatic update', () => {
    for (const actor of ['agent', 'operator', 'admin'] as const) assert.equal(guardStack(vault('1.2.3'), 'auto-update', actor, 'vault').ok, false, actor);
  });
  it('an update by hand still asks for the name, and an agent still gets nothing', () => {
    assert.deepEqual(guardStack(vault('1.2.3'), 'update', 'admin'), { ok: false, status: 409, reason: 'type the stack name to confirm' });
    for (const action of ['update', 'restart', 'exec', 'file-write'] as const) assert.equal(guardStack(vault('1.2.3'), action, 'agent').ok, false, action);
  });
  it('a sender that leaves out the old version cannot pass a major as a rebuild', () => {
    const ev = event('3.0.0', '3.0.0');
    assert.equal(ev.semverDiff, 'digest', 'what it looks like');
    assert.equal(decideUpdateAction(vault('2.4.0'), ev), 'queue-agent');
  });
  it('namesMajor: a number names its major, a word or a commit hash does not', () => {
    assert.deepEqual(['9', 'v2', '9-alpine', '3.19'].map(namesMajor), [true, true, true, true]);
    assert.deepEqual(['latest', 'pg16', '3f2a1bc', 'stable-9', ''].map(namesMajor), [false, false, false, false, false]);
  });
});

describe('0.3.1: all three ways an update starts follow the same rule', () => {
  const pending = (newTag: string, semverDiff: PendingUpdate['semverDiff']): PendingUpdate => ({
    serviceName: 'web', containerName: 'vault-web', currentTag: '1.25.0', newTag, semverDiff, watcher: 'wud', detectedAt: new Date().toISOString(),
  });
  /** The app with vault on auto-minor; `ran` lists the versions an update was started for. */
  async function rig(t: TestContext) {
    const r = await protectedRig(t);
    r.db.updateStack('vault', { tier: 'auto-minor' });
    r.db.updateSettings({ watcherWebhookSecret: 'hook-secret', watchOnly: false });
    const ran: string[] = [];
    t.mock.method(r.updater, 'executeUpdate', async (_s: StackRecord, _service: string, tag: string) => {
      ran.push(tag);
      return { ok: true, rolledBack: false, backupId: 'b1', message: 'done' };
    });
    return { ...r, ran };
  }
  const settle = () => new Promise((done) => setTimeout(done, 20));

  for (const [newTag, semverDiff, want] of [['1.26.0', 'minor', ['1.26.0']], ['2.0.0', 'major', []]] as const) {
    const says = want.length ? 'installs' : 'stays waiting';
    it(`webhook: ${semverDiff} ${says}`, async (t) => {
      const r = await rig(t);
      const res = await r.built.app.request('/api/webhooks/watcher/wud', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': 'hook-secret' },
        body: JSON.stringify({ name: 'vault-web', image: { name: 'nginx', tag: { value: '1.25.0' } }, result: { tag: newTag } }),
      });
      assert.equal(res.status, 200);
      await settle();
      assert.deepEqual(r.ran, want);
      assert.equal(r.db.getStack('vault')?.pendingUpdate?.newTag, newTag);
    });
    it(`WUD sync: ${semverDiff} ${says}`, async (t) => {
      const r = await rig(t);
      t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([{ name: 'vault-web', image: { name: 'nginx', tag: { value: '1.25.0' } }, result: { tag: newTag }, updateAvailable: true }])));
      const out = await r.built.syncWudFromApi('http://wud.test:3000');
      assert.equal(out.newlyDetected, 1);
      await settle();
      assert.deepEqual(r.ran, want);
    });
    it(`night window: ${semverDiff} ${says}, and nothing runs outside the window`, async (t) => {
      const r = await rig(t);
      r.db.updateStack('vault', { tags: ['protected', 'window:02-05'], pendingUpdate: pending(newTag, semverDiff) });
      await r.updater.runDueWindowedUpdates(undefined, new Date(2027, 0, 2, 12, 0));
      assert.deepEqual(r.ran, [], 'noon');
      await r.updater.runDueWindowedUpdates(undefined, new Date(2027, 0, 2, 3, 0));
      assert.deepEqual(r.ran, want, '03:00');
      assert.equal(r.db.listQueue(50).filter((q) => q.status !== 'cancelled').length, 0, 'no agent job waits or runs');
    });
  }

  it('the registry check asks for no agent on a rebuild of a numbered tag, and still does for latest', (t) => {
    const db = new QuietusDB(path.join(tmpDir(t, 'q-pm-'), 'q.db'));
    for (const [name, tag] of [['nine', '9'], ['last', 'latest']] as const) {
      db.upsertDiscoveredContainers([makeContainer({ name, image: `valkey/valkey:${tag}`, currentTag: tag })]);
      db.updateStack(name, { tier: 'auto-minor' });
    }
    const row = (name: string, tag: string) => ({ stackName: name, serviceName: name, containerName: name, image: `valkey/valkey:${tag}`, tag, state: 'floating-behind' as const, remoteDigest: DIGEST });
    recordFloatingChecks(db, [row('nine', '9'), row('last', 'latest')], new Set());
    assert.deepEqual(db.listQueue(50).map((q) => q.stackName), ['last']);
    assert.equal(db.getStack('nine')?.pendingUpdate?.newTag, '9', 'the update itself is stored for the next round');
  });
});

describe('0.3.1: what an unattended update of a protected app must have', () => {
  /** A real updater over a fake Docker. `backup`: what createBackup gives; `healthy`: does the new version come up. */
  function setup(t: TestContext, o: { backup: boolean; healthy: boolean; tags?: string[] }) {
    const dir = tmpDir(t, 'q-pm-');
    const stacksDir = path.join(dir, 'stacks');
    const composePath = createStackOnDisk(stacksDir, 'vault', 'services:\n  web:\n    image: nginx:1.25.0\n');
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.updateSettings({ watchOnly: false });
    const box = makeContainer({ name: 'vault', serviceName: 'web', image: 'nginx:1.25.0', currentTag: '1.25.0', composeFile: composePath, startedAt: new Date().toISOString() });
    db.upsertDiscoveredContainers([box]);
    db.updateStack('vault', {
      tier: 'auto-minor', tags: o.tags ?? ['protected'], startupGraceSec: 1,
      pendingUpdate: { serviceName: 'web', containerName: 'vault', currentTag: '1.25.0', newTag: '1.26.0', semverDiff: 'minor', watcher: 'wud', detectedAt: new Date().toISOString() },
    });
    const order: string[] = [];
    const compose = () => fs.readFileSync(composePath, 'utf8');
    const docker: UnlockedFakeDocker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      serviceShape: async () => new Map(),
      imageId: async () => null,
      pullImage: async () => 'pulled',
      tagImage: async () => undefined,
      inspectContainer: async () => ({}) as never,
      getContainerLogs: async () => '',
      containerLifecycle: async (_n, action) => (order.push(action), 'ok'),
      composeUp: async () => (order.push(`up ${/nginx:(\S+)/.exec(compose())?.[1]}`), 'up'),
      listContainers: async () => [{ ...box, health: o.healthy || compose().includes('1.25.0') ? 'healthy' : 'unhealthy' }],
    } as ConstructorParameters<typeof UnlockedFakeDocker>[0]);
    const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
    t.mock.method(backups, 'createBackup', async (s: StackRecord, fromTag: string): Promise<BackupRecord | null> => {
      order.push('backup');
      if (!o.backup) return null;
      const b: BackupRecord = { id: 'b1', stackName: s.name, driver: 'none', backend: 'zstd', fromTag, location: path.join(dir, 'b1'), sizeBytes: 0, createdAt: new Date().toISOString(), verified: false };
      db.addBackup(b);
      return b;
    });
    t.mock.method(backups, 'restoreBackup', async () => (order.push('restore'), []));
    const updater = new StackUpdater(db, docker, backups, stacksDir);
    const alerts: string[] = [];
    updater.escalate = async (p) => void alerts.push(p.reason);
    return { db, updater, order, alerts, compose };
  }

  it('the backup comes before the new version starts', async (t) => {
    const r = setup(t, { backup: true, healthy: true });
    assert.equal(await r.updater.runDueWindowedUpdates(), 1);
    assert.ok(r.order.indexOf('backup') >= 0 && r.order.indexOf('backup') < r.order.indexOf('up 1.26.0'), r.order.join(', '));
    assert.match(r.compose(), /nginx:1\.26\.0/);
    assert.deepEqual(r.alerts, []);
  });

  it('no backup: nothing starts, the file is as it was, one alert', async (t) => {
    const r = setup(t, { backup: false, healthy: true });
    await r.updater.runDueWindowedUpdates();
    assert.ok(!r.order.some((x) => x.startsWith('up')), r.order.join(', '));
    assert.match(r.compose(), /nginx:1\.25\.0/);
    assert.equal(r.alerts.length, 1);
    assert.match(r.alerts[0]!, /no backup of it was made/);
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.alerts.length, 1, 'said once, and not tried again');
  });

  it('an unprotected app with no data still updates without a backup', async (t) => {
    const r = setup(t, { backup: false, healthy: true, tags: [] });
    await r.updater.runDueWindowedUpdates();
    assert.match(r.compose(), /nginx:1\.26\.0/);
  });

  it('a version that does not come up: the old one is back, the owner is told once, and no agent is asked', async (t) => {
    const r = setup(t, { backup: true, healthy: false });
    await r.updater.runDueWindowedUpdates();
    assert.match(r.compose(), /nginx:1\.25\.0/);
    const tried = r.order.indexOf('up 1.26.0');
    assert.ok(tried >= 0 && r.order.indexOf('restore') > tried && r.order.indexOf('up 1.25.0') > tried, r.order.join(', '));
    assert.equal(r.alerts.length, 1);
    assert.match(r.alerts[0]!, /update of web to 1\.26\.0 failed/);
    assert.equal(r.db.listWorkLogs(50).filter((l) => l.outcome === 'error' && /update of web to 1\.26\.0 failed/.test(l.summary)).length, 1, 'on the page too');
    assert.deepEqual(r.db.listQueue(50), []);
    await r.updater.runDueWindowedUpdates();
    assert.equal(r.order.filter((x) => x === 'up 1.26.0').length, 1, 'the same version is not tried twice');
  });
});

describe('0.3.1: who may choose that a protected app updates by itself, and what the page says', () => {
  it('an operator key cannot change the tier of a protected app; the admin can; an unprotected app is as before', async (t) => {
    const r = await protectedRig(t);
    const no = await r.operator('PATCH', '/api/v1/stacks/vault', { tier: 'auto-minor' });
    assert.equal(no.status, 403);
    assert.equal(r.db.getStack('vault')?.tier, 'unassigned');
    assert.equal(r.refusals().length, 1);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/plain', { tier: 'auto-minor' })).status, 200);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { tier: 'auto-minor' })).status, 200);
    assert.equal(r.db.getStack('vault')?.tier, 'auto-minor');
  });

  it('the page says why, and nothing for a small update that is due', () => {
    const say = (s: StackRecord, semverDiff: PendingUpdate['semverDiff'], decision: WaitFacts['decision'], closedWindow: string | null = null) => {
      const p: PendingUpdate = { serviceName: 'vault', containerName: 'vault', currentTag: '1.2.3', newTag: '1.3.0', semverDiff, watcher: 'wud', detectedAt: '2027-01-01T00:00:00Z' };
      const w = waitOf(s, p, { now: Date.parse('2027-01-02T12:00:00Z'), watchOnly: false, isMove: false, movesOff: null, moving: false, move: null, decision, closedWindow, backupNot: null, link: null, agents: true });
      return w && `${w.why} ${w.ends}`;
    };
    assert.equal(say(vault('1.2.3'), 'minor', 'auto-update'), null);
    assert.match(say(vault('1.2.3'), 'minor', 'auto-update', '02-05')!, /update window \(02-05\)/);
    assert.match(say(vault('1.2.3'), 'major', 'queue-agent')!, /big step, and the app is protected.*type its name/);
    assert.match(say(vault('1.2.3'), 'unknown', 'queue-agent')!, /Nothing says how big.*type its name/);
    assert.match(say(vault('1.2.3', { tier: 'auto-all' }), 'minor', 'auto-update')!, /only when you say so/);
  });
});
