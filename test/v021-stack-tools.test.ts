import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DEFAULT_API_TIERS, upgradeApiTiers } from '../src/shared/api-tiers.js';
import type { ContainerWhy, PendingUpdate } from '../src/shared/types.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerApi } from '../src/server/docker.js';
import type { UpdateExecutionResult } from '../src/server/updater.js';
import { type NetworkView, noNetworkDiagnosis, whyOf } from '../src/server/why.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

// 0.2.1: the agent can really install an update, and the owner has the repair tools on the stack page.

const OPTIONAL = ['stack.start', 'stack.stop', 'stack.remove', 'compose.pull', 'compose.recreate', 'compose.clean-orphans'];

const pendingWeb = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({
  serviceName: 'web', containerName: 'vault-web', currentTag: '1.25.0', newTag: '1.25.1', semverDiff: 'patch', watcher: 'wud', detectedAt: new Date(0).toISOString(), ...over,
});

/** The rig with vault unprotected, every new action ticked at L3 and the agent's token on a running job. */
async function agentRig(t: TestContext, opts: { docker?: Partial<DockerApi>; ticked?: boolean; owners?: boolean; result?: Partial<UpdateExecutionResult> } = {}) {
  const r = await protectedRig(t, { composeStop: async () => 'stopped', composeCleanOrphans: async () => 'cleaned', ...opts.docker });
  r.db.updateStack('vault', { tags: [] }, { guardChecked: true });
  if (opts.ticked !== false) {
    r.db.updateSettings({ apiTiers: r.db.getSettings().apiTiers.map((x) => (x.tier === 'L3' ? { ...x, allowedActions: [...x.allowedActions, ...OPTIONAL] } : x)) });
  }
  const job = r.db.enqueue({ stackName: 'vault', kind: opts.owners ? 'manual-task' : 'health-fix', summary: 'job', payload: {} })!;
  r.db.updateQueueItem(job.id, { status: 'running' });
  Reflect.set(r.worker, 'activeToken', { token: 'agent-tok', stackName: 'vault', queueId: job.id });
  const updates: unknown[][] = [];
  t.mock.method(r.updater, 'executeUpdate', async (...a: unknown[]) => {
    updates.push(a.slice(1));
    return { ok: true, message: 'updated', rolledBack: false, backupId: 'bk9', ...opts.result };
  });
  r.resetCalls();
  const act = async (action: string, params: object = {}) => {
    const res = await r.agent({ stack: 'vault', action, params });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { ...r, act, updates };
}

describe('0.2.1: the agent installs the waiting update', () => {
  it('stack.update runs the real update for the waiting tag and digest, no service name needed for one', async (t) => {
    const r = await agentRig(t, { ticked: false });
    r.db.updateStack('vault', { pendingUpdate: pendingWeb({ digest: 'sha256:abc' }) });
    const res = await r.act('stack.update');
    assert.deepEqual([res.status, res.body.ok, res.body.backupId], [200, true, 'bk9'], JSON.stringify(res.body));
    assert.deepEqual(r.updates, [['web', '1.25.1', 'sha256:abc']]);
  });

  it('it is on at L2 and L3 and off at L0 and L1', () => {
    assert.deepEqual(DEFAULT_API_TIERS.filter((x) => x.allowedActions.includes('stack.update')).map((x) => x.tier), ['L2', 'L3']);
  });

  it('only the waiting tag: another tag, another service or nothing waiting runs nothing', async (t) => {
    const r = await agentRig(t);
    assert.equal((await r.act('stack.update')).body.error, 'no-pending-update');
    r.db.updateStack('vault', { pendingUpdate: pendingWeb() });
    assert.equal((await r.act('stack.update', { newTag: '2.0.0' })).body.error, 'only-the-pending-tag');
    assert.equal((await r.act('stack.update', { service: 'db' })).body.error, 'no-pending-update');
    assert.deepEqual(r.updates, []);
  });

  it('a held or approval-only update comes back as 409, and the owner\'s stop mark is put back', async (t) => {
    const r = await agentRig(t, { owners: true, result: { ok: false, held: 'needs you', message: 'needs you' } });
    r.db.updateStack('vault', { pendingUpdate: pendingWeb() });
    r.db.markOperatorStopped('vault', ['vault-web'], '2026-01-01T00:00:00.000Z');
    const res = await r.act('stack.update');
    assert.deepEqual([res.status, res.body.error, res.body.message], [409, 'update-held', 'needs you']);
    assert.deepEqual(r.db.getStack('vault')?.operatorStopped, { 'vault-web': '2026-01-01T00:00:00.000Z' });
  });

  it('a failed update says so and whether it was rolled back', async (t) => {
    const r = await agentRig(t, { result: { ok: false, message: 'unhealthy', rolledBack: true } });
    r.db.updateStack('vault', { pendingUpdate: pendingWeb() });
    const res = await r.act('stack.update');
    assert.deepEqual([res.status, res.body.error, res.body.rolledBack], [409, 'update-failed', true]);
  });

  it('a database: a new major never, one that cannot be told only when the owner asked for the job', async (t) => {
    const pg = makeContainer({ name: 'vault-web', stackName: 'vault', serviceName: 'web', image: 'postgres:16', currentTag: '16' });
    for (const [owners, over, runs] of [
      [true, { currentTag: '16', newTag: '17', semverDiff: 'major' }, false],
      [false, { currentTag: 'latest', newTag: 'latest', semverDiff: 'digest' }, false],
      [true, { currentTag: 'latest', newTag: 'latest', semverDiff: 'digest' }, true],
    ] as const) {
      const r = await agentRig(t, { owners });
      r.db.upsertDiscoveredContainers([pg]);
      r.db.updateStack('vault', { pendingUpdate: pendingWeb(over) });
      const res = await r.act('stack.update');
      assert.equal(res.status, runs ? 200 : 409, JSON.stringify([owners, over, res.body]));
      assert.equal(r.updates.length, runs ? 1 : 0);
      if (!runs) assert.equal(res.body.error, 'database-major');
    }
  });
});

describe('0.2.1: the other agent tools', () => {
  it('each is refused until the owner ticks it', async (t) => {
    const r = await agentRig(t, { ticked: false });
    for (const a of OPTIONAL) assert.equal((await r.act(a)).status, 403, a);
    assert.deepEqual(r.sideEffects(), []);
  });

  it('ticked, each runs its one Docker call on the token\'s stack', async (t) => {
    const r = await agentRig(t);
    for (const [a, params, call] of [
      ['stack.start', { container: 'vault-web' }, 'containerLifecycle'],
      ['stack.stop', { container: 'vault-web' }, 'containerLifecycle'],
      ['stack.stop', {}, 'composeStop'],
      ['stack.remove', {}, 'composeDown'],
      ['compose.pull', {}, 'composePull'],
      ['compose.recreate', { service: 'web' }, 'composeUp'],
      ['compose.clean-orphans', {}, 'composeCleanOrphans'],
    ] as const) {
      r.resetCalls();
      const res = await r.act(a, params);
      assert.equal(res.status, 200, `${a}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(r.sideEffects(), [call], a);
    }
    r.resetCalls();
    await r.act('compose.recreate', { service: 'web' });
    assert.deepEqual(r.docker.calls.find((x) => x.method === 'composeUp')?.args.slice(1), ['web', { recreate: true }]);
    assert.equal(r.db.getStack('vault')?.operatorStopped ?? null, null, 'an agent stop was filed as the owner\'s');
  });

  it('a container of another stack is refused', async (t) => {
    const r = await agentRig(t);
    for (const a of ['stack.start', 'stack.stop']) assert.equal((await r.act(a, { container: 'plain-app' })).status, 400, a);
    assert.deepEqual(r.sideEffects(), []);
  });

  it('nothing that starts runs on a held stack, or on what the owner stopped', async (t) => {
    const starts = ['stack.start', 'compose.recreate', 'compose.clean-orphans', 'stack.update'];
    const r = await agentRig(t);
    r.db.updateStack('vault', { pendingUpdate: pendingWeb() });
    r.db.markOperatorStopped('vault', ['vault-web']);
    for (const a of starts) assert.equal((await r.act(a)).body.error, 'stopped-by-owner', a);
    const held = await agentRig(t);
    held.db.setStackHold('vault', { reason: 'rollback failed', since: new Date(0).toISOString() });
    for (const a of starts) assert.equal((await held.act(a)).body.error, 'stack-on-hold', a);
    assert.deepEqual([...r.sideEffects(), ...held.sideEffects(), ...r.updates, ...held.updates], []);
  });

  it('Quietus itself is never stopped, removed, recreated or updated by an agent', async (t) => {
    const r = await agentRig(t);
    r.db.upsertDiscoveredContainers([makeContainer({ name: 'quietus', stackName: 'vault', serviceName: 'web' })]);
    for (const a of ['stack.stop', 'stack.remove', 'compose.recreate', 'stack.update']) assert.equal((await r.act(a)).body.error, 'self-protection', a);
    assert.deepEqual(r.sideEffects(), []);
  });

  it('a Docker failure reaches the agent in its own words, with the stack\'s secrets masked', async (t) => {
    const r = await agentRig(t, { docker: { containerLifecycle: async () => { throw new Error('port is already allocated (DB_PASSWORD=hunter2hunter2)'); } } });
    fs.writeFileSync(path.join(r.stacksDir, 'vault', '.env'), 'DB_PASSWORD=hunter2hunter2\n');
    const res = await r.act('stack.start', { container: 'vault-web' });
    assert.deepEqual([res.status, res.body.error], [500, 'action-failed']);
    assert.match(String(res.body.message), /port is already allocated/);
    assert.ok(!JSON.stringify(res.body).includes('hunter2'), JSON.stringify(res.body));
  });
});

describe('0.2.1: saved agent levels', () => {
  it('the dead names go, and a level that may edit and start gets stack.update', () => {
    const up = upgradeApiTiers([
      { ...DEFAULT_API_TIERS[1]!, allowedActions: ['stack.restart', 'stack.pull'] },
      { ...DEFAULT_API_TIERS[2]!, allowedActions: ['compose.edit', 'compose.up', 'compose.down', 'stack.bluegreen'] },
      { ...DEFAULT_API_TIERS[3]!, allowedActions: ['compose.up'] },
    ]);
    assert.deepEqual(up.map((x) => x.allowedActions), [['stack.restart'], ['compose.edit', 'compose.up', 'stack.update'], ['compose.up']]);
  });

  it('it runs once: a level the owner unticks later stays unticked after a restart', (t) => {
    const file = path.join(tmpDir(t, 'q-v021-'), 'q.db');
    const db = new QuietusDB(file);
    db.updateSettings({ apiTiers: db.getSettings().apiTiers.map((x) => ({ ...x, allowedActions: x.allowedActions.filter((a) => a !== 'stack.update') })) });
    const again = new QuietusDB(file);
    assert.ok(!again.getSettings().apiTiers.some((x) => x.allowedActions.includes('stack.update')));
  });
});

const lost: NetworkView = {
  HostConfig: { NetworkMode: 'obsidian_default', PortBindings: { '3000/tcp': [{ HostIp: '', HostPort: '3000' }] } },
  NetworkSettings: { Networks: {}, Ports: {} },
};

describe('0.2.1: a container that lost its network', () => {
  it('is called out only when it wanted a port, has no network and did not choose that', () => {
    assert.match(noNetworkDiagnosis(lost) ?? '', /^No network: .*port 3000 is not open/);
    assert.equal(noNetworkDiagnosis({ ...lost, NetworkSettings: { Networks: { bridge: {} } } }), null);
    for (const NetworkMode of ['host', 'none', 'container:abc']) assert.equal(noNetworkDiagnosis({ ...lost, HostConfig: { ...lost.HostConfig, NetworkMode } }), null, NetworkMode);
    assert.equal(noNetworkDiagnosis({ ...lost, HostConfig: { NetworkMode: 'x', PortBindings: {} } }), null);
    assert.equal(noNetworkDiagnosis({}), null, 'nothing known is not a finding');
  });

  it('why names the container holding the port, and not one on the same number over udp', () => {
    const me = makeContainer({ name: 'obsidian', stackName: 'obsidian' });
    const udp = makeContainer({ name: 'dns', stackName: 'dns', ports: ['3000->3000/udp'] });
    const zwave = makeContainer({ name: 'zwave-js-ui', stackName: 'home', ports: ['3000->8091/tcp'] });
    assert.deepEqual(whyOf(me, lost, [me, udp, zwave]).ports, [{ host: '3000', container: '3000/tcp', open: false, heldBy: { container: 'zwave-js-ui', stack: 'home' } }]);
    assert.equal(whyOf(me, lost, [me, udp]).ports[0]?.heldBy, null);
  });

  it('GET why answers for each container of the stack; an unknown stack is 404', async (t) => {
    const r = await protectedRig(t, { inspectContainer: async () => lost as never });
    const res = await r.ui('GET', '/api/stacks/plain/why');
    const { containers } = (await res.json()) as { containers: ContainerWhy[] };
    assert.deepEqual(containers.map((c) => [c.name, c.networks, c.ports.length]), [['plain-app', [], 1]]);
    assert.equal((await r.ui('GET', '/api/stacks/nope/why')).status, 404);
  });
});

describe('0.2.1: the owner\'s own tools', () => {
  it('recreate forces new containers, and is refused on Quietus itself', async (t) => {
    const r = await protectedRig(t);
    r.resetCalls();
    assert.equal((await r.ui('POST', '/api/stacks/plain/lifecycle/recreate')).status, 200);
    assert.deepEqual(r.docker.calls.find((x) => x.method === 'composeUp')?.args.slice(1), [undefined, { recreate: true }]);
    r.db.upsertDiscoveredContainers([makeContainer({ name: 'quietus', stackName: 'quietus' })]);
    r.resetCalls();
    assert.ok((await r.ui('POST', '/api/stacks/quietus/lifecycle/recreate')).status >= 400);
    assert.deepEqual(r.sideEffects(), []);
  });

  /** One command in plain-app, with what the container does. */
  async function exec(t: TestContext, run: DockerApi['execInContainer'], command: unknown = 'cat /x', name = 'plain-app') {
    const r = await protectedRig(t, { execInContainer: run });
    const before = r.db.listWorkLogs(100).length;
    const res = await r.ui('POST', `/api/stacks/plain/containers/${name}/exec`, { command });
    return { r, status: res.status, body: (await res.json()) as Record<string, unknown>, rows: r.db.listWorkLogs(100).slice(0, r.db.listWorkLogs(100).length - before) };
  }

  it('a command runs through sh and its output comes back; the work log has one row with the command, not the output', async (t) => {
    const seen: unknown[] = [];
    const x = await exec(t, async (...a) => (seen.push(a.slice(0, 2)), { stdout: 'the output', stderr: '' }), 'ls | wc -l');
    assert.deepEqual([x.status, x.body], [200, { exitCode: 0, stdout: 'the output', stderr: '' }]);
    assert.deepEqual(seen, [['plain-app', ['sh', '-c', 'ls | wc -l']]]);
    assert.deepEqual(x.rows.map((l) => [l.summary, l.details]), [['Ran a command in plain-app (exit 0)', 'ls | wc -l']]);
  });

  it('a command that fails gives its own exit code and words, not an error of Quietus', async (t) => {
    const x = await exec(t, async () => { throw Object.assign(new Error('Command failed'), { code: 2, stdout: '', stderr: 'no such file' }); });
    assert.deepEqual([x.status, x.body], [200, { exitCode: 2, stdout: '', stderr: 'no such file' }]);
  });

  it('one that never answers says so', async (t) => {
    const x = await exec(t, async () => { throw Object.assign(new Error('timeout'), { killed: true, stdout: 'half', stderr: '' }); });
    assert.deepEqual([x.status, x.body.exitCode, x.body.stdout], [200, null, 'half']);
    assert.match(String(x.body.stderr), /stopped waiting/);
  });

  it('long output keeps its end', async (t) => {
    const x = await exec(t, async () => ({ stdout: `${'a'.repeat(200_000)}END`, stderr: '' }));
    assert.match(String(x.body.stdout), /^\[first part left out\]\na+END$/);
    assert.ok(String(x.body.stdout).length < 101_000);
  });

  it('an empty command is 400 and a container of another stack is 404, with nothing run', async (t) => {
    for (const [command, name, status] of [['  ', 'plain-app', 400], ['id', 'vault-web', 404]] as const) {
      const x = await exec(t, async () => ({ stdout: '', stderr: '' }), command, name);
      assert.equal(x.status, status);
      assert.deepEqual(x.r.sideEffects().filter((m) => m === 'execInContainer'), []);
    }
  });
});
