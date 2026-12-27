import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { ALERT_CHANNELS } from '../src/shared/alert-channels.js';
import type { QuietusSettings } from '../src/shared/types.js';
import { QuietusDB } from '../src/server/db.js';
import { type EscalationPayload, sendEscalationNotification } from '../src/server/notify.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/** U08: each channel's request, as a real HTTP server receives it. */
const PAYLOAD: EscalationPayload = { stackName: 'media', tier: 'auto-all', reason: 'Health check failed', workLogSummary: 'The disk is full', uiUrl: 'http://quietus.example.invalid/' };
const LINK = 'http://quietus.example.invalid/#/stacks/media';

interface Got {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function rig(t: TestContext, reply: { status: number; headers?: Record<string, string> } = { status: 200 }) {
  const got: Got[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (d: string) => (body += d)).on('end', () => {
      got.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.writeHead(reply.status, reply.headers).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const db = new QuietusDB(path.join(tmpDir(t, 'quietus-u08-'), 'quietus.db'));
  const send = (settings: Partial<QuietusSettings>, payload = PAYLOAD) => {
    db.updateSettings(settings);
    return sendEscalationNotification(db.getSettings(), payload, { db, delay: async () => undefined });
  };
  return { got, base, db, send };
}

describe('U08: ntfy, Gotify and Apprise get the request they expect', () => {
  it('ntfy: a POST to the topic with title, priority, click and token headers, and plain text', async (t) => {
    const r = await rig(t);
    await r.send({ ntfyUrl: `${r.base}/my-topic`, ntfyToken: 'tk_abc' });
    assert.equal(r.got.length, 1);
    const [g] = r.got;
    assert.deepEqual([g!.method, g!.url], ['POST', '/my-topic']);
    assert.deepEqual([g!.headers.title, g!.headers.priority, g!.headers.click, g!.headers.authorization], ['Quietus: media needs you', 'high', LINK, 'Bearer tk_abc']);
    assert.equal(g!.body, 'Health check failed\n\nAgent report: The disk is full');
  });

  it('ntfy: a public topic is sent no Authorization header', async (t) => {
    const r = await rig(t);
    await r.send({ ntfyUrl: `${r.base}/my-topic` });
    assert.equal(r.got[0]!.headers.authorization, undefined);
  });

  it('ntfy: a long report in a wide script stays under the 4,096 bytes where ntfy makes it a file', async (t) => {
    const r = await rig(t);
    await r.send({ ntfyUrl: `${r.base}/my-topic` }, { ...PAYLOAD, reason: '\u6f22'.repeat(9000) });
    assert.ok(Buffer.byteLength(r.got[0]!.body) < 4096);
  });

  it('Gotify: a POST to /message with the app token header and a tap that opens the stack', async (t) => {
    const r = await rig(t);
    await r.send({ gotifyUrl: `${r.base}/`, gotifyToken: 'A1b2' });
    const [g] = r.got;
    assert.deepEqual([g!.method, g!.url, g!.headers['x-gotify-key'], g!.headers['content-type']], ['POST', '/message', 'A1b2', 'application/json']);
    assert.deepEqual(JSON.parse(g!.body), {
      title: 'Quietus: media needs you',
      message: 'Health check failed\n\nAgent report: The disk is full',
      priority: 8,
      extras: { 'client::notification': { click: { url: LINK } } },
    });
  });

  it('Apprise: a POST with title, body (the link in it) and type', async (t) => {
    const r = await rig(t);
    await r.send({ appriseUrl: `${r.base}/notify/my-key` });
    const [g] = r.got;
    assert.deepEqual([g!.method, g!.url, g!.headers['content-type']], ['POST', '/notify/my-key', 'application/json']);
    assert.deepEqual(JSON.parse(g!.body), { title: 'Quietus: media needs you', body: `Health check failed\n\nAgent report: The disk is full\n\n${LINK}`, type: 'warning' });
  });

  it('Apprise: 424 (nothing behind the key took it) is a failure, on the banner', async (t) => {
    const r = await rig(t, { status: 424 });
    await r.send({ appriseUrl: `${r.base}/notify/my-key` });
    assert.equal(r.db.getSettings().appriseStatus?.message, 'HTTP 424');
    assert.deepEqual(r.db.getOverviewMetrics().notifyFailing, ['Apprise']);
  });

  it('a push address that redirects is a failure that says so, and the token goes nowhere else', async (t) => {
    const r = await rig(t, { status: 301, headers: { location: '/elsewhere' } });
    await r.send({ gotifyUrl: r.base, gotifyToken: 'A1b2' });
    assert.ok(r.got.every((g) => g.url === '/message'));
    assert.match(r.db.getSettings().gotifyStatus?.message ?? '', /redirects/);
  });

  it('a token fetch refuses is never written down', async (t) => {
    const r = await rig(t);
    await r.send({ ntfyUrl: `${r.base}/my-topic`, ntfyToken: 'tk_sec\u2028ret' });
    assert.equal(r.got.length, 0);
    assert.equal(r.db.getSettings().ntfyStatus?.ok, false);
    assert.doesNotMatch(JSON.stringify([r.db.listWorkLogs(10), r.db.getSettings().ntfyStatus]), /tk_sec/);
  });

  it('a new token starts with no result: the old one was measured with the old token', async (t) => {
    const r = await rig(t);
    await r.send({ gotifyUrl: r.base, gotifyToken: 'A1b2' });
    assert.equal(r.db.getSettings().gotifyStatus?.ok, true);
    r.db.updateSettings({ gotifyToken: 'other' });
    assert.equal(r.db.getSettings().gotifyStatus, null);
  });

  it('an import preview never shows an address or a token', async (t) => {
    const r = await protectedRig(t);
    const settings = { ...r.db.getSettings(), ntfyUrl: 'https://ntfy.example.invalid/SECRET', ntfyToken: 'SECRET', gotifyToken: 'SECRET', appriseUrl: 'http://a.invalid/notify/SECRET', heartbeatUrl: 'http://k.invalid/SECRET' };
    const res = await r.ui('POST', '/api/config/import/preview', { settings, stacks: [] });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(text, /ntfyToken/);
    assert.doesNotMatch(text, /SECRET/);
  });

  for (const ch of ALERT_CHANNELS) {
    it(`Test sends one message to ${ch.id} and keeps the result`, async (t) => {
      const h = await rig(t);
      const r = await protectedRig(t);
      r.db.updateSettings({ [ch.url]: `${h.base}/x` });
      const res = await r.ui('POST', '/api/notifications/test', { target: ch.id });
      assert.equal(res.status, 200);
      assert.equal(h.got.length, 1);
      assert.equal(r.db.getSettings()[ch.status]?.ok, true);
    });
  }
});
