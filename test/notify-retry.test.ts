import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { type EscalationPayload, sendEscalationNotification } from '../src/server/notify.js';
import { StackUpdater } from '../src/server/updater.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R26: an alert that does not arrive is retried, written down and shown. Both channels are configured; `answers` says
 * what each one replies, attempt by attempt (a number is an HTTP status, 'down' is a network error; the last entry
 * repeats). Nothing sleeps: the delay is injected and only recorded.
 */
const DISCORD = 'https://discord.example.invalid/api/webhooks/1/token-abc';
const GENERIC = 'https://hooks.example.invalid/quietus';
const PAYLOAD: EscalationPayload = { stackName: 'media', tier: 'auto-all', reason: 'Health check failed', uiUrl: 'http://quietus.example.invalid' };

type Answer = number | 'down';

function rig(t: TestContext, answers: { discord: Answer[]; generic: Answer[] }) {
  const db = new QuietusDB(path.join(tmpDir(t, 'quietus-r26-'), 'quietus.db'));
  db.updateSettings({ discordWebhookUrl: DISCORD, genericWebhookUrl: GENERIC });
  const posts: { discord: string[]; generic: string[] } = { discord: [], generic: [] };
  const delays: number[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const channel = String(url) === DISCORD ? 'discord' : 'generic';
    const answer = answers[channel][Math.min(posts[channel].length, answers[channel].length - 1)]!;
    posts[channel].push(String(init?.body));
    if (answer === 'down') throw new TypeError(`fetch failed for ${String(url)}`);
    return new Response(null, { status: answer });
  }) as typeof fetch;
  const deps = { db, fetch: fakeFetch, delay: async (ms: number) => void delays.push(ms) };
  const send = () => sendEscalationNotification(db.getSettings(), PAYLOAD, deps);
  /** The work-log rows about an alert that did not arrive. */
  const failureRows = () => db.listWorkLogs(50).filter((l) => /did not reach/.test(l.summary));
  return { db, posts, delays, send, failureRows, fakeFetch };
}

describe('R26: an alert that does not arrive is retried, written down and shown', () => {
  it('a channel that answers 404 is tried three times', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });

    await r.send();

    assert.equal(r.posts.discord.length, 3);
  });

  it('the attempts wait longer each time, through the injected delay', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });

    await r.send();

    assert.deepEqual(r.delays, [1000, 3000]);
  });

  it('a channel that answers 404 leaves one work-log row that names the channel and the answer', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });

    await r.send();

    const rows = r.failureRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.outcome, 'error');
    assert.equal(rows[0]!.stackName, 'media');
    assert.match(rows[0]!.summary, /Discord.*3 attempts.*HTTP 404/);
  });

  it('a channel that answers 404 sets the banner flag', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });

    await r.send();

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['Discord']);
  });

  it('the second channel still receives the message when the first answers 404', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });

    await r.send();

    assert.equal(r.posts.generic.length, 1);
    assert.equal((JSON.parse(r.posts.generic[0]!) as { event: string; stackName: string }).event, 'quietus.escalation');
  });

  it('the first channel still receives the message when the second cannot be reached', async (t) => {
    const r = rig(t, { discord: [204], generic: ['down'] });

    await r.send();

    assert.equal(r.posts.discord.length, 1);
    assert.equal(r.posts.generic.length, 3);
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['the generic webhook']);
  });

  it('an attempt that gets through on the third try is a delivery: no row, no banner', async (t) => {
    const r = rig(t, { discord: [500, 'down', 204], generic: [200] });

    await r.send();

    assert.equal(r.posts.discord.length, 3);
    assert.deepEqual(r.failureRows(), []);
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });

  it('the banner flag stays until a notification on that channel succeeds', async (t) => {
    const answers: { discord: Answer[]; generic: Answer[] } = { discord: [404], generic: [200] };
    const r = rig(t, answers);
    await r.send();
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['Discord']);

    answers.discord = [204];
    r.posts.discord.length = 0;
    await r.send();

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });

  it('the work-log row and the stored status never hold the webhook URL (its path is a secret)', async (t) => {
    const r = rig(t, { discord: ['down'], generic: [200] });

    await r.send();

    const stored = JSON.stringify([r.failureRows(), r.db.getSettings().discordWebhookStatus]);
    assert.equal(r.failureRows().length, 1);
    assert.doesNotMatch(stored, /token-abc/);
  });

  it('a channel removed from the settings is no longer in the banner', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });
    await r.send();

    r.db.updateSettings({ discordWebhookUrl: '' });

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });

  it('review: a webhook URL that is changed forgets the failed status of the old one', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });
    await r.send();

    r.db.updateSettings({ discordWebhookUrl: 'https://discord.example.invalid/api/webhooks/2/other' });

    assert.equal(r.db.getSettings().discordWebhookStatus, null);
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });

  it('review: a webhook URL that is removed and put back does not bring the old failed status with it', async (t) => {
    const r = rig(t, { discord: [200], generic: [404] });
    await r.send();
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['the generic webhook']);

    r.db.updateSettings({ genericWebhookUrl: '' });
    r.db.updateSettings({ genericWebhookUrl: GENERIC });

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });

  it('review: saving the settings with the same URL keeps the failed status', async (t) => {
    const r = rig(t, { discord: [404], generic: [200] });
    await r.send();

    r.db.updateSettings({ ...r.db.getSettings(), theme: r.db.getSettings().theme });

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['Discord']);
  });

  it('review: the Settings test of a webhook URL that does not parse stores no URL in the status it keeps or returns', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ discordWebhookUrl: 'discord.example.invalid/api/webhooks/1/token-abc' });

    const res = await r.ui('POST', '/api/notifications/test', { target: 'discord' });

    // The reply also carries the settings, whose URL field is the URL itself: the status is what must not repeat it.
    const body = (await res.json()) as { status: unknown };
    assert.equal(r.db.getSettings().discordWebhookStatus?.ok, false);
    assert.doesNotMatch(JSON.stringify([body.status, r.db.getSettings().discordWebhookStatus]), /token-abc/);
  });

  it("the updater's own alerts record to its database: one that arrives clears the banner flag", async (t) => {
    const answers: { discord: Answer[]; generic: Answer[] } = { discord: [404], generic: [200] };
    const r = rig(t, answers);
    await r.send();
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['Discord']);
    const dir = tmpDir(t, 'quietus-r26-up-');
    const docker = new UnlockedFakeDocker({});
    const updater = new StackUpdater(r.db, docker, new BackupManager(r.db, docker, path.join(dir, 'backups')), path.join(dir, 'stacks'));
    // The updater's default sender, with the network taken out (a delivery waits for nothing).
    answers.discord = [204];
    t.mock.method(globalThis, 'fetch', r.fakeFetch);

    await updater.escalate(PAYLOAD, 'update-failed');

    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, []);
  });
});
