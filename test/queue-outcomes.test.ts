import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter } from '../src/server/agent-api.js';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import type { Exec } from '../src/server/sandbox.js';
import { OperationLockManager } from '../src/server/locks.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { isFailedUpdate } from '../src/shared/failed-update.js';
import type { ContainerRecord, ProviderEntry, QueueItemKind } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R10: an agent job's outcome is what happened to the stack, not the sandbox's exit code; a restart or a cancel
// does not leave a job or a sandbox behind; a fresh --rm sandbox is never asked to --resume a session it lacks.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr10-'));
process.env.QUIETUS_DATA_DIR = dataDir;
process.env.QTEST_R10_KEY = 'not-a-real-key';
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const SELF_ID = 'feedf00d'.repeat(8);
const IMAGE = 'quietus:ci-r10-unit-missing';
const provider: ProviderEntry = {
  id: 'p1', provider: 'claude', model: 'm', effort: 'low', enabled: true,
  authMode: 'api-key', authPathOrEnv: 'QTEST_R10_KEY', sandboxImage: IMAGE,
};
const selfJson = JSON.stringify([{
  Id: SELF_ID, Image: 'sha256:self',
  Mounts: [{ Type: 'bind', Source: '/srv/q', Destination: path.resolve(dataDir) }],
  NetworkSettings: { Networks: { quietus_default: { Gateway: '172.30.0.1' } } },
}]);

interface Rig {
  db: QuietusDB;
  worker: WorkQueueWorker;
  calls: string[][];
  /** The stack's one container; tests change its tag to play an agent that did or did not update. */
  web: ContainerRecord;
  /** What the sandbox "agent" does during its run. */
  onRun: (queueId: string) => Promise<void>;
  /** Containers `docker ps` reports for a label filter. */
  listed: string;
  /** What the sandbox's docker run prints; it gets the env file's text (a stub that runs `env`). */
  output: (env: string) => { stdout: string; stderr: string };
  updater: StackUpdater;
  /** The agent API as the sandbox reaches it; `post` files with the running job's token. */
  post: (route: string, body: object) => Promise<Response>;
  /** The running job's agent token (read from its env file). */
  token: string;
}

function rig(t: TestContext): Rig {
  const dir = tmpDir(t, 'qr10-rig-');
  const db = new QuietusDB(path.join(dir, 'q.db'));
  const r = {} as Rig;
  r.web = makeContainer({ name: 'blog-web', stackName: 'blog', serviceName: 'web', image: 'nginx:1.25', currentTag: '1.25' });
  db.upsertDiscoveredContainers([r.web]);
  db.updateStack('blog', { startupGraceSec: 1 });
  db.updateSettings({ providerChain: [provider] });
  r.calls = [];
  r.listed = '';
  r.onRun = async () => undefined;
  r.output = () => ({ stdout: 'done', stderr: '' });
  const exec: Exec = async (_file, args) => {
    r.calls.push(args);
    if (args[0] === 'container' && args[1] === 'inspect') return { stdout: selfJson, stderr: '' };
    if (args[0] === 'ps' || (args[0] === 'network' && args[1] === 'ls')) return { stdout: r.listed, stderr: '' };
    if (args[0] === 'run' && args.includes(IMAGE)) {
      // The token reaches the sandbox through its env file (R08).
      const env = fs.readFileSync(args[args.indexOf('--env-file') + 1]!, 'utf8');
      const tok = /^QUIETUS_AGENT_TOKEN=(.*)$/m.exec(env)?.[1] ?? '';
      r.token = tok;
      const q = r.worker.validateAgentToken(tok);
      await r.onRun(q?.queueId ?? '');
      return r.output(env);
    }
    return { stdout: '', stderr: '' };
  };
  const docker = new FakeDocker({
    listContainers: async () => [r.web],
    getContainerLogs: async () => '',
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const updater = new StackUpdater(db, docker, backups, path.join(dir, 'stacks'));
  const events = new EventHub();
  r.db = db;
  r.updater = updater;
  r.token = '';
  r.worker = new WorkQueueWorker(db, docker, updater, events, 'http://quietus-api:8088', 'http://x', { exec, selfRef: 'self' });
  const app = createAgentApiRouter({ db, docker, backups, updater, worker: r.worker, events, stacksDir: path.join(dir, 'stacks'), locks: new OperationLockManager() });
  r.post = (route, body) =>
    Promise.resolve(app.request(route, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
  return r;
}

const enqueue = (r: Rig, kind: QueueItemKind, payload: Record<string, unknown> = {}) =>
  r.db.enqueue({ stackName: 'blog', kind, summary: `${kind} test`, payload })!;
const agentLog = (r: Rig, queueId: string, summary: string) =>
  r.db.addWorkLog({ queueId, stackName: 'blog', actor: 'agent', provider: 'claude/m', outcome: 'info', summary, details: null });
const status = (r: Rig, id: string) => String(r.db.listQueue(100).find((q) => q.id === id)?.status);
const logsFor = (r: Rig, id: string) => r.db.listWorkLogs(100).filter((l) => l.queueId === id);

describe('agent job outcomes (R10)', () => {
  const pending = { serviceName: 'web', containerName: 'blog-web', currentTag: '1.25', newTag: '2.0', semverDiff: 'major' as const, watcher: 'wud' as const, detectedAt: new Date().toISOString() };

  it('a major update the agent left alone is declined with its reason, and the pending update stays', async (t) => {
    const r = rig(t);
    r.db.updateStack('blog', { pendingUpdate: pending });
    const item = enqueue(r, 'major-update', { ...pending });
    r.onRun = async (q) => void agentLog(r, q, 'Left 2.0 alone: the release notes say the config format changed');
    await r.worker.tick();
    assert.equal(status(r, item.id), 'declined');
    const quietusLog = logsFor(r, item.id).find((l) => l.actor === 'quietus');
    assert.equal(String(quietusLog?.outcome), 'declined');
    assert.match(quietusLog?.summary ?? '', /config format changed/);
    assert.ok(!logsFor(r, item.id).some((l) => l.outcome === 'updated'), 'nothing claims "updated"');
    assert.equal(r.db.getStack('blog')?.pendingUpdate?.newTag, '2.0', 'the pending update is still shown');
  });

  it('0.2.2: an agent that says the data must be moved by hand is remembered, for newer versions too', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'major-update', { ...pending });
    r.onRun = async (q) => void r.db.addWorkLog({ queueId: q, stackName: 'blog', actor: 'agent', provider: 'claude/m', outcome: 'escalated', summary: '2.x needs PostgreSQL and a manual data export/import. Tried 2.0, it refused to start.', details: null });
    await r.worker.tick();
    assert.equal(status(r, item.id), 'escalated');
    const stack = r.db.getStack('blog')!;
    assert.equal(stack.failedUpdates?.[0]?.manualMove, '2.x needs PostgreSQL and a manual data export/import.');
    assert.equal(isFailedUpdate(stack, { serviceName: 'web', tag: '2.1' }), true);
    assert.equal(isFailedUpdate(stack, { serviceName: 'web', tag: '1.26' }), false);
  });

  it('a major update counts as updated only when the stack runs the target tag', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'major-update', { ...pending });
    r.onRun = async (q) => {
      r.web = { ...r.web, currentTag: '2.0', image: 'nginx:2.0' };
      agentLog(r, q, 'Updated to 2.0');
    };
    await r.worker.tick();
    assert.equal(status(r, item.id), 'resolved');
    assert.ok(logsFor(r, item.id).some((l) => l.outcome === 'updated'));
  });

  it('a run that did nothing and filed no work log does not end resolved', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.notEqual(status(r, item.id), 'resolved');
    assert.equal(status(r, item.id), 'escalated');
  });

  it('a running row left by a restart is picked up again, and leftover sandboxes are removed', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'health-fix');
    r.db.updateQueueItem(item.id, { status: 'running', startedAt: new Date().toISOString() });
    r.listed = 'leftover1\n';
    r.db.recordCircuitBreakerAttempt('blog', 'health-fix'); // the interrupted run already used the day's one attempt (default 1)
    await r.worker.recoverAfterRestart();
    assert.equal(status(r, item.id), 'pending');
    assert.equal(r.db.nextPendingQueueItem()?.id, item.id, 'the job is next');
    r.listed = '';
    await r.worker.tick();
    assert.ok(r.calls.some((a) => a[0] === 'run' && a.includes(IMAGE)), 'the job really ran again after the restart');
    assert.ok(!logsFor(r, item.id).some((l) => /Circuit breaker/.test(l.summary)), 'the interrupted job is not stopped by the circuit breaker');
    assert.ok(r.calls.some((a) => a.join(' ') === 'rm -f leftover1'), `leftover sandbox removed: ${JSON.stringify(r.calls)}`);
    assert.ok(r.calls.some((a) => a.join(' ') === 'network rm leftover1'), 'leftover network removed');
    const owner = fs.readFileSync(path.join(dataDir, 'instance-id'), 'utf8').trim();
    assert.ok(r.calls.some((a) => a[0] === 'ps' && a.includes(`label=quietus.sandbox.owner=${owner}`)), 'only this Quietus\'s sandboxes are swept');
  });

  // r10 review 2 P2: one resume per job, counted in the row; a job that keeps restarting Quietus never reruns forever.
  it('a job interrupted by a restart twice is escalated at the second boot and does not run again', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'health-fix');
    r.db.updateQueueItem(item.id, { status: 'running', startedAt: new Date().toISOString() });
    await r.worker.recoverAfterRestart();
    assert.equal(status(r, item.id), 'pending', 'the first interruption resumes the job');
    // The resumed run is interrupted again: a fresh worker, as after a real restart.
    r.db.updateQueueItem(item.id, { status: 'running' });
    const again = new WorkQueueWorker(r.db, new FakeDocker({ listContainers: async () => [r.web], getContainerLogs: async () => '' }), r.updater, new EventHub(), 'http://quietus-api:8088', 'http://x', { exec: async () => ({ stdout: '', stderr: '' }), selfRef: 'self' });
    await again.recoverAfterRestart();
    assert.equal(status(r, item.id), 'escalated');
    assert.match(String(r.db.listQueue(100).find((q) => q.id === item.id)?.lastError), /interrupted by a restart twice/);
    const runsBefore = r.calls.filter((a) => a[0] === 'run' && a.includes(IMAGE)).length;
    await again.tick();
    await r.worker.tick();
    assert.equal(r.calls.filter((a) => a[0] === 'run' && a.includes(IMAGE)).length, runsBefore, 'the job did not run again');
  });

  // r10 review 2 P3: a login refresh that could not be saved is in the work log summary (and so the alert).
  it('a refreshed login that could not be saved is named in the outcome summary', async (t) => {
    const r = rig(t);
    const cred = path.join(dataDir, `cred-${crypto.randomUUID()}`);
    fs.mkdirSync(cred);
    fs.writeFileSync(path.join(cred, '.credentials.json'), '{"token":"original-login-token-value"}');
    r.db.updateSettings({ providerChain: [{ ...provider, authMode: 'oauth-mount', authPathOrEnv: path.join('/srv/q', path.basename(cred)) }] });
    // Not root in the test: the hand-over chown is a no-op, the copy-back's chown of its temp file fails.
    t.mock.method(fs, 'chownSync', (p: fs.PathLike) => {
      if (String(p).endsWith('.tmp')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });
    r.onRun = async (q) => {
      const work = path.join(dataDir, 'sandbox-work');
      const copy = fs.readdirSync(work).find((f) => f.endsWith('-auth'))!;
      fs.writeFileSync(path.join(work, copy, '.credentials.json'), '{"token":"refreshed-login-token-value"}');
      agentLog(r, q, 'Checked, all fine');
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    const mine = logsFor(r, job.id).find((l) => l.actor === 'quietus');
    assert.match(String(mine?.summary), /Note: the agent's refreshed login token could not be saved .*EPERM/);
  });

  it('the second job of a batch does not ask a fresh sandbox to --resume', async (t) => {
    const r = rig(t);
    r.onRun = async (q) => void agentLog(r, q, 'Checked, all fine');
    enqueue(r, 'manual-task');
    await r.worker.tick();
    r.db.enqueue({ stackName: 'blog', kind: 'health-fix', summary: 'second' });
    await r.worker.tick();
    const runs = r.calls.filter((a) => a[0] === 'run' && a.includes(IMAGE));
    assert.equal(runs.length, 2);
    assert.ok(runs.every((a) => !a.includes('--resume')), 'no --resume');
  });

  it('cancelling a running job kills its sandbox and the job stays cancelled', async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'manual-task');
    let killedDuringRun = false;
    r.onRun = async (q) => {
      const run = r.calls.find((a) => a[0] === 'run' && a.includes(IMAGE))!;
      const name = run[run.indexOf('--name') + 1]!;
      r.listed = `${name}\n`; // docker ps finds the job's sandbox by its quietus.sandbox label
      await r.worker.cancel(q);
      killedDuringRun = r.calls.some((a) => a.join(' ') === `rm -f ${name}`);
    };
    await r.worker.tick();
    assert.ok(killedDuringRun, 'the cancel removes the running sandbox (not only the cleanup after it exits)');
    assert.ok(r.calls.some((a) => a[0] === 'ps' && a.includes(`label=quietus.sandbox=${item.id}`)), 'found by the job\'s label');
    assert.equal(status(r, item.id), 'cancelled');
    assert.ok(!logsFor(r, item.id).some((l) => l.outcome === 'escalated'), 'the cancel is not turned into an escalation');
  });

  // r08 review P2: a prompt-injected agent prints its env; the key must not reach the work log or the alert.
  it('an agent that prints its env leaks no secret into the work log or the alert', async (t) => {
    const r = rig(t);
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response(null, { status: 204 });
    });
    r.db.updateSettings({ discordWebhookUrl: 'https://discord.invalid/api/webhooks/1/x', genericWebhookUrl: 'https://hook.invalid/x' });
    // One run that ends ok (the run text goes into the work log), one that fails (the run text goes into the alert).
    r.onRun = async (q) => void agentLog(r, q, 'Checked, all fine');
    r.output = (env) => ({ stdout: `env:\n${env}`, stderr: env });
    const ok = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, ok.id), 'resolved');
    r.output = (env) => {
      throw Object.assign(new Error('Command failed'), { code: 1, stdout: `env:\n${env}`, stderr: env });
    };
    const bad = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, bad.id), 'escalated');
    assert.ok(sent.length > 0, 'the escalation alert was sent');
    const logs = JSON.stringify(r.db.listWorkLogs(200));
    assert.match(logs, /\[redacted\]/, 'the run text did reach the work log, scrubbed');
    for (const [where, text] of [['work log', logs], ['alert', sent.join('\n')]] as const) {
      assert.ok(!text.includes('not-a-real-key'), `the API key reached the ${where}`);
    }
  });

  // r10 review ROOT 1: the agent API work log is scrubbed with the same list as the run text (key, base64 form).
  it('a work log the agent files with the API key, plain or base64, is stored scrubbed and the alert is clean', async (t) => {
    const r = rig(t);
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response(null, { status: 204 });
    });
    r.db.updateSettings({ discordWebhookUrl: 'https://discord.invalid/api/webhooks/1/x' });
    const b64 = Buffer.from('not-a-real-key').toString('base64');
    r.onRun = async () => {
      const res = await r.post('/worklog', { stackName: 'blog', outcome: 'escalated', summary: 'cannot: key not-a-real-key refused', details: `b64 ${b64}` });
      assert.equal(res.status, 200);
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'escalated');
    const everything = [JSON.stringify(r.db.listQueue(100)), JSON.stringify(r.db.listWorkLogs(200)), sent.join('\n')].join('\n');
    assert.ok(sent.length > 0, 'the alert was sent');
    assert.ok(!everything.includes('not-a-real-key'), 'the key reached the work log, queue row or alert');
    assert.ok(!everything.includes(b64), 'the base64 form of the key reached the work log, queue row or alert');
    assert.match(JSON.stringify(r.db.listWorkLogs(200)), /cannot: key \[redacted\] refused/);
  });

  // r10 review ROOT 2: one place writes the outcome; a throw never leaves the row running.
  it('a throw while judging the run marks the job escalated with the error, never left running', async (t) => {
    const r = rig(t);
    t.mock.method(r.updater, 'waitForHealthy', async () => {
      throw new Error('docker API went away');
    });
    r.onRun = async (q) => void agentLog(r, q, 'restarted it');
    const job = enqueue(r, 'health-fix');
    await assert.doesNotReject(r.worker.tick(), 'tick never throws out of a job');
    assert.equal(status(r, job.id), 'escalated');
    assert.match(String(r.db.listQueue(100).find((q) => q.id === job.id)?.lastError), /docker API went away/);
    assert.ok(logsFor(r, job.id).some((l) => l.outcome === 'escalated' && /docker API went away/.test(l.summary)));
  });

  it('a cancel during the health wait wins over the outcome', async (t) => {
    const r = rig(t);
    const job = enqueue(r, 'health-fix');
    t.mock.method(r.updater, 'waitForHealthy', async () => {
      await r.worker.cancel(job.id);
      return true;
    });
    r.onRun = async (q) => void agentLog(r, q, 'restarted it');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'cancelled');
    assert.ok(!logsFor(r, job.id).some((l) => l.actor === 'quietus' && l.outcome !== 'info'), 'no fixed or escalated row after the cancel');
  });

  it('R16: the health wait after an agent job is the stack grace as set (600 s), not cut to 120', async (t) => {
    const r = rig(t);
    r.db.updateStack('blog', { startupGraceSec: 600 });
    const waits: number[] = [];
    t.mock.method(r.updater, 'waitForHealthy', async (_s: unknown, _svc: unknown, timeoutSec: number) => (waits.push(timeoutSec), true));
    r.onRun = async (q) => void agentLog(r, q, 'restarted it');
    enqueue(r, 'health-fix');
    await r.worker.tick();
    assert.deepEqual(waits, [600]);
  });

  describe('outcome wording from what happened', () => {
    const healthy = (r: Rig, t: TestContext, ok: boolean) => t.mock.method(r.updater, 'waitForHealthy', async () => ok);
    const quietusLog = (r: Rig, id: string) => logsFor(r, id).find((l) => l.actor === 'quietus');

    it('a health fix whose agent reports a fix says Fixed', async (t) => {
      const r = rig(t);
      healthy(r, t, true);
      r.onRun = async (q) => void r.db.addWorkLog({ queueId: q, stackName: 'blog', actor: 'agent', provider: null, outcome: 'fixed', summary: 'restarted the db', details: null });
      const job = enqueue(r, 'health-fix');
      await r.worker.tick();
      assert.equal(status(r, job.id), 'resolved');
      assert.equal(quietusLog(r, job.id)?.outcome, 'fixed');
      assert.equal(quietusLog(r, job.id)?.summary, 'Fixed blog: restarted the db');
    });

    it('a health fix on a stack that recovered without a fix does not say Fixed', async (t) => {
      for (const says of ['it was already healthy when I looked', undefined]) {
        const r = rig(t);
        healthy(r, t, true);
        if (says) r.onRun = async (q) => void agentLog(r, q, says);
        const job = enqueue(r, 'health-fix');
        await r.worker.tick();
        assert.equal(status(r, job.id), 'resolved');
        const log = quietusLog(r, job.id);
        assert.equal(log?.outcome, 'info', `agent said: ${says}`);
        assert.doesNotMatch(String(log?.summary), /^Fixed/);
        assert.match(String(log?.summary), /blog is healthy again/);
      }
    });

    it('a health fix that stays unhealthy escalates', async (t) => {
      const r = rig(t);
      healthy(r, t, false);
      r.onRun = async (q) => void agentLog(r, q, 'tried a restart');
      const job = enqueue(r, 'health-fix');
      await r.worker.tick();
      assert.equal(status(r, job.id), 'escalated');
    });

    it('a manual task whose agent says it could not do it is declined, not Done', async (t) => {
      const r = rig(t);
      r.onRun = async (q) => void r.db.addWorkLog({ queueId: q, stackName: 'blog', actor: 'agent', provider: null, outcome: 'declined', summary: 'could not: the volume is read-only', details: null });
      const job = enqueue(r, 'manual-task');
      await r.worker.tick();
      assert.equal(status(r, job.id), 'declined');
      assert.doesNotMatch(String(quietusLog(r, job.id)?.summary), /^Done/);
      assert.match(String(quietusLog(r, job.id)?.summary), /volume is read-only/);
    });
  });

  it('a run stopped at its time limit escalates and says so (one provider)', async (t) => {
    const r = rig(t);
    r.output = () => {
      throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' });
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'escalated');
    assert.match(String(r.db.listQueue(100).find((q) => q.id === job.id)?.lastError), /time limit/);
    assert.equal(r.calls.filter((a) => a[0] === 'run' && a.includes(IMAGE)).length, 1);
  });

  it('a non-zero exit with one provider escalates with a plain sentence, the agent\'s error text as detail', async (t) => {
    const r = rig(t);
    r.output = () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stdout: '', stderr: 'agent crashed: bad config' });
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'escalated');
    assert.equal(r.db.listQueue(100).find((q) => q.id === job.id)?.lastError, 'The agent exited with an error (code 1)');
    assert.match(String(logsFor(r, job.id).find((l) => l.outcome === 'escalated')?.details), /agent crashed: bad config/);
    assert.equal(r.calls.filter((a) => a[0] === 'run' && a.includes(IMAGE)).length, 1);
  });

  // r10 review P3-6: one folder that cannot be removed must not stop Quietus starting.
  it('a boot sweep removal that fails is logged and the rest still go', async (t) => {
    const r = rig(t);
    const tmp = tmpDir(t, 'qr10-tmp-');
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    t.after(() => (savedTmp === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = savedTmp)));
    const work = path.join(dataDir, 'sandbox-work');
    for (const d of ['run-stuck-1', 'run-free-2']) fs.mkdirSync(path.join(work, d), { recursive: true });
    const realRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (p: fs.PathLike, o?: fs.RmOptions) => {
      if (String(p).endsWith('run-stuck-1')) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      realRm(p, o);
    });
    const warned: string[] = [];
    t.mock.method(console, 'warn', (...a: unknown[]) => void warned.push(a.join(' ')));
    await assert.doesNotReject(r.worker.recoverAfterRestart(), 'Quietus still starts');
    assert.ok(!fs.existsSync(path.join(work, 'run-free-2')), 'the other folder is still removed');
    assert.ok(warned.some((w) => w.includes('run-stuck-1') && w.includes('EBUSY')), `logged: ${JSON.stringify(warned)}`);
    realRm(path.join(work, 'run-stuck-1'), { recursive: true, force: true });
  });

  // R28: a failed start stores a plain sentence; the raw Docker text is detail, with any NAME=secret removed.
  it('a sandbox that Docker refuses leaves a plain sentence and no credential in the queue, work log or alert', async (t) => {
    const r = rig(t);
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response(null, { status: 204 });
    });
    r.db.updateSettings({ discordWebhookUrl: 'https://discord.invalid/api/webhooks/1/x' });
    r.output = (env) => {
      const tok = /^QUIETUS_AGENT_TOKEN=(.*)$/m.exec(env)?.[1] ?? '';
      throw Object.assign(new Error('Command failed'), {
        code: 125,
        stderr: `docker: Error response from daemon: refused -e QUIETUS_AGENT_TOKEN=${tok} -e BACKUP_SERVICE_PASSWORD=stranger-pw`,
      });
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'escalated');
    const row = r.db.listQueue(100).find((q) => q.id === job.id);
    assert.equal(row?.lastError, 'Sandbox could not start: Docker refused the request');
    const esc = logsFor(r, job.id).find((l) => l.outcome === 'escalated');
    assert.match(String(esc?.details), /Error response from daemon/, 'the raw text is kept as detail');
    assert.match(String(esc?.details), /BACKUP_SERVICE_PASSWORD=\[redacted\]/);
    const everything = [JSON.stringify(r.db.listQueue(100)), JSON.stringify(r.db.listWorkLogs(200)), sent.join('\n')].join('\n');
    assert.ok(sent.length > 0, 'the alert was sent');
    assert.ok(!everything.includes('stranger-pw'), 'a NAME=secret value reached the queue, work log or alert');
    assert.ok(!/QUIETUS_AGENT_TOKEN=(?!\[redacted\])[0-9a-f]/.test(everything), 'the agent token reached the queue, work log or alert');
  });

  it("an alert carries only this job's work log, never an earlier job's on the same stack", async (t) => {
    const r = rig(t);
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(String(init?.body ?? ''));
      return new Response(null, { status: 204 });
    });
    r.db.updateSettings({ genericWebhookUrl: 'https://hook.invalid/q', maxAttemptsPer24h: 5 });
    r.onRun = async (q) => void agentLog(r, q, 'first job: rotated the old-job-marker logs');
    const first = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, first.id), 'resolved');
    r.onRun = async () => undefined;
    r.output = () => {
      throw Object.assign(new Error('Command failed'), { code: 125, stderr: 'docker: Error response from daemon: refused' });
    };
    const second = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, second.id), 'escalated');
    assert.equal(sent.length, 1, 'one alert, for the second job');
    const alert = JSON.parse(sent[0]!) as { workLogSummary?: string; reason: string };
    assert.ok(!sent[0]!.includes('old-job-marker'), "the second job's alert carries the first job's work log");
    assert.equal(alert.workLogSummary, undefined, 'this job wrote no work log, so the alert has none');
    assert.match(alert.reason, /Sandbox could not start: Docker refused the request/);
  });

  // R26 review: the queue hands its database to the sender, so an alert's result is kept (dropping it fails here).
  it("an alert the queue sends records its result: one that arrives clears the channel's failed status", async (t) => {
    const r = rig(t);
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    r.db.updateSettings({ genericWebhookUrl: 'https://hook.invalid/q', genericWebhookStatus: { ok: false, at: '2026-01-01T00:00:00.000Z', message: 'HTTP 404' } });
    r.output = () => {
      throw Object.assign(new Error('Command failed'), { code: 125, stderr: 'docker: Error response from daemon: refused' });
    };
    const job = enqueue(r, 'manual-task');

    await r.worker.tick();

    assert.equal(status(r, job.id), 'escalated');
    assert.equal(r.db.getSettings().genericWebhookStatus?.ok, true);
  });

  // r28 review P3: the boot-time "interrupted twice" alert is not awaited; a slow webhook never holds up the queue.
  it('a hanging alert webhook does not hold up the boot recovery', async (t) => {
    const r = rig(t);
    t.mock.method(globalThis, 'fetch', () => new Promise<Response>(() => undefined));
    r.db.updateSettings({ genericWebhookUrl: 'https://hook.invalid/q' });
    const item = enqueue(r, 'health-fix');
    r.db.updateQueueItem(item.id, { status: 'running', startedAt: new Date().toISOString(), payload: { restartResumes: 1 } });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      r.worker.recoverAfterRestart().then(() => 'done'),
      new Promise<string>((res) => {
        timer = setTimeout(() => res('still waiting on the webhook'), 1000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(outcome, 'done');
    assert.equal(status(r, item.id), 'escalated', 'the row is written at once');
  });

  // r28 review P3: a cancelled run still records Quietus's own note (a login refresh not saved).
  it('a cancelled run keeps its "login not saved" note in the work log', async (t) => {
    const r = rig(t);
    const cred = path.join(dataDir, `cred-${crypto.randomUUID()}`);
    fs.mkdirSync(cred);
    fs.writeFileSync(path.join(cred, '.credentials.json'), '{"token":"original-login-token-value"}');
    r.db.updateSettings({ providerChain: [{ ...provider, authMode: 'oauth-mount', authPathOrEnv: path.join('/srv/q', path.basename(cred)) }] });
    t.mock.method(fs, 'chownSync', (p: fs.PathLike) => {
      if (String(p).endsWith('.tmp')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });
    r.onRun = async (q) => {
      const work = path.join(dataDir, 'sandbox-work');
      const copy = fs.readdirSync(work).find((f) => f.endsWith('-auth'))!;
      fs.writeFileSync(path.join(work, copy, '.credentials.json'), '{"token":"refreshed-login-token-value"}');
      await r.worker.cancel(q);
    };
    const job = enqueue(r, 'manual-task');
    await r.worker.tick();
    assert.equal(status(r, job.id), 'cancelled');
    const notes = logsFor(r, job.id).filter((l) => /could not be saved .*EPERM/.test(l.summary));
    assert.equal(notes.length, 1, `the note is in the work log once: ${JSON.stringify(logsFor(r, job.id).map((l) => l.summary))}`);
  });

  // r28 review P3: a resumed job is judged on the logs of its own run, not an escalation its interrupted run filed.
  it("a resumed job is not decided by the interrupted run's old agent log", async (t) => {
    const r = rig(t);
    const item = enqueue(r, 'manual-task');
    r.db.updateQueueItem(item.id, { status: 'running', startedAt: new Date().toISOString() });
    r.db.addWorkLog({ queueId: item.id, stackName: 'blog', actor: 'agent', provider: 'claude/m', outcome: 'escalated', summary: 'first run: gave up', details: null });
    await r.worker.recoverAfterRestart();
    await new Promise((res) => setTimeout(res, 5)); // the resumed run starts strictly after the old log
    r.onRun = async (q) => void agentLog(r, q, 'second run: done');
    await r.worker.tick();
    assert.equal(status(r, item.id), 'resolved');
  });

  // r08 review P3: a crash mid-run leaves the env file (in tmp) and the work and login copies (in the data folder).
  it('the boot sweep removes leftover run folders, login copies and env folders', async (t) => {
    const r = rig(t);
    const tmp = tmpDir(t, 'qr10-tmp-');
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = tmp; // a private tmp: a parallel test file's live env folder is never touched
    t.after(() => (savedTmp === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = savedTmp)));
    const work = path.join(dataDir, 'sandbox-work');
    for (const d of ['run-abc-1', 'run-abc-1-auth']) fs.mkdirSync(path.join(work, d), { recursive: true });
    fs.writeFileSync(path.join(work, 'run-abc-1-auth', '.credentials.json'), '{}');
    fs.writeFileSync(path.join(work, 'run-abc-1-auth.json'), '{}');
    fs.mkdirSync(path.join(tmp, 'quietus-sandbox-env-x1'));
    fs.writeFileSync(path.join(tmp, 'quietus-sandbox-env-x1', 'env'), 'QTEST=1\n');
    fs.mkdirSync(path.join(tmp, 'someone-else'));
    await r.worker.recoverAfterRestart();
    assert.deepEqual(fs.readdirSync(work).filter((f) => f.startsWith('run-')), [], 'run folders and login copies removed');
    assert.deepEqual(fs.readdirSync(tmp), ['someone-else'], 'only Quietus\'s env folders removed');
  });
});
