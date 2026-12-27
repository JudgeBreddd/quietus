import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createAgentApiRouter } from '../src/server/agent-api.js';
import { createAgentRehearsalRouter } from '../src/server/agent-rehearsal-api.js';
import { BackupManager } from '../src/server/backups.js';
import { ComposeNotStartedError } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import type { DockerApi } from '../src/server/docker.js';
import { stackRedactor } from '../src/server/known-secrets.js';
import { OperationLockManager } from '../src/server/locks.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import { EventHub } from '../src/server/sse.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

type Inspected = Awaited<ReturnType<DockerApi['inspectContainer']>>;

const LIVE_PW = 'live-db-pass-7f3a91';
const COPY_A_PW = 'copy-a-db-pass-41c2';
const COPY_B_PW = 'copy-b-db-pass-88e0';
const FROM_FILE = 'plain-looking-site-value';
const PLAIN = 'verbose-debug';
const ALL = [LIVE_PW, COPY_A_PW, COPY_B_PW, FROM_FILE, PLAIN].join(' ');

/**
 * C05 known-value redaction. Stack `blog` (L2) reads SITE_NAME from an env_file. Containers:
 * - `blog-web`: live, DB_PASSWORD=LIVE_PW
 * - `qreh-a-web`: rehearsal `a`'s copy of blog's web, DB_PASSWORD=COPY_A_PW
 * - `qreh-b-web`: rehearsal `b`'s copy of blog's web, DB_PASSWORD=COPY_B_PW
 * Every exec and every log line prints all five values, so a response shows exactly which ones were masked.
 */
function setup(t: TestContext) {
  const dir = tmpDir(t, 'quietus-known-');
  const stacksDir = path.join(dir, 'stacks');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  const composeFile = createStackOnDisk(stacksDir, 'blog', ['services:', '  web:', '    image: nginx:1.25', '    env_file: app.env'].join('\n'));
  fs.writeFileSync(path.join(stacksDir, 'blog', 'app.env'), `SITE_NAME=${FROM_FILE}\n`);
  db.upsertDiscoveredContainers([makeContainer({ id: 'c-blog', name: 'blog-web', stackName: 'blog', serviceName: 'web', image: 'nginx:1.25', currentTag: '1.25', composeFile })]);
  db.updateStack('blog', { apiTier: 'L2' });
  const q = db.enqueue({ stackName: 'blog', kind: 'manual-task', summary: 'fix blog' })!.id;
  const env = (pw: string) => [`DB_PASSWORD=${pw}`, `SITE_NAME=${FROM_FILE}`, `LOG_LEVEL=${PLAIN}`, 'PORT=80'];
  const copy = (id: string) => ({ 'com.docker.compose.project': `qreh-${id}`, 'com.docker.compose.service': 'web', 'quietus.rehearsal': id, 'quietus.rehearsal.service': 'web' });
  const known: Record<string, { labels: Record<string, string>; env: string[] }> = {
    'blog-web': { labels: { 'com.docker.compose.project': 'blog', 'com.docker.compose.service': 'web' }, env: env(LIVE_PW) },
    'qreh-a-web': { labels: copy('a'), env: env(COPY_A_PW) },
    'qreh-b-web': { labels: copy('b'), env: env(COPY_B_PW) },
  };
  const inspected: string[] = [];
  const docker = new UnlockedFakeDocker({
    inspectContainer: async (name: string): Promise<Inspected> => {
      const k = known[name] ?? Object.entries(known).find(([n]) => `id-${n}` === name)?.[1];
      if (!k) throw new Error(`no such container: ${name}`);
      inspected.push(name);
      const n = known[name] ? name : name.slice(3);
      return { Id: `id-${n}`, Name: `/${n}`, Config: { Labels: k.labels, Env: k.env } };
    },
    getContainerLogs: async () => `log: ${ALL}`,
    execInContainer: async () => ({ stdout: `out: ${ALL}`, stderr: `err: ${LIVE_PW}` }),
    // A refusal that quotes what the stack printed (C05 round 3 P2-4).
    composeUp: async () => {
      throw new ComposeNotStartedError(`Refusing to start blog: the healthcheck printed ${LIVE_PW}`);
    },
  });
  const backups = new BackupManager(db, docker, path.join(dir, 'backups'));
  const updater = new StackUpdater(db, docker, backups, stacksDir);
  const events = new EventHub();
  class Worker extends WorkQueueWorker {
    override validateAgentToken(token: string) {
      return token === 'live-tok' ? { stackName: 'blog', queueId: q, mode: 'live' as const } : super.validateAgentToken(token);
    }
  }
  const worker = new Worker(db, docker, updater, events, 'http://127.0.0.1:1', 'http://127.0.0.1:1', { exec: async () => ({ stdout: '', stderr: '' }), selfRef: 'self' });
  const live = createAgentApiRouter({ db, docker, backups, updater, worker, events, stacksDir, locks: new OperationLockManager() });
  const reh = createAgentRehearsalRouter({ db, docker, worker, stacksDir });
  const tokA = worker.issueRehearsalToken('blog', q, 'a');
  const call = async (app: typeof reh | typeof live, method: string, p: string, token: string, body?: unknown) => {
    const res = await app.request(p, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, text: await res.text() };
  };
  return { db, docker, stacksDir, inspected, live, reh, tokA, call, worker, q };
}

/** Which of the five values are still in `text`. */
const shown = (text: string) => ({ LIVE_PW: text.includes(LIVE_PW), COPY_A_PW: text.includes(COPY_A_PW), COPY_B_PW: text.includes(COPY_B_PW), FROM_FILE: text.includes(FROM_FILE), PLAIN: text.includes(PLAIN) });

describe('C05: known-value redaction', () => {
  it('rehearsal exec: the copy\'s DB password and env_file value are masked, a non-secret value is untouched', async (t) => {
    const { reh, tokA, call } = setup(t);
    const res = await call(reh, 'POST', '/exec', tokA, { container: 'qreh-a-web', command: ['env'] });
    assert.equal(res.status, 200);
    // Only this copy's values are known: the live and the other copy's passwords are not loaded (and so not masked).
    assert.deepEqual(shown(res.text), { LIVE_PW: true, COPY_A_PW: false, COPY_B_PW: true, FROM_FILE: false, PLAIN: true });
    assert.match(res.text, /\[redacted\]/);
  });

  it('rehearsal: another rehearsal\'s and the live containers\' env is never read', async (t) => {
    const { reh, tokA, call, inspected } = setup(t);
    await call(reh, 'GET', '/logs/qreh-a-web', tokA);
    await call(reh, 'GET', '/context', tokA);
    assert.ok(inspected.length > 0);
    assert.deepEqual([...new Set(inspected)].filter((n) => !/qreh-a-web$/.test(n)), []);
  });

  it('rehearsal logs and errors go through the same mask', async (t) => {
    const { reh, tokA, call } = setup(t);
    const logs = await call(reh, 'GET', '/logs/qreh-a-web', tokA);
    assert.equal(logs.status, 200);
    assert.deepEqual(shown(logs.text), { LIVE_PW: true, COPY_A_PW: false, COPY_B_PW: true, FROM_FILE: false, PLAIN: true });
  });

  it('live agent: exec output and logs are masked with the stack\'s own known values', async (t) => {
    const { live, call } = setup(t);
    const exec = await call(live, 'POST', '/action', 'live-tok', { stack: 'blog', action: 'container.exec', params: { container: 'blog-web', command: 'occ upgrade' } });
    assert.equal(exec.status, 200, exec.text);
    assert.deepEqual(shown(exec.text), { LIVE_PW: false, COPY_A_PW: true, COPY_B_PW: true, FROM_FILE: false, PLAIN: true });
    const logs = await call(live, 'GET', '/context/logs/blog', 'live-tok');
    assert.equal(logs.status, 200, logs.text);
    assert.deepEqual(shown(logs.text), { LIVE_PW: false, COPY_A_PW: true, COPY_B_PW: true, FROM_FILE: false, PLAIN: true });
  });

  it('live agent: a work-log line is masked before it is stored', async (t) => {
    const { db, live, call } = setup(t);
    const res = await call(live, 'POST', '/worklog', 'live-tok', { stackName: 'blog', outcome: 'info', summary: `password is ${LIVE_PW}`, details: `site ${FROM_FILE}, level ${PLAIN}` });
    assert.equal(res.status, 200, res.text);
    const entry = db.listWorkLogs(10).find((l) => l.actor === 'agent');
    assert.ok(entry);
    assert.equal(entry.summary, 'password is [redacted]');
    assert.equal(entry.details, `site [redacted], level ${PLAIN}`);
  });

  it('live agent: a 409 refusal quoting a known secret value comes back masked (C05 round 3 P2-4)', async (t) => {
    const { live, call } = setup(t);
    const res = await call(live, 'POST', '/action', 'live-tok', { stack: 'blog', action: 'compose.up', params: {} });
    assert.equal(res.status, 409, res.text);
    assert.match(res.text, /healthcheck printed \[redacted\]/);
    assert.equal(shown(res.text).LIVE_PW, false);
  });

  it('a job that throws: the console line has the stack\'s known values masked (C05 round 3 P3)', async (t) => {
    const { db, worker } = setup(t);
    const update = db.updateQueueItem.bind(db);
    t.mock.method(db, 'updateQueueItem', (id: string, patch: Parameters<QuietusDB['updateQueueItem']>[1]) => {
      if (patch.status === 'running') throw new Error(`docker said: connect failed for ${LIVE_PW}`);
      return update(id, patch);
    });
    const printed: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => void printed.push(args.map(String).join(' ')));
    await worker.tick();
    const line = printed.find((p) => p.includes('Quietus failed while running this job'));
    assert.ok(line, printed.join('\n'));
    assert.ok(!line.includes(LIVE_PW), line);
    assert.match(line, /\[redacted\]/);
  });

  it('stackRedactor (the export for recipe exec): default containers are the stack\'s own; short values stay', async (t) => {
    const { db, docker, stacksDir } = setup(t);
    const redact = await stackRedactor({ db, docker, stacksDir }, 'blog');
    assert.equal(redact(`${LIVE_PW} ${Buffer.from(LIVE_PW).toString('base64')} PORT 80 ${PLAIN}`), `[redacted] [redacted] PORT 80 ${PLAIN}`);
    assert.equal(redact(`DB_PASSWORD=${COPY_B_PW}`), 'DB_PASSWORD=[redacted]', 'the name-pattern pass still runs');
  });
});
