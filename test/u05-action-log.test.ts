import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import type { QuietusSettings, WorkLogEntry } from '../src/shared/types.js';
import { describeAction } from '../src/server/action-log.js';
import { QuietusDB } from '../src/server/db.js';
import { digestTick, reclaimedBytes } from '../src/server/digest.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/** U05: every change leaves a row that says what set it off, and one message a week sums it up. */
type Rig = Awaited<ReturnType<typeof protectedRig>>;

/** The rows a request added, oldest first. */
async function rowsOf(r: Rig, act: () => Response | Promise<Response>): Promise<{ status: number; text: string; rows: WorkLogEntry[] }> {
  const before = new Set(r.db.listWorkLogs(500).map((l) => l.id));
  const res = await act();
  return { status: res.status, text: await res.text(), rows: r.db.listWorkLogs(500).filter((l) => !before.has(l.id)).reverse() };
}

describe('U05: who did what', () => {
  it('every changing route of the UI and the operator API is listed in action-log.ts', async (t) => {
    const r = await protectedRig(t);
    const missing = r.built.app.routes
      .filter((x) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(x.method) && x.path.startsWith('/api/') && !/^\/api\/(auth|webhooks|agent|agent-rehearsal|agent-move)\//.test(x.path))
      .map((x) => ({ method: x.method, path: x.path.replace(/^\/api(\/v1)?/, '').replace(':op', 'restart').replace(/:\w+/g, 'x') }))
      .filter((x) => describeAction(x.method, x.path) === undefined);
    assert.deepEqual(missing, [], 'add a line to ACTIONS: the words for its work-log row, or null when it changes nothing');
  });

  const UI: Array<[method: string, url: string, body: unknown, stack: string, says: RegExp]> = [
    ['PATCH', '/api/stacks/plain', { runbook: 'call me' }, 'plain', /^Saved the stack settings$/],
    ['POST', '/api/stacks/plain/lifecycle/restart', {}, 'plain', /^Ran compose restart on plain$/],
    ['POST', '/api/stacks/plain/containers/plain-app/restart', {}, 'plain', /^Ran docker restart on container plain-app$/],
    ['POST', '/api/stacks/plain/lifecycle/recreate', {}, 'plain', /^Ran compose recreate on plain$/],
    ['POST', '/api/stacks/plain/hold/clear', {}, 'plain', /^Asked to clear a hold; there was none$/],
    ['POST', '/api/images/pin', { ref: 'busybox:1.36', pinned: true }, 'system', /^Changed the pinned images$/],
    ['POST', '/api/queue', { stackName: 'plain', kind: 'manual-task', summary: 'look' }, 'system', /^Queued a job$/],
    ['PATCH', '/api/settings', { heartbeatUrl: 'http://up.example.invalid/s3cret' }, 'system', /^Changed settings: heartbeatUrl$/],
    ['POST', '/api/operator-keys', { name: 'ci', scope: 'read' }, 'system', /^Created Operator API key "ci"/],
  ];
  for (const [method, url, body, stack, says] of UI)
    it(`UI ${method} ${url}: one row, with the signed-in username`, async (t) => {
      const r = await protectedRig(t);
      const { status, text, rows } = await rowsOf(r, () => r.ui(method, url, body));
      assert.ok(status < 300, `answered ${status}: ${text}`);
      assert.deepEqual(rows.map((l) => [l.stackName, l.actorDetail]), [[stack, 'admin']]);
      assert.match(rows[0]!.summary, says);
      assert.ok(!JSON.stringify(rows).includes('s3cret'), 'a setting is named, its value is not written down');
    });

  const KEY: Array<[method: string, url: string, body: unknown, says: RegExp]> = [
    ['POST', '/api/v1/stacks/plain/up', {}, /^Ran compose up$/],
    ['POST', '/api/v1/stacks/plain/restart', {}, /^Ran compose restart$/],
    ['PATCH', '/api/v1/stacks/plain', { runbook: 'x' }, /updated stack settings for plain$/],
    ['PUT', '/api/v1/stacks/plain/file', { path: 'docker-compose.yml', content: 'services:\n  app:\n    image: busybox:1.36\n' }, /^Edited a file$/],
  ];
  for (const [method, url, body, says] of KEY)
    it(`operator API ${method} ${url}: one row, with the key's name`, async (t) => {
      const r = await protectedRig(t, { composeConfigValidate: async () => ({ ok: true, services: ['app'], images: {} }) as never });
      const { status, text, rows } = await rowsOf(r, () => r.operator(method, url, body));
      assert.ok(status < 300, `answered ${status}: ${text}`);
      assert.deepEqual(rows.map((l) => [l.stackName, l.actor, l.actorDetail]), [['plain', 'user', 'key:c02']]);
      assert.match(rows[0]!.summary, says);
    });

  it('a failed action of a key is one error row with the key and the reason', async (t) => {
    const r = await protectedRig(t, { composeRestart: async () => { throw new Error('no such image'); } });
    t.mock.method(console, 'error', () => undefined);
    const { status, rows } = await rowsOf(r, () => r.operator('POST', '/api/v1/stacks/plain/restart', {}));
    assert.equal(status, 500);
    assert.deepEqual(rows.map((l) => [l.stackName, l.outcome, l.actorDetail, l.summary]), [['plain', 'error', 'key:c02', 'POST /stacks/plain/restart failed (500)']]);
  });

  it('a preview, a refresh, a test result and an unchanged setting add no row', async (t) => {
    const r = await protectedRig(t);
    const keep = r.db.getSettings().defaultRetentionCount;
    for (const [method, url, body] of [
      ['POST', '/api/stats/refresh', {}],
      ['PATCH', '/api/settings', { defaultRetentionCount: keep }],
      ['PATCH', '/api/settings', { ntfyStatus: { ok: true, at: new Date().toISOString(), message: 'Delivered.' } }],
    ] as const) {
      const { status, rows } = await rowsOf(r, () => r.ui(method, url, body));
      assert.ok(status < 300, `${url} answered ${status}`);
      assert.deepEqual(rows, [], url);
    }
  });

  it('a watcher delivery, an agent and a timer are each named', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ watcherWebhookSecret: 'hook' });
    r.db.updateStack('vault', { tier: 'auto-all' });
    const hook = await rowsOf(r, () =>
      r.built.app.request('/api/webhooks/watcher/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Quietus-Secret': 'hook' },
        body: JSON.stringify({ containerName: 'vault-web', currentTag: '1.25.0', newTag: '1.26.0' }),
      }),
    );
    assert.deepEqual([hook.status, hook.rows.map((l) => l.actorDetail)], [200, ['watcher:custom']]);
    r.db.updateStack('plain', { apiTier: 'L3' });
    Reflect.set(r.worker, 'activeToken', { token: 'agent-tok', stackName: 'plain', queueId: 'q1' });
    const agent = await rowsOf(r, () => r.agent({ stack: 'plain', action: 'compose.up', params: {} }));
    // no job id: with one, the worker would take this row for the agent's closing report
    assert.deepEqual(agent.rows.map((l) => [l.actor, l.actorDetail, l.queueId, l.summary]), [['agent', 'agent', null, 'Ran compose.up']], agent.text);
    const looked = await rowsOf(r, () => r.agent({ stack: 'plain', action: 'health.check', params: {} }));
    assert.deepEqual([looked.status, looked.rows], [200, []], looked.text);
    const timer = await rowsOf(r, () => {
      r.db.addWorkLog({ queueId: null, stackName: 'plain', actor: 'quietus', provider: null, outcome: 'info', summary: 'by itself', details: null });
      return new Response();
    });
    assert.deepEqual(timer.rows.map((l) => l.actorDetail), ['scheduler']);
  });

  it('a database from before opens, and its rows say nothing about who', (t) => {
    const file = path.join(tmpDir(t, 'quietus-u05-'), 'quietus.db');
    const old = new QuietusDB(file);
    old.addWorkLog({ queueId: null, stackName: 'plain', actor: 'user', provider: null, outcome: 'info', summary: 'old', details: null });
    old.sqlite.close();
    const raw = new DatabaseSync(file);
    raw.exec('ALTER TABLE work_logs DROP COLUMN actor_detail; ALTER TABLE work_logs DROP COLUMN tally');
    raw.close();
    const db = new QuietusDB(file);
    assert.deepEqual(db.listWorkLogs().map((l) => [l.summary, l.actorDetail]), [['old', null]]);
    assert.equal(db.weekCounts('').updates, 0);
  });
});

describe('U05: the weekly digest', () => {
  const START = new Date('2026-03-02T08:00:00.000Z');
  const at = (days: number) => new Date(START.getTime() + days * 86_400_000);

  function week(t: TestContext, settings: Partial<QuietusSettings> = {}) {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-u05-'), 'quietus.db'));
    db.updateSettings({ weeklyDigest: true, ntfyUrl: 'http://ntfy.example.invalid/q', ...settings });
    const sent: Array<{ title: string; text: string; priority: string }> = [];
    const reply = { status: 200 };
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const h = init?.headers as Record<string, string>;
      sent.push({ title: h.Title!, text: String(init?.body), priority: h.Priority! });
      return new Response(null, { status: reply.status });
    };
    return { db, sent, reply, tick: (days: number) => digestTick(db, at(days), { fetch, delay: async () => undefined }) };
  }

  /** One finished week: rows on day 3, and one of each from before it began. */
  function fill(db: QuietusDB) {
    const log = (outcome: WorkLogEntry['outcome'], when: Date, extra: Partial<Parameters<QuietusDB['addWorkLog']>[0]> = {}) => {
      const e = db.addWorkLog({ queueId: null, stackName: 'plain', actor: 'quietus', provider: null, outcome, summary: outcome, details: null, ...extra });
      db.sqlite.prepare('UPDATE work_logs SET created_at = ? WHERE id = ?').run(when.toISOString(), e.id);
    };
    for (const day of [-1, 3]) {
      log('updated', at(day));
      log('rolled-back', at(day));
      log('info', at(day), { tally: 'backup-verified' });
      log('info', at(day), { tally: 'reclaimed:1200000000' });
    }
    log('updated', at(3));
    log('updated', at(3), { actor: 'agent' }); // the agent's closing row for an update the updater logged
    log('rollback-failed', at(3));
    log('info', at(3), { tally: 'reclaimed:34000000' });
    const job = db.enqueue({ stackName: 'plain', kind: 'manual-task', summary: 'look' });
    db.updateQueueItem(job!.id, { status: 'resolved', providerUsed: 'claude', finishedAt: at(3).toISOString() });
  }

  it('a week after it is switched on, one quiet message with the hand-counted numbers; then nothing for a week', async (t) => {
    const w = week(t);
    await w.tick(0);
    fill(w.db);
    await w.tick(6.9);
    assert.equal(w.sent.length, 0);
    await w.tick(7);
    assert.deepEqual(w.sent, [
      {
        title: 'Quietus: the past week',
        text: 'From 2026-03-02 to 2026-03-09\nUpdates applied: 2\nRollbacks: 2 (1 failed)\nAgent jobs: 1\nBackups verified: 1\nSpace reclaimed: 1.2 GB',
        priority: 'default',
      },
    ]);
    await w.tick(13.9);
    assert.equal(w.sent.length, 1);
    await w.tick(14);
    assert.equal(w.sent[1]!.text, 'From 2026-03-09 to 2026-03-16\nUpdates applied: 0\nRollbacks: 0\nAgent jobs: 0\nBackups verified: 0\nSpace reclaimed: 0 B');
  });

  it('off is the default and sends nothing; switched on again, the week starts over', async (t) => {
    const w = week(t);
    assert.equal(new QuietusDB(path.join(tmpDir(t, 'quietus-u05-'), 'q.db')).getSettings().weeklyDigest, false);
    await w.tick(0);
    w.db.updateSettings({ weeklyDigest: false });
    await w.tick(8);
    w.db.updateSettings({ weeklyDigest: true });
    await w.tick(9);
    await w.tick(15);
    assert.equal(w.sent.length, 0);
    await w.tick(16);
    assert.match(w.sent[0]!.text, /^From 2026-03-11 to 2026-03-18\n/);
  });

  it('one that reached nobody is on the banner, and is tried again a day later with the whole time in it', async (t) => {
    const w = week(t);
    await w.tick(0);
    w.reply.status = 500;
    await w.tick(7);
    assert.equal(w.sent.length, 3, 'three attempts');
    assert.deepEqual(w.db.getOverviewMetrics().notifyFailing, ['ntfy']);
    assert.match(w.db.listWorkLogs()[0]!.summary, /^The weekly summary did not reach ntfy after 3 attempts: HTTP 500$/);
    await w.tick(7.5);
    assert.equal(w.sent.length, 3);
    w.reply.status = 200;
    await w.tick(8.1);
    assert.equal(w.sent.length, 4);
    assert.match(w.sent[3]!.text, /^From 2026-03-02 to 2026-03-10\n/);
  });

  it('with no channel set nothing is tried', async (t) => {
    const w = week(t, { ntfyUrl: '' });
    await w.tick(0);
    await w.tick(20);
    assert.deepEqual([w.sent, w.db.listWorkLogs()], [[], []]);
  });

  it("Docker's own total is read, and output without one counts as nothing", () => {
    assert.deepEqual(['Total reclaimed space: 1.2GB', 'x\nTotal reclaimed space: 512kB\n', 'Total reclaimed space: 0B', 'Kept 2'].map(reclaimedBytes), [1.2e9, 512e3, 0, 0]);
  });
});
