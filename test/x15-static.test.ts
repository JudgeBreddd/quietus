import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { after, describe, it } from 'node:test';
import { Hono } from 'hono';
import { mountClient } from '../src/server/static.js';

// X15: the built client is served compressed, cached by hash, and a missing script is a 404.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-static-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const dist = path.join(root, 'client');
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
const script = `export const x = ${JSON.stringify('quiet '.repeat(2000))};\n`;
fs.writeFileSync(path.join(dist, 'assets', 'index-abc123.js'), script);
fs.writeFileSync(path.join(dist, 'index.html'), `<!doctype html><html><body><div id="root"></div><!-- ${'pad '.repeat(500)} --></body></html>`);

function build(): Hono {
  const app = new Hono();
  // Registered before the client, as createApp's API routes are: it must stay uncompressed.
  app.get('/api/big', (c) => c.json({ text: 'quiet '.repeat(2000) }));
  mountClient(app, dist);
  return app;
}
const gz = { 'Accept-Encoding': 'gzip' };

describe('static client (X15)', () => {
  it('serves a hashed script compressed, cached for a year and immutable', async () => {
    const res = await build().request('/assets/index-abc123.js', { headers: gz });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    const cache = res.headers.get('cache-control') ?? '';
    assert.match(cache, /immutable/);
    assert.match(cache, /max-age=31536000/);
    assert.equal(gunzipSync(Buffer.from(await res.arrayBuffer())).toString(), script);
  });

  it('answers a missing file under /assets with 404, not the HTML page', async () => {
    const res = await build().request('/assets/nope.js', { headers: gz });
    assert.equal(res.status, 404);
    assert.ok(!(res.headers.get('content-type') ?? '').includes('html'));
  });

  it('serves index.html compressed and never cached, for / and for a client route', async () => {
    for (const url of ['/', '/stacks']) {
      const res = await build().request(url, { headers: gz });
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get('content-encoding'), 'gzip', url);
      assert.equal(res.headers.get('cache-control'), 'no-cache', url);
      assert.match(gunzipSync(Buffer.from(await res.arrayBuffer())).toString(), /id="root"/);
    }
  });

  it('leaves a route registered before the client uncompressed', async () => {
    const res = await build().request('/api/big', { headers: gz });
    assert.equal(res.headers.get('content-encoding'), null);
  });
});
