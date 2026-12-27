import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fetchWudUpdates } from '../src/server/watchers.js';

// The WUD password lives in the stack's .env, not in the settings URL.
async function authSent(url: string, env: Record<string, string | undefined>): Promise<{ auth: string | undefined; hit: string }> {
  const saved = { u: process.env.QUIETUS_WUD_USERNAME, p: process.env.QUIETUS_WUD_PASSWORD, fetch: globalThis.fetch };
  process.env.QUIETUS_WUD_USERNAME = env.u;
  process.env.QUIETUS_WUD_PASSWORD = env.p;
  if (env.u === undefined) delete process.env.QUIETUS_WUD_USERNAME;
  if (env.p === undefined) delete process.env.QUIETUS_WUD_PASSWORD;
  let seen: { auth: string | undefined; hit: string } = { auth: undefined, hit: '' };
  globalThis.fetch = (async (input: string, init?: { headers?: Record<string, string> }) => {
    seen = { auth: init?.headers?.Authorization, hit: String(input) };
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    await fetchWudUpdates(url);
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [['QUIETUS_WUD_USERNAME', saved.u], ['QUIETUS_WUD_PASSWORD', saved.p]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return seen;
}
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

describe('WUD credentials', () => {
  it('a URL without credentials uses QUIETUS_WUD_USERNAME and QUIETUS_WUD_PASSWORD', async () => {
    const s = await authSent('http://wud:3000', { u: 'op', p: 's3cret' });
    assert.equal(s.auth, basic('op', 's3cret'));
    assert.equal(s.hit, 'http://wud:3000/api/containers');
  });

  it('credentials in the URL still win, and never reach the request URL', async () => {
    const s = await authSent('http://me:pw@wud:3000', { u: 'op', p: 's3cret' });
    assert.equal(s.auth, basic('me', 'pw'));
    assert.doesNotMatch(s.hit, /pw/);
  });

  it('no credentials anywhere: no Authorization header', async () => {
    const s = await authSent('http://wud:3000', {});
    assert.equal(s.auth, undefined);
  });
});
