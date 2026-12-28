import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { OperationLockManager } from '../src/server/locks.js';
import { type FloatingCheck, imageFloats, isFloatingTag, recordFloatingChecks } from '../src/server/registry.js';
import { StackUpdater } from '../src/server/updater.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/**
 * C03: a pending update from Quietus's own registry check (watcher 'registry') carries the remote digest and is applied
 * by repo@digest through the pin path (the local tag never moves, so a rollback starts the old image again). One with
 * no digest is never applied, on any tier and from any caller: updating would pull by tag, which moves the local tag.
 */
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;

function registryPending(digest?: string, tag = 'latest', serviceName = 'app'): NonNullable<StackRecord['pendingUpdate']> {
  return {
    serviceName,
    containerName: `plain-${serviceName}`,
    currentTag: tag,
    newTag: tag,
    semverDiff: 'unknown',
    watcher: 'registry',
    detectedAt: new Date().toISOString(),
    ...(digest ? { digest } : {}),
  };
}

/**
 * The plain stack on busybox:latest (a floating tag), with a registry pending update for latest: with `digest`, the
 * remote digest the check read; without, none (held). `upFails`: the first composeUp (the update's) throws after the
 * recreate started, so the rollback runs. Every pull and the compose image each composeUp saw are recorded.
 */
async function rig(t: Parameters<typeof protectedRig>[0], tier: StackRecord['tier'] = 'auto-all', digest?: string, opts: { upFails?: boolean; image?: string; down?: boolean; watcher?: 'wud' } = {}) {
  const image = opts.image ?? 'busybox:latest';
  let app: ContainerRecord | undefined;
  const pulled: string[] = [];
  const upImages: string[] = [];
  const r = await protectedRig(t, {
    composeConfigValidate: async () => ({ ok: true }),
    pullImage: async (ref: string) => {
      pulled.push(ref);
      return 'pulled';
    },
    serviceShape: async () => new Map(),
    listContainers: async () => (app ? [app] : []),
    imageRepoDigests: async () => [`busybox@sha256:${'1'.repeat(64)}`],
    composeUp: async () => {
      upImages.push(/image: (\S+)/.exec(fs.readFileSync(r.plainPath, 'utf8'))?.[1] ?? '');
      if (opts.upFails && upImages.length === 1) throw new Error('the new image would not start');
      return 'up';
    },
  });
  fs.writeFileSync(r.plainPath, `services:\n  app:\n    image: ${image}\n`);
  // currentTag has any @sha256 stripped, as DockerClient.listContainers gives it.
  app = makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image, currentTag: /^[^@]*:([^@:/]+)(@|$)/.exec(image)?.[1] ?? 'latest', composeFile: r.plainPath });
  // `down`: the stack has no container in the database (it is stopped); Docker lists the app again after the up.
  r.db.upsertDiscoveredContainers(opts.down ? r.db.getStack('vault')!.containers : [...r.db.getStack('vault')!.containers, app]);
  const tag = /^[^@]*:([^@:/]+)(@|$)/.exec(image)?.[1] ?? 'latest';
  // blue-green: no pre-update backup (this stack has no data); startupGraceSec 1: one health look.
  r.db.updateStack('plain', { tier, tags: ['blue-green'], startupGraceSec: 1, pendingUpdate: { ...registryPending(digest, tag), ...(opts.watcher ? { watcher: opts.watcher } : {}) } });
  const locks = new OperationLockManager();
  const updater = new StackUpdater(r.db, r.docker, new BackupManager(r.db, r.docker, path.join(r.dir, 'backups')), r.stacksDir, undefined, locks);
  r.resetCalls();
  const untouched = () => {
    const s = r.db.getStack('plain')!;
    assert.deepEqual(r.sideEffects(), [], 'a Docker call that changes something');
    assert.deepEqual(s.failedUpdates ?? [], [], 'an update was started (its record was written)');
    assert.equal(s.pendingUpdate?.watcher, 'registry', 'the pending update was dropped');
    assert.equal(r.db.listBackups('plain').length, 0, 'a pre-update backup was taken');
  };
  return { ...r, updater, untouched, pulled, upImages };
}

describe('C03: a registry pending update with the remote digest is applied by digest', () => {
  const pinned = `busybox:latest@${D2}`;

  it('executeUpdate applies it through the pin path: pulls repo@digest only, the compose file is pinned', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', D2);
    assert.equal(res.held, undefined, res.message);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`], 'pulled by tag: the local tag would move');
    assert.deepEqual(r.upImages, [pinned]);
    assert.match(fs.readFileSync(r.plainPath, 'utf8'), new RegExp(`image: busybox:latest@${D2}`));
  });

  it('the window scheduler on an auto-all stack runs it once and the pending update is gone', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    assert.equal(await r.updater.runDueWindowedUpdates(), 1);
    assert.equal(r.db.getStack('plain')!.pendingUpdate ?? null, null, 'the pending update is still there');
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.upImages, [pinned]);
    assert.equal(await r.updater.runDueWindowedUpdates(), 0, 'a second tick ran it again');
  });

  it("the owner's Update click applies it by digest too (200)", async (t) => {
    const r = await rig(t, 'auto-all', D2);
    const res = await r.ui('POST', '/api/stacks/plain/update', {});
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
  });

  it("R13: on auto-minor (unclassified goes to the agent) the owner's click still applies it by digest, no agent job", async (t) => {
    const r = await rig(t, 'auto-minor', D2);
    const res = await r.ui('POST', '/api/stacks/plain/update', {});
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.db.listQueue(10), [], 'the click was handed to the agent');
  });

  it('a failed update rolls back to the old image: compose file restored, never a tag pull, the rollback up runs unpinned', async (t) => {
    const r = await rig(t, 'auto-all', D2, { upFails: true });
    const before = r.files();
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', D2);
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true, res.message);
    // The local busybox:latest never moved (only busybox@D2 was pulled), so the rollback's up starts the old image ID.
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.upImages, [pinned, 'busybox:latest']);
    assert.equal(r.files(), before, 'the compose file was not restored (or a .bak was left)');
  });

  it('(d) a second update of a service Quietus already pinned rewrites the pin to latest@new, never latest@old@new', async (t) => {
    const r = await rig(t, 'auto-all', D2, { image: `busybox:latest@${D1}` });
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', D2);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.upImages, [pinned]);
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), `services:\n  app:\n    image: ${pinned}\n`);
  });

  it('(d) its failed second update rolls back to latest@old byte-identical', async (t) => {
    const r = await rig(t, 'auto-all', D2, { upFails: true, image: `busybox:latest@${D1}` });
    const before = r.files();
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', D2);
    assert.equal(res.rolledBack, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.upImages, [pinned, `busybox:latest@${D1}`]);
    assert.equal(r.files(), before);
    assert.match(fs.readFileSync(r.plainPath, 'utf8'), new RegExp(`image: busybox:latest@${D1}\n`));
  });

  // A same-tag digest on a version tag comes from a watcher (WUD, a webhook): the registry check never makes one for a
  // tag that does not float, unless the owner took it off the list after the check (merge P3-2: that one pins).
  it('review 1: a same-tag update with a watcher digest on a version tag (busybox:1.25) writes no pin and pulls by tag', async (t) => {
    const r = await rig(t, 'auto-all', D2, { image: 'busybox:1.25', watcher: 'wud' });
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', '1.25', D2);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, ['busybox:1.25']);
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), 'services:\n  app:\n    image: busybox:1.25\n');
  });

  it('review 1 invariant: whatever ref executeUpdate pins for a watcher digest, imageFloats(ref) is true; latest still pins', async (t) => {
    for (const tag of ['latest', 'stable', '15', '15-alpine', '1.25', 'v2', '2.4.1']) {
      const r = await rig(t, 'auto-all', D2, { image: `busybox:${tag}`, watcher: 'wud' });
      const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', tag, D2);
      assert.equal(res.ok, true, `${tag}: ${res.message}`);
      const written = /image: (\S+)/.exec(fs.readFileSync(r.plainPath, 'utf8'))?.[1] ?? '';
      if (written.includes('@')) assert.equal(imageFloats(written, r.db.getSettings().floatingTags), true, `${tag}: pinned ${written}, which reads as never checked again`);
      if (tag === 'latest') assert.equal(written, pinned);
    }
  });

  it('review 4: a webhook for latest with no digest takes the registry pending digest: not held, applies it', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest');
    assert.equal(res.held, undefined, res.message);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.deepEqual(r.upImages, [pinned]);
  });

  it('review 5: an update of a service with no container is refused in plain words; nothing is borrowed or touched', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    const before = r.files();
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'ghost', 'latest', D2);
    assert.equal(res.ok, false);
    assert.match(res.message, /ghost.*no container/);
    assert.deepEqual(r.pulled, []);
    assert.deepEqual(r.upImages, []);
    assert.equal(r.files(), before);
  });

  it('review 2 A: a stack that is down (no container) with a registry pending latest@D2 pulls busybox@D2 only and pins the file', async (t) => {
    const r = await rig(t, 'auto-all', D2, { down: true });
    assert.equal(r.db.getStack('plain')!.containers.length, 0);
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', D2);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`], 'pulled by tag: the local tag moved, a rollback would restart the new image');
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), `services:\n  app:\n    image: ${pinned}\n`);
  });

  it('review 2 A: the same stack down on a version tag (busybox:1.25) pulls by tag, no pin', async (t) => {
    const r = await rig(t, 'auto-all', D2, { down: true, image: 'busybox:1.25', watcher: 'wud' });
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', '1.25', D2);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, ['busybox:1.25']);
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), 'services:\n  app:\n    image: busybox:1.25\n');
  });

  it("review 2 A: the owner's click on that stopped stack applies it by digest too", async (t) => {
    const r = await rig(t, 'auto-all', D2, { down: true });
    const res = await r.ui('POST', '/api/stacks/plain/update', {});
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(r.pulled, [`busybox@${D2}`]);
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), `services:\n  app:\n    image: ${pinned}\n`);
  });

  it("review 2 B: a watcher's pending update for a service with no container is held: one tick queues nothing, a second does not rerun it", async (t) => {
    const r = await rig(t, 'auto-all', D2);
    r.db.updateStack('plain', { pendingUpdates: [{ ...registryPending(D2, 'latest', 'ghost'), watcher: 'wud' }] }); // R14: the ghost's is the only one
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    assert.deepEqual(r.db.listQueue(), [], 'a health-fix item was queued');
    const s = r.db.getStack('plain')!;
    assert.deepEqual(s.failedUpdates ?? [], []);
    assert.match(s.pendingUpdate?.recipeHold?.reason ?? '', /ghost.*no container/, 'the reason is not on the row');
    assert.equal(await r.updater.runDueWindowedUpdates(), 0, 'the second tick ran it');
    assert.deepEqual(r.db.listQueue(), []);
    assert.deepEqual(r.pulled, []);
  });

  it('merge P2-1: a registry pending update for a service that no longer exists is cleared after one tick; the next check records the other service', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    r.db.updateStack('plain', { pendingUpdates: [registryPending(D2, 'latest', 'ghost')] }); // R14: the ghost's is the only one
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    assert.equal(r.db.getStack('plain')!.pendingUpdate ?? null, null, 'the ghost row is still there (it would block every other registry update)');
    assert.deepEqual(r.db.listQueue(), []);
    assert.equal(r.db.listWorkLogs().filter((w) => /ghost/.test(w.summary)).length, 1, 'one work-log note');
    const behind: FloatingCheck = { stackName: 'plain', serviceName: 'app', containerName: 'plain-app', image: 'busybox:latest', tag: 'latest', state: 'floating-behind', runningDigest: D1, remoteDigest: D2 };
    recordFloatingChecks(r.db, [behind], new Set());
    const p = r.db.getStack('plain')!.pendingUpdate;
    assert.deepEqual([p?.serviceName, p?.watcher, p?.digest], ['app', 'registry', D2]);
  });

  it('merge P3-1: the registry check clears a stale "no container" reason once it sees that container again', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    r.db.updateStack('plain', { pendingUpdate: { ...registryPending(D2), watcher: 'wud' } });
    const down = { ...r.db.getStack('plain')!, containers: [makeContainer({ name: 'plain-other', stackName: 'plain', serviceName: 'other' })] };
    assert.ok((await r.updater.executeUpdate(down, 'app', 'latest', D2)).held);
    assert.match(r.db.getStack('plain')!.pendingUpdate?.recipeHold?.reason ?? '', /no container/);
    const current: FloatingCheck = { stackName: 'plain', serviceName: 'app', containerName: 'plain-app', image: 'busybox:latest', tag: 'latest', state: 'floating-current', runningDigest: D2, remoteDigest: D2 };
    recordFloatingChecks(r.db, [current], new Set());
    const p = r.db.getStack('plain')!.pendingUpdate;
    assert.equal(p?.watcher, 'wud', "the watcher's row was dropped");
    assert.equal(p?.recipeHold, undefined, 'the stale reason is still on the row');
  });

  it('merge P3-2: a registry pending digest for the same tag pins even when the owner took the tag off the floating list', async (t) => {
    const r = await rig(t, 'auto-all', D2, { image: 'busybox:prod1' });
    assert.equal(isFloatingTag('prod1', r.db.getSettings().floatingTags), false, 'prod1 must float only by the list');
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'prod1', D2);
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(r.pulled, [`busybox@${D2}`], 'pulled by tag: the local tag moved');
    assert.equal(fs.readFileSync(r.plainPath, 'utf8'), `services:\n  app:\n    image: busybox:prod1@${D2}\n`);
  });

  it('review 8: a malformed watcher digest is refused with a readable reason, nothing pulled', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    const before = r.files();
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', 'sha256:app');
    assert.equal(res.ok, false);
    assert.match(res.message, /"sha256:app" is not an image digest/);
    assert.deepEqual(r.pulled, []);
    assert.equal(r.files(), before);
  });

  it('the client reads no hold reason on it; the same update with no digest carries one', async (t) => {
    const r = await rig(t, 'auto-all', D2);
    assert.equal(r.db.getStack('plain')!.pendingUpdate?.heldReason, undefined);
    r.db.updateStack('plain', { pendingUpdate: registryPending() });
    assert.match(r.db.getStack('plain')!.pendingUpdate?.heldReason ?? '', /no digest/);
  });
});

describe('C03: a registry pending update with no digest is never applied', () => {
  it('the window scheduler on an auto-all stack (no window tag), two ticks: nothing runs', async (t) => {
    const r = await rig(t, 'auto-all');
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    assert.equal(await r.updater.runDueWindowedUpdates(), 0);
    r.untouched();
  });

  for (const tier of ['auto-minor', 'agent-only', 'pinned', 'unassigned'] as const) {
    it(`the window scheduler on a ${tier} stack: nothing runs`, async (t) => {
      const r = await rig(t, tier);
      assert.equal(await r.updater.runDueWindowedUpdates(), 0);
      r.untouched();
    });
  }

  it('executeUpdate itself refuses it for an automatic caller (webhook, WUD sync, scheduler), with the plain reason', async (t) => {
    const r = await rig(t);
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', 'latest', undefined);
    assert.equal(res.ok, false);
    assert.match(res.held ?? '', /floating tag latest/);
    assert.match(res.held ?? '', /no digest/);
    assert.match(res.held ?? '', /pull by tag/);
    r.untouched();
  });

  it("the owner's Update click is held too (409, the reason)", async (t) => {
    const r = await rig(t);
    for (const body of [{}, { serviceName: 'app', newTag: 'latest' }]) {
      const res = await r.ui('POST', '/api/stacks/plain/update', body);
      assert.equal(res.status, 409);
      const out = (await res.json()) as { error: string; held?: boolean };
      assert.equal(out.held, true);
      assert.match(out.error, /floating tag latest/);
    }
    r.untouched();
  });

  it('boot catch-up (reportInterruptedUpdates) queues and applies nothing for it', async (t) => {
    const r = await rig(t);
    assert.equal(r.updater.reportInterruptedUpdates(), 0);
    assert.equal(r.db.listQueue().filter((q) => q.stackName === 'plain').length, 0);
    r.untouched();
  });

  it('a click on another tag of the same service is not held by it', async (t) => {
    const r = await rig(t);
    // It runs the update (which this fake Docker may fail): only the hold matters here.
    const res = await r.updater.executeUpdate(r.db.getStack('plain')!, 'app', '1.37', undefined, { clicked: true }).catch((e: Error) => ({ held: undefined, message: e.message }));
    assert.equal(res.held, undefined);
    assert.ok(r.docker.called().includes('pullImage') || r.docker.called().includes('composeUp') || res.message, 'the update was not attempted');
  });

  it('a WUD pending update for latest on a windowed auto-all stack still runs after a registry check of the same tag', async (t) => {
    const r = await rig(t, 'auto-all');
    const now = new Date(2026, 0, 1, 3, 0);
    r.db.updateStack('plain', { tags: ['window:2-4'], pendingUpdate: { ...registryPending(), watcher: 'wud' } });
    const check: FloatingCheck = {
      stackName: 'plain',
      serviceName: 'app',
      containerName: 'plain-app',
      image: 'busybox:latest',
      tag: 'latest',
      state: 'floating-behind',
      runningDigest: `sha256:${'1'.repeat(64)}`,
      remoteDigest: `sha256:${'3'.repeat(64)}`,
    };
    recordFloatingChecks(r.db, [check], new Set());
    assert.equal(r.db.getStack('plain')!.pendingUpdate?.watcher, 'wud', "the registry check took over the watcher's pending update");
    assert.equal(await r.updater.runDueWindowedUpdates(undefined, now), 1, 'the windowed WUD update did not run');
  });

  it('every pending update the client reads carries the hold sentence when it is a registry one', async (t) => {
    const r = await rig(t);
    const read = async () => {
      const res = await r.ui('GET', '/api/stacks');
      const out = (await res.json()) as { stacks: StackRecord[] };
      return out.stacks.find((s) => s.name === 'plain')!.pendingUpdate;
    };
    const p = await read();
    assert.match(p?.heldReason ?? '', /floating tag latest.*no digest.*pull by tag/);
    assert.match(r.db.getStack('plain')!.pendingUpdate?.heldReason ?? '', /pull by tag/);
    r.db.updateStack('plain', { pendingUpdate: { ...registryPending(), watcher: 'wud' } });
    assert.equal((await read())?.heldReason, undefined);
  });

  it('the agent API takes a plain tag only for compose.edit: no host, port or path can ride in on it', async (t) => {
    const r = await rig(t);
    r.db.updateStack('plain', { apiTier: 'L3' });
    Reflect.set(r.worker, 'activeToken', { token: 'agent-tok', stackName: 'plain', queueId: 'q1' });
    const before = r.files();
    for (const newTag of ['80/x', 'latest/../x', '1:2', `x@sha256:${'z'.repeat(64)}`, '-x', 'a b']) {
      const res = await r.agent({ stack: 'plain', action: 'compose.edit', params: { service: 'app', newTag } });
      assert.equal(res.status, 400, newTag);
      assert.match(((await res.json()) as { error: string }).error, /plain image tag/, newTag);
    }
    assert.equal(r.files(), before);
    for (const newTag of ['1.37', 'latest', `1.37@${D2}`]) {
      const res = await r.agent({ stack: 'plain', action: 'compose.edit', params: { service: 'app', newTag } });
      // Past the tag check (what the fake Docker then answers does not matter here).
      assert.doesNotMatch(await res.text(), /plain image tag/, newTag);
    }
  });

  it('every caller that turns a pending update into an update goes through executeUpdate (enumerated)', () => {
    // A new caller fails this until it is added here with its own test above: executeUpdate is the one choke point.
    // Every source file under src, any spelling of a reference (a call, `['executeUpdate']`, a bound alias); comments
    // are left out so a note that names it does not count.
    const code = (file: string) =>
      fs
        .readFileSync(file, 'utf8')
        .replace(/^\s*\/\*[\s\S]*?\*\//gm, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\s\/\/.*$/gm, '');
    const calls: Record<string, number> = {};
    const applies: Record<string, number> = {};
    for (const rel of fs.readdirSync('src', { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(rel)) continue;
      const src = code(path.join('src', rel));
      const n = (src.match(/executeUpdate\b/g) ?? []).length;
      if (n) calls[rel] = n;
      const a = (src.match(/applyUpdate\b/g) ?? []).length;
      if (a) applies[rel] = a;
    }
    // app.ts: the watcher webhook, the WUD API sync, the owner's Update click, the switch from a floating tag to
    // the version tag of the same image (version-tag.test.ts); updater.ts: its definition and the
    // window scheduler; agent-api.ts: stack.update, the waiting update only (v021-stack-tools.test.ts).
    assert.deepEqual(calls, { [path.join('server', 'agent-api.ts')]: 1, [path.join('server', 'app.ts')]: 4, [path.join('server', 'updater.ts')]: 2 });
    // applyUpdate (the pull and recreate): its definition, the call in executeUpdate, and C04's ladder, which only
    // executeUpdate calls (after the digest rule above), so the choke point stays one.
    assert.deepEqual(applies, { [path.join('server', 'updater.ts')]: 3 });
    assert.equal((code(path.join('src', 'server', 'updater.ts')).match(/this\.ladder\(/g) ?? []).length, 1, 'the ladder is called from executeUpdate only');
  });
});
