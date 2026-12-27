import assert from 'node:assert/strict';
import { defaultSettings } from '../src/server/db.js';
import { describe, it } from 'node:test';
import { sendEscalationNotification } from '../src/server/notify.js';
import { protectedRig } from './helpers/protected-rig.js';

// p17 X12: an escalated job gets Retry and Dismiss, on the queue page and on the Overview.
// p17 X10/U08: an alert that names a stack links straight to that stack (#/stacks/<name>).

async function escalated(r: Awaited<ReturnType<typeof protectedRig>>, stack = 'plain') {
  const item = r.db.enqueue({ stackName: stack, kind: 'health-fix', summary: 'plain is unhealthy', actor: 'admin' });
  assert.ok(item);
  r.db.updateQueueItem(item.id, { status: 'escalated', lastError: 'did not recover', finishedAt: new Date().toISOString() });
  return item.id;
}

describe('p17 X12: Retry and Dismiss on an escalated job', () => {
  it('Dismiss closes the escalated job, writes a work log line and keeps the row', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r);
    const res = await r.ui('POST', `/api/queue/${id}/dismiss`);
    assert.equal(res.status, 200);
    const row = r.db.listQueue(50).find((q) => q.id === id);
    assert.equal(row?.status, 'cancelled');
    assert.ok(r.db.listWorkLogs(20).some((l) => l.queueId === id && /dismiss/i.test(l.summary)));
  });

  it('Retry queues a fresh job for the same stack and kind and closes the old one', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r);
    const res = await r.ui('POST', `/api/queue/${id}/retry`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { item: { id: string; status: string; stackName: string; kind: string } };
    assert.notEqual(body.item.id, id);
    assert.equal(body.item.stackName, 'plain');
    assert.equal(body.item.kind, 'health-fix');
    assert.equal(r.db.listQueue(50).find((q) => q.id === id)?.status, 'cancelled');
    assert.ok(['pending', 'running'].includes(r.db.listQueue(50).find((q) => q.id === body.item.id)?.status ?? ''));
  });

  it('refuses an item that is not escalated, and an unknown id', async (t) => {
    const r = await protectedRig(t);
    const item = r.db.enqueue({ stackName: 'plain', kind: 'health-fix', summary: 'x', actor: 'admin' });
    assert.ok(item);
    for (const verb of ['retry', 'dismiss']) {
      assert.equal((await r.ui('POST', `/api/queue/${item.id}/${verb}`)).status, 409);
      assert.equal((await r.ui('POST', `/api/queue/nope/${verb}`)).status, 404);
    }
  });

  it('Retry on a stack that is now protected is refused and the old job stays escalated', async (t) => {
    const r = await protectedRig(t);
    const id = await escalated(r, 'vault');
    const res = await r.ui('POST', `/api/queue/${id}/retry`);
    assert.equal(res.status, 403);
    assert.equal(r.db.listQueue(50).find((q) => q.id === id)?.status, 'escalated');
  });
});

describe('p17 U08: an alert links to the stack', () => {
  it('the Discord embed and the generic body carry the stack deep link', async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const settings = {
      ...defaultSettings(),
      discordWebhookUrl: 'https://discord.example.invalid/api/webhooks/1/x',
      genericWebhookUrl: 'https://hooks.example.invalid/y',
    };
    await sendEscalationNotification(
      settings,
      { stackName: 'my stack', containerName: null, tier: 'standard', reason: 'r', uiUrl: 'http://quietus.example.invalid' } as never,
      { fetch: fetchFn, delay: async () => undefined },
    );
    const text = JSON.stringify(sent);
    assert.match(text, /http:\/\/quietus\.example\.invalid\/#\/stacks\/my%20stack/);
  });
});
