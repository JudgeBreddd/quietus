import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { apiFor } from '../src/client/lib/api.js';
import { parseHash, stackHash, toHash } from '../src/client/lib/route.js';

const ID = 'ab'.repeat(16);

describe('the screen of another machine', () => {
  it('every call of its API goes to that machine, and none of this one does', async (t) => {
    const urls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => (urls.push(url), Response.json({})));
    for (const [machine, root] of [[ID, `/api/m/${ID}/`], [null, '/api/']] as const) {
      const calls = Object.entries(apiFor(machine));
      assert.ok(calls.length > 60);
      for (const [name, call] of calls) {
        urls.length = 0;
        await (call as (...a: unknown[]) => Promise<unknown>)('a', 'b', 'c', {});
        assert.equal(urls.length, 1, name);
        assert.ok(urls[0]!.startsWith(root), `${name} went to ${urls[0]}`);
        if (!machine) assert.ok(!urls[0]!.startsWith('/api/m/'), name);
      }
    }
  });

  it('a typed name sent again goes to the same machine, and the question names it', async (t) => {
    const { setConfirmNameAsker } = await import('../src/client/lib/api.js');
    const urls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => (urls.push(url), new Headers(init.headers).get('X-Confirm-Name') ? Response.json({ ok: true }) : Response.json({ code: 'confirm-name', stack: 'shop', action: 'stop' }, { status: 409 })));
    const asked: unknown[] = [];
    t.after(setConfirmNameAsker(async (r) => (asked.push(r), 'shop')));
    await apiFor(ID).lifecycleOp('shop', 'stop');
    assert.deepEqual(urls, [`/api/m/${ID}/stacks/shop/lifecycle/stop`, `/api/m/${ID}/stacks/shop/lifecycle/stop`]);
    assert.deepEqual(asked, [{ stack: 'shop', action: 'stop', machine: ID }]);
  });

  it('a refusal is a sentence, not its code', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'machine-level', message: 'This machine is set to "Only watch".' }, { status: 403 }));
    await assert.rejects(apiFor(ID).triggerBackup('shop'), { message: 'This machine is set to "Only watch".' });
  });

  it('only what belongs to this Quietus uses its own API by name; every other screen asks for its machine', () => {
    const root = path.join(process.cwd(), 'src/client');
    const own = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && /import \{[^}]*\bapi\b[^}]*\} from '@\/lib\/api'/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(own.sort(), ['App.tsx', 'lib/push.ts', 'views/MachineForms.tsx', 'views/MachinesView.tsx']);
  });

  it('the machine is part of the address, and one that is not an id is none', () => {
    const there = { machine: ID, view: 'stacks', stack: 'my shop', tab: 'files' } as const;
    assert.equal(toHash(there), `#/m/${ID}/stacks/my%20shop/files`);
    assert.deepEqual(parseHash(toHash(there)), there);
    assert.equal(stackHash(null, 'shop'), '#/stacks/shop');
    assert.deepEqual(parseHash('#/stacks/m'), { machine: null, view: 'stacks', stack: 'm', tab: 'policy' });
    for (const bad of ['../../auth', 'x', `${ID}0`, ID.toUpperCase()]) assert.equal(parseHash(`#/m/${encodeURIComponent(bad)}/stacks/shop`).machine, null);
    assert.deepEqual(parseHash(`#/m/${ID}/machines`), { machine: null, view: 'machines', stack: null, tab: 'policy' });
  });
});
