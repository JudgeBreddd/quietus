import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { updateChoices } from '../src/client/views/stacks/shared.js';
import type { PendingUpdate, UpdateTier } from '../src/shared/types.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';

/** The stack `plain` (busybox) and the protected one `vault` (nginx), each agent-only with one update waiting. */
async function rig(t: TestContext) {
  const r = await protectedRig(t, { composeConfigValidate: async () => ({ ok: true }), pullImage: async () => 'pulled', serviceShape: async () => new Map(), composeUp: async () => 'up' });
  const waiting = (serviceName: string, containerName: string, currentTag: string, newTag: string, semverDiff: PendingUpdate['semverDiff']): PendingUpdate => ({ serviceName, containerName, currentTag, newTag, semverDiff, watcher: 'wud', detectedAt: new Date().toISOString() });
  r.db.updateStack('plain', { tier: 'agent-only', tags: ['blue-green'], startupGraceSec: 1, pendingUpdate: waiting('app', 'plain-app', '1.36', '1.37', 'minor') });
  r.db.updateStack('vault', { tier: 'agent-only', pendingUpdate: waiting('web', 'vault-web', '1.25.0', '1.25.1', 'patch') });
  r.resetCalls();
  const update = async (name: string, body: object) => {
    const res = await r.ui('POST', `/api/stacks/${name}/update`, body);
    return { status: res.status, body: (await res.json()) as { error?: string; code?: string; queuedAgent?: boolean } };
  };
  return { ...r, update, waiting };
}

describe('0.2.2: Update Now where the policy sends updates to the agent', () => {
  it('agent-only: a plain click goes to the agent, Update Now installs it', async (t) => {
    const r = await rig(t);
    assert.equal((await r.update('plain', {})).body.queuedAgent, true);
    assert.deepEqual(r.sideEffects(), []);
    const now = await r.update('plain', { force: true });
    assert.equal(now.body.queuedAgent, undefined);
    assert.notDeepEqual(r.sideEffects(), [], 'nothing was installed');
  });

  it('a protected stack: sending it to the agent is refused with the reason, and Update Now asks for the name', async (t) => {
    const r = await rig(t);
    const sent = await r.update('vault', {});
    assert.equal(sent.status, 409);
    assert.match(sent.body.error ?? '', /vault is protected.*Use Update Now/);
    assert.equal(r.db.listQueue().length, 0, 'a job was made for it');
    const now = await r.update('vault', { force: true });
    assert.deepEqual([now.status, now.body.code], [409, 'confirm-name']);
    assert.deepEqual(r.sideEffects(), []);
  });

  it("a database's new major is never installed by Update Now", async (t) => {
    const r = await rig(t);
    fs.writeFileSync(r.plainPath, 'services:\n  app:\n    image: postgres:16.2\n');
    r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, makeContainer({ name: 'plain-app', stackName: 'plain', serviceName: 'app', image: 'postgres:16.2', currentTag: '16.2', composeFile: r.plainPath })]);
    r.db.updateStack('plain', { pendingUpdate: r.waiting('app', 'plain-app', '16.2', '17.0', 'major') });
    r.resetCalls();
    const now = await r.update('plain', { force: true });
    assert.equal(now.status, 409);
    assert.match(now.body.error ?? '', /data has to be moved/);
    assert.deepEqual(r.sideEffects(), []);
    assert.equal((await r.update('plain', {})).body.queuedAgent, true, 'the agent may still look at it');
  });

  it('the buttons: agent and now, now alone on a protected stack, none for its database major', async (t) => {
    const r = await rig(t);
    const plain = r.db.getStack('plain')!;
    const vault = r.db.getStack('vault')!;
    const show = (tier: UpdateTier, semverDiff: PendingUpdate['semverDiff'], databaseHold?: PendingUpdate['databaseHold'], stack = plain) => {
      const c = updateChoices({ ...stack, tier }, { semverDiff, ...(databaseHold ? { databaseHold } : {}) });
      return [c.agent && 'agent', c.now && 'now'].filter(Boolean).join('+');
    };
    assert.equal(show('agent-only', 'patch'), 'agent+now');
    assert.equal(show('auto-minor', 'major'), 'agent+now');
    assert.equal(show('auto-all', 'major'), 'now');
    assert.equal(show('auto-all', 'major', 'major'), 'agent');
    assert.equal(show('agent-only', 'patch', undefined, vault), 'now');
    assert.equal(show('agent-only', 'major', 'major', vault), '');
  });
});
