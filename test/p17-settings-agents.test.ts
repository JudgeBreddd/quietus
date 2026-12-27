import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { api } from '../src/client/lib/api.js';
import { getStackStatus } from '../src/client/views/stacks/shared.js';
import type { QuietusSettings, StackRecord } from '../src/shared/types.js';
import { protectedRig } from './helpers/protected-rig.js';
import { makeStack } from './helpers/make-stack.js';

// p17 branch 7 (X13, X14 and the carried P3s): the server and client pieces a browser test cannot pin down cheaply.

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
function answer(status: number, body: unknown): void {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
}

describe('X13: errors are plain sentences', () => {
  it('a wrong password says "Wrong username or password", not the server code', async () => {
    answer(401, { error: 'invalid-credentials' });
    await assert.rejects(() => api.login('admin', 'nope'), (e: Error) => e.message === 'Wrong username or password');
  });

  it('a setup form the server refuses says what is wrong, not the server code', async () => {
    answer(400, { error: 'invalid-credentials' });
    await assert.rejects(() => api.setup('a', 'short'), (e: Error) => /at least 2 characters.*at least 8/.test(e.message) && !/invalid-credentials/.test(e.message));
  });

  it('Test Alert with an empty URL tells the operator what to do', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/notifications/test', { target: 'discord' });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? '', /Paste a Discord webhook URL/);
    const generic = (await (await r.ui('POST', '/api/notifications/test', { target: 'generic' })).json()) as { error?: string };
    assert.match(generic.error ?? '', /Paste a generic webhook URL/);
  });
});

describe('X13: config import preview (a dry run on the server)', () => {
  async function exported(r: Awaited<ReturnType<typeof protectedRig>>) {
    return JSON.parse(JSON.stringify(r.db.exportConfig())) as { exportedAt: string; settings: QuietusSettings; stacks: Array<Record<string, unknown>> };
  }

  it('lists what would change, names new stacks, hides secret values, and writes nothing', async (t) => {
    const r = await protectedRig(t);
    const doc = await exported(r);
    const before = r.db.getSettings().defaultRetentionCount;
    doc.settings.defaultRetentionCount = before + 4;
    doc.settings.watcherWebhookSecret = 'a-brand-new-secret-value';
    const plain = doc.stacks.find((s) => s.name === 'plain');
    assert.ok(plain);
    plain.runbook = 'Restart the web service first.';
    doc.stacks.push({ name: 'brand-new', tier: 'pinned' });
    const secretBefore = r.db.getSettings().watcherWebhookSecret;

    const res = await r.ui('POST', '/api/config/import/preview', doc);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('a-brand-new-secret-value'), 'a secret value is never echoed');
    assert.ok(!text.includes(secretBefore), 'nor is the old one');
    const body = JSON.parse(text) as {
      settings: Array<{ key: string; from?: unknown; to?: unknown; secret?: boolean }>;
      stacks: Array<{ name: string; isNew: boolean; fields: Array<{ field: string; from?: unknown; to?: unknown }> }>;
    };
    assert.deepEqual(body.settings.map((c) => c.key).sort(), ['defaultRetentionCount', 'watcherWebhookSecret']);
    const retention = body.settings.find((c) => c.key === 'defaultRetentionCount');
    assert.deepEqual([retention?.from, retention?.to], [before, before + 4]);
    assert.equal(body.settings.find((c) => c.key === 'watcherWebhookSecret')?.secret, true);
    assert.deepEqual(body.stacks.map((s) => s.name).sort(), ['brand-new', 'plain']);
    assert.equal(body.stacks.find((s) => s.name === 'brand-new')?.isNew, true);
    assert.deepEqual(body.stacks.find((s) => s.name === 'plain')?.fields.map((f) => f.field), ['runbook']);

    assert.equal(r.db.getSettings().defaultRetentionCount, before, 'a preview changes no setting');
    assert.equal(r.db.getSettings().watcherWebhookSecret, secretBefore);
    assert.equal(r.db.getStack('brand-new'), undefined, 'a preview adds no stack');
    assert.notEqual(r.db.getStack('plain')?.runbook, 'Restart the web service first.');
  });

  it('a changed webhook URL or test-result object is listed without its value', async (t) => {
    const r = await protectedRig(t);
    const doc = await exported(r);
    doc.settings.discordWebhookUrl = 'https://discord.com/api/webhooks/1/TOKEN-ABC-123';
    doc.settings.discordWebhookStatus = { ok: false, at: '2026-12-13T00:00:00Z', message: 'POST https://discord.com/api/webhooks/1/TOKEN-ABC-123 failed' };
    const text = await (await r.ui('POST', '/api/config/import/preview', doc)).text();
    assert.ok(!text.includes('TOKEN-ABC-123'), 'no part of the URL or the status text is echoed');
    const body = JSON.parse(text) as { settings: Array<{ key: string; secret?: boolean; from?: unknown; to?: unknown }> };
    for (const c of body.settings) assert.deepEqual([c.secret, c.from, c.to], [true, undefined, undefined], c.key);
    assert.deepEqual(body.settings.map((c) => c.key).sort(), ['discordWebhookStatus', 'discordWebhookUrl']);
  });

  it('an export of the current state changes nothing', async (t) => {
    const r = await protectedRig(t);
    const body = (await (await r.ui('POST', '/api/config/import/preview', await exported(r))).json()) as { settings: unknown[]; stacks: unknown[] };
    assert.deepEqual([body.settings, body.stacks], [[], []]);
  });

  it('refuses a document the real import would refuse, with the same words, and writes nothing', async (t) => {
    const r = await protectedRig(t);
    const bad = { settings: { maxBatchSize: 'nine' } };
    const preview = await r.ui('POST', '/api/config/import/preview', bad);
    const real = await r.ui('POST', '/api/config/import', bad);
    assert.equal(preview.status, 400);
    assert.deepEqual(await preview.json(), await real.json());
  });

  it('is behind the login like every other route', async (t) => {
    const r = await protectedRig(t);
    const res = await r.built.app.request('/api/config/import/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  });

  it('a protected stack is shown as kept, as the apply keeps it', async (t) => {
    const r = await protectedRig(t);
    const doc = await exported(r);
    const vault = doc.stacks.find((s) => s.name === 'vault');
    assert.ok(vault);
    vault.tags = [];
    const body = (await (await r.ui('POST', '/api/config/import/preview', doc)).json()) as { keptProtected: string[] };
    assert.deepEqual(body.keptProtected, ['vault']);
  });
});

describe('p17 carry (a): a held loose container is counted where its badge says', () => {
  it('a loose container on hold is an issue, like any held stack', () => {
    const held: StackRecord = makeStack({ name: 'loose-1', composeFile: null, hold: { reason: 'restore failed', since: new Date().toISOString() } });
    assert.equal(getStackStatus(held), 'issue');
    assert.equal(getStackStatus(makeStack({ name: 'loose-2', composeFile: null })), 'loose', 'a loose container that is not held stays loose');
  });
});
