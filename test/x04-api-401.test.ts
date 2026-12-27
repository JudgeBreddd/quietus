import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { api, setSessionEndedHandler } from '../src/client/lib/api.js';

// X04: a 401 on any call is the session ending. One place (apiFetch) tells the app, once, however many calls were in flight.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSessionEndedHandler(null);
});

function answer(status: number, body: unknown = { error: 'unauthorized' }): void {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
}

describe('X04: the api helper on a 401', () => {
  it('calls the sign-out handler once for several calls in flight, and the calls still reject', async () => {
    answer(401);
    let called = 0;
    setSessionEndedHandler(() => {
      called++;
    });
    const results = await Promise.allSettled([api.overview(), api.stacks(), api.queue(), api.settings()]);
    assert.equal(called, 1);
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'rejected', 'rejected']);
  });

  it('a wrong password (a 401 from the login call) is not a session ending', async () => {
    answer(401, { error: 'Invalid username or password' });
    let called = 0;
    setSessionEndedHandler(() => {
      called++;
    });
    await assert.rejects(() => api.login('a', 'b'), /Invalid username or password/);
    assert.equal(called, 0);
  });

  it('after a good login the handler works again for the next session', async () => {
    let called = 0;
    setSessionEndedHandler(() => {
      called++;
    });
    answer(401);
    await api.overview().catch(() => undefined);
    answer(200, { username: 'admin' });
    await api.login('admin', 'pw');
    answer(401);
    await api.overview().catch(() => undefined);
    assert.equal(called, 2);
  });

  it('a 500 is not a session ending', async () => {
    answer(500, { error: 'boom' });
    let called = 0;
    setSessionEndedHandler(() => {
      called++;
    });
    await assert.rejects(() => api.overview(), /boom/);
    assert.equal(called, 0);
  });
});
