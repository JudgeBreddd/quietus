import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ComposeNotStartedError, composePlan } from '../src/server/compose-args.js';
import { createStackOnDisk, resolveStackComposePath } from '../src/server/compose.js';
import { reportForeignOverrides } from '../src/server/guard.js';
import { CREDENTIAL_MAX_BYTES, copyCredentials } from '../src/server/sandbox.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

// C02 fix round: the review's P1s, P2s and P3s, each by assertion.

describe('P1-1: tags must be a list of plain strings, for every stack', () => {
  it('PATCH with tags "x", null, {} or a list with a non-string is 400, and vault stays protected', async (t) => {
    const r = await protectedRig(t);
    for (const tags of ['x', null, {}, ['ok', 5], ['protected', '']]) {
      for (const stack of ['vault', 'plain']) {
        const res = await r.ui('PATCH', `/api/stacks/${stack}`, { tags }, { 'X-Confirm-Name': stack });
        assert.equal(res.status, 400, `${stack} tags ${JSON.stringify(tags)}`);
      }
      assert.equal((await r.operator('PATCH', '/api/v1/stacks/plain', { tags })).status, 400, `operator tags ${JSON.stringify(tags)}`);
    }
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
    assert.deepEqual(r.db.getStack('plain')?.tags, []);
  });

  it('db.updateStack itself refuses bad tags and an unchecked removal of protected (the one choke point)', async (t) => {
    const r = await protectedRig(t);
    assert.throws(() => r.db.updateStack('plain', JSON.parse('{"tags":"x"}')), /tags/);
    assert.throws(() => r.db.updateStack('vault', { tags: [] }), /protected/);
    assert.throws(() => r.db.updateStack('vault', { customBackupCmd: 'sh -c id' }), /protected/);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
    assert.equal(r.db.getStack('vault')?.customBackupCmd ?? null, null);
  });
});

describe('P1-3: the backup and restore commands of a protected stack', () => {
  for (const field of ['customBackupCmd', 'customRestoreCmd', 'backupDriver', 'composeOverride'] as const) {
    it(`${field}: admin needs the typed name, the operator is refused, and nothing is stored on a refusal`, async (t) => {
      const r = await protectedRig(t);
      const value = field === 'backupDriver' ? 'custom' : field === 'composeOverride' ? 'vault/docker-compose.yml' : 'sh -c id';
      const before = r.db.getStack('vault')?.[field] ?? null;
      assert.equal((await r.ui('PATCH', '/api/stacks/vault', { [field]: value })).status, 409);
      assert.equal((await r.operator('PATCH', '/api/v1/stacks/vault', { [field]: value })).status, 403);
      assert.equal(r.db.getStack('vault')?.[field] ?? null, before, 'unchanged after the refusals');
      assert.equal((await r.ui('PATCH', '/api/stacks/vault', { [field]: value }, { 'X-Confirm-Name': 'vault' })).status, 200);
      assert.equal(r.db.getStack('vault')?.[field], value);
    });
  }

  it('the same value again is not a change and needs no name', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('PATCH', '/api/stacks/vault', { tags: ['protected'], runbook: 'read me' })).status, 200);
    assert.equal(r.db.getStack('vault')?.runbook, 'read me');
  });

  it('config import keeps the guarded fields of a protected stack and validates tags', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'vault', customBackupCmd: 'sh -c id', backupDriver: 'custom', tags: ['protected'] }] });
    assert.equal(res.status, 200);
    assert.equal(r.db.getStack('vault')?.customBackupCmd ?? null, null);
    assert.notEqual(r.db.getStack('vault')?.backupDriver, 'custom');
    assert.equal((await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', tags: 'x' }] })).status, 400);
    assert.deepEqual(r.db.getStack('plain')?.tags, []);
  });
});

describe('P1-2: a stack can only act on itself', () => {
  it('composeOverride outside the stack\'s own folder is 400, for an unprotected stack too', async (t) => {
    const r = await protectedRig(t);
    for (const bad of ['vault/docker-compose.yml', r.composePath, '../outside.yml', path.join(r.stacksDir, 'plain', '..', 'vault', 'docker-compose.yml')]) {
      assert.equal((await r.ui('PATCH', '/api/stacks/plain', { composeOverride: bad })).status, 400, bad);
      assert.equal((await r.operator('PATCH', '/api/v1/stacks/plain', { composeOverride: bad })).status, 400, `operator ${bad}`);
    }
    assert.equal(r.db.getStack('plain')?.composeOverride ?? null, null);
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { composeOverride: 'plain/docker-compose.yml' })).status, 200);
  });

  it('a stored override into another stack\'s folder is ignored: plain down runs on plain\'s own file', async (t) => {
    const targets: Array<{ composeFile?: string | null }> = [];
    const r = await protectedRig(t, {
      composeDown: async (target) => {
        targets.push(target);
        return 'down';
      },
    });
    r.db.updateStack('plain', { composeOverride: 'vault/docker-compose.yml' }); // as an older Quietus could have stored it
    assert.equal(resolveStackComposePath(r.stacksDir, 'plain', null, 'vault/docker-compose.yml'), r.plainPath);
    assert.equal((await r.ui('POST', '/api/stacks/plain/lifecycle/down')).status, 200);
    assert.equal(targets[0]?.composeFile, r.plainPath);
  });

  it('a stored foreign override is reported at boot and kept, not silently dropped', async (t) => {
    const r = await protectedRig(t);
    r.db.updateStack('plain', { composeOverride: 'vault/docker-compose.yml' });
    assert.deepEqual(reportForeignOverrides(r.db, r.stacksDir), ['plain']);
    assert.ok(r.db.listWorkLogs(20).some((l) => l.stackName === 'plain' && /override/i.test(l.summary)), 'a work-log line says so');
    assert.equal(r.db.getStack('plain')?.composeOverride, 'vault/docker-compose.yml');
  });

  it('composePlan refuses a project dir or project name of another known stack, whatever projectFrom is', (t) => {
    const stacksDir = path.join(tmpDir(t, 'quietus-plan-'), 'stacks');
    const vault = createStackOnDisk(stacksDir, 'vault', 'services:\n  web:\n    image: nginx\n');
    const plain = createStackOnDisk(stacksDir, 'plain', 'services:\n  app:\n    image: busybox\n');
    fs.writeFileSync(plain, 'name: vault\nservices:\n  app:\n    image: busybox\n'); // edited after create
    const refused = (fn: () => unknown) => assert.throws(fn, ComposeNotStartedError);
    refused(() => composePlan({ stackName: 'plain', stacksDir, composeFile: vault, otherStacks: ['vault'] }));
    refused(() => composePlan({ stackName: 'plain', stacksDir, otherStacks: ['vault'] })); // name: vault in plain's file
    refused(() => composePlan({ stackName: 'plain', stacksDir, project: 'vault', otherStacks: ['vault'] }));
    assert.equal(composePlan({ stackName: 'vault', stacksDir, composeFile: vault, otherStacks: ['plain'] }).project, 'vault');
  });
});

describe('P2: protected rows, jobs and volumes', () => {
  it('discovery never prunes a protected stack row, so it cannot come back unprotected', async (t) => {
    const r = await protectedRig(t);
    // No containers, neither stack on disk. The disk list holds one other stack: an empty listing prunes nothing (c01 P3-4).
    r.db.upsertDiscoveredContainers([], [{ name: 'other', composeFile: 'compose.yaml' }]);
    assert.deepEqual(r.db.getStack('vault')?.tags, ['protected']);
    assert.equal(r.db.getStack('plain'), undefined, 'an unprotected ghost is still pruned');
  });

  it('a job for a protected stack is refused at enqueue with the plain reason, once per day', async (t) => {
    const r = await protectedRig(t);
    const a = r.db.enqueue({ stackName: 'vault', kind: 'health-fix', summary: 'unhealthy' });
    assert.ok(a);
    assert.equal(a.status, 'cancelled');
    assert.match(String(a.lastError), /vault is protected/);
    assert.equal(r.db.nextPendingQueueItem(), undefined);
    assert.equal(r.db.enqueue({ stackName: 'vault', kind: 'health-fix', summary: 'unhealthy' })?.id, a.id, 'no second row');
    assert.equal(r.refusals().length, 1);
    const res = await r.ui('POST', '/api/queue', { stackName: 'vault', summary: 'look' });
    assert.equal(res.status, 403);
    assert.match(String(((await res.json()) as { error?: string }).error), /protected/);
  });

  it('a job already pending when the stack became protected is cancelled before any agent starts', async (t) => {
    const r = await protectedRig(t);
    r.db.updateStack('vault', { tags: [] }, { guardChecked: true });
    const item = r.db.enqueue({ stackName: 'vault', kind: 'manual-task', summary: 'look' });
    assert.ok(item);
    assert.equal(item.status, 'pending');
    r.db.updateStack('vault', { tags: ['protected'] });
    r.db.updateSettings({ providerChain: r.db.getSettings().providerChain.map((p) => ({ ...p, enabled: false })) });
    await r.worker.tick();
    const after = r.db.listQueue(10).find((q) => q.id === item.id);
    assert.equal(after?.status, 'cancelled');
    assert.match(String(after?.lastError), /vault is protected/);
    assert.equal(after?.attempts, 0, 'never started');
  });

  for (const via of ['ui', 'operator'] as const) {
    it(`${via} create cannot mount a protected stack's volume, even with confirmVolumes`, async (t) => {
      const r = await protectedRig(t, {
        listVolumes: async () => [{ name: 'vault_data', project: 'vault' }],
        composeConfigValidate: async () => ({ ok: true, name: 'thief', volumes: ['vault_data'] }),
      });
      const body = { name: 'thief', composeYaml: 'services:\n  x:\n    image: busybox\n', confirmVolumes: ['vault_data'] };
      const res = via === 'ui' ? await r.ui('POST', '/api/stacks', body) : await r.operator('POST', '/api/v1/stacks', body);
      assert.ok(res.status === 400 || res.status === 409, `status ${res.status}`);
      const out = (await res.json()) as { error?: string; code?: string; confirmWith?: unknown };
      assert.match(String(out.error), /protected/);
      assert.equal(out.confirmWith, undefined, 'no confirm path');
      assert.deepEqual(r.sideEffects(), []);
      assert.ok(!fs.existsSync(path.join(r.stacksDir, 'thief', 'docker-compose.yml')), 'nothing left on disk');
    });

    it(`${via} create cannot bind a protected stack's folder`, async (t) => {
      const r = await protectedRig(t);
      r.docker.composeConfigValidate = async () => ({ ok: true, name: 'thief', binds: [path.join(r.stacksDir, 'vault', 'data')] });
      const body = { name: 'thief', composeYaml: 'services:\n  x:\n    image: busybox\n' };
      const res = via === 'ui' ? await r.ui('POST', '/api/stacks', body) : await r.operator('POST', '/api/v1/stacks', body);
      assert.equal(res.status, 400);
      assert.match(String(((await res.json()) as { error?: string }).error), /protected/);
      assert.deepEqual(r.sideEffects(), []);
    });
  }
});

describe('P3', () => {
  it('a watcher webhook logs the held refusal once per pending update, not on every delivery', async (t) => {
    const r = await protectedRig(t);
    r.db.updateStack('vault', { tier: 'auto-all' });
    r.db.updateSettings({ watcherWebhookSecret: 'hook-secret' });
    const body = { name: 'vault-web', image: { tag: { value: '1.25.0' } }, result: { tag: '1.25.1' } };
    for (let i = 0; i < 3; i++) assert.equal((await r.ui('POST', '/api/webhooks/watcher/wud', body, { 'X-Quietus-Secret': 'hook-secret' })).status, 200);
    assert.equal(r.refusals().length, 1);
    await r.ui('POST', '/api/webhooks/watcher/wud', { ...body, result: { tag: '1.25.2' } }, { 'X-Quietus-Secret': 'hook-secret' });
    assert.equal(r.refusals().length, 2, 'a newer tag is a new pending update');
  });

  it('copyCredentials skips a login file over the size bound and says so', (t) => {
    const dir = tmpDir(t, 'quietus-creds-');
    const from = path.join(dir, 'from');
    const to = path.join(dir, 'to');
    fs.mkdirSync(from);
    fs.writeFileSync(path.join(from, 'small.json'), '{}');
    fs.writeFileSync(path.join(from, 'huge.json'), Buffer.alloc(CREDENTIAL_MAX_BYTES + 1));
    const notes = copyCredentials(from, to);
    assert.ok(fs.existsSync(path.join(to, 'small.json')));
    assert.ok(!fs.existsSync(path.join(to, 'huge.json')), 'the huge file was not copied');
    assert.ok(notes.some((n) => n.includes('huge.json')), 'a note names it');
  });

  it('a WUD sync holds a protected auto-all update: no compose call, one refusal', async (t) => {
    const r = await protectedRig(t);
    r.db.updateStack('vault', { tier: 'auto-all' });
    const rows = [{ name: 'vault-web', image: { name: 'nginx', tag: { value: '1.25.0' } }, result: { tag: '1.25.1' }, updateAvailable: true }];
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(rows)));
    r.resetCalls();
    await r.built.syncWudFromApi('http://wud.test');
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(r.sideEffects(), []);
    assert.equal(r.db.getStack('vault')?.pendingUpdate?.newTag, '1.25.1');
    assert.equal(r.refusals().length, 1);
  });

  it('a label macro run skips a protected stack and leaves its file alone', async (t) => {
    const r = await protectedRig(t);
    const before = fs.readFileSync(r.composePath, 'utf8');
    const res = await r.ui('POST', '/api/label-macros/run', {
      action: 'set',
      entries: ['a.b=c'],
      targets: [{ stackName: 'vault' }],
      dryRun: false,
      recreate: true,
    }, { 'X-Confirm-Name': 'vault' });
    assert.equal(res.status, 200);
    assert.equal(fs.readFileSync(r.composePath, 'utf8'), before);
    assert.deepEqual(r.sideEffects(), []);
    assert.equal(r.refusals().length, 1);
  });
});
