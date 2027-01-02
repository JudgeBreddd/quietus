import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { markFromLink } from '../src/server/levels.js';
import { Fleet, LOOK_LIMITS } from '../src/server/link/fleet.js';
import type { MachineView } from '../src/shared/machine-levels.js';
import { wholeApp } from './helpers/whole-app.js';

const ID = 'a'.repeat(32);
type Answer = (path: string, req: Request) => Response | Promise<Response>;

/** A main Quietus whose one other machine answers as `answer` says. */
function rig(t: TestContext, answer: Answer) {
  const main = wholeApp(t, {});
  main.db.sqlite.prepare("INSERT INTO machines (id, name, level, created_at, once_hash, once_until) VALUES (?, 'attic', 'everything', ?, '', 0)").run(ID, new Date().toISOString());
  const view: MachineView = { id: ID, name: 'attic', level: 'everything', createdAt: '', keyUntil: '', joinedAt: '', lastSeenAt: null, version: null, state: 'connected' };
  const link = { list: () => (main.link.store.get(ID) ? [view] : []), store: main.link.store, changed: (_: string) => undefined as void, pass: async (_: string, req: Request, path: string): Promise<Response> => says.answer(path, req) };
  const says = { answer };
  const told = { times: 0 };
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => void warned.push(m));
  const fleet = new Fleet(link, main.db.sqlite, () => ({ stacks: main.db.listStacks(), queue: [] }), () => void told.times++);
  return { main, view, link, fleet, told, warned, says, stale: () => main.db.sqlite.prepare("UPDATE machine_looks SET at = '2026-12-01T00:00:00.000Z'").run() };
}
const app = (over: object = {}) => ({ name: 'shop', tier: 'auto-minor', composeFile: '/x/docker-compose.yml', containers: [{ name: 'shop-1', image: 'shop:1', state: 'running', health: 'healthy', exitCode: null }], ...over });
const list = (stacks: unknown[], queue: unknown[] = []): Answer => (path) => Response.json(path === '/api/stacks' ? { stacks } : { queue, workLogs: [] });

describe('what the main Quietus knows of other machines (Fleet)', () => {
  it('reads a real helper, and both machines are judged by one rule', async (t) => {
    const helper = wholeApp(t, { helper: true }, '', 'shop');
    const r = rig(t, (path) => helper.built.app.fetch(markFromLink(new Request(`http://helper${path}`), 'watch')));
    const { main, machines } = await r.fleet.all();
    assert.deepEqual(main.apps.map((a) => a.name), ['app']);
    const [attic] = machines;
    assert.deepEqual(attic?.look.apps.map((a) => a.name), ['shop']);
    assert.deepEqual({ ...attic?.look.apps[0], name: 'app' }, main.apps[0]);
  });

  it('counts updates, holds, trouble and jobs that wait for the owner', async (t) => {
    const up = (newTag: string, kind: string) => ({ newTag, mark: { kind, byItself: false } });
    const stacks = [app({ pendingUpdates: [up('1.1', 'itself'), up('2.0', 'major')] }), app({ name: 'held', hold: { reason: 'x' } }), app({ name: 'gone', containers: [] }), app({ name: 'sick', containers: [{ name: 's', image: 's:1', state: 'exited', health: 'none', exitCode: 1 }] })];
    const r = rig(t, list(stacks, [{ status: 'escalated' }, { status: 'done' }]));
    const look = (await r.fleet.all()).machines[0]!.look;
    assert.deepEqual(look.apps.map((a) => [a.name, a.status, a.hold, a.updates, a.biggest?.version ?? null]), [['shop', 'ok', false, 2, '2.0'], ['held', 'issue', true, 0, null], ['gone', 'down', false, 0, null], ['sick', 'issue', false, 0, null]]);
    assert.equal(look.escalated, 1);
  });

  it('a machine that is off keeps what it told last, with the time it told it', async (t) => {
    const r = rig(t, list([app()]));
    await r.fleet.all();
    r.stale();
    r.view.state = 'off';
    r.says.answer = () => assert.fail('a machine that is off was asked');
    const look = (await r.fleet.all()).machines[0]!.look;
    assert.deepEqual([look.at, look.apps.length], ['2026-12-01T00:00:00.000Z', 1]);
  });

  it('an answer that makes no sense, is too large or is refused changes nothing that was known', async (t) => {
    const r = rig(t, list([app()]));
    await r.fleet.all();
    const big = new Uint8Array(1024 * 1024).fill(32);
    const endless = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(big) }));
    const bad: Answer[] = [list([app({ name: 7 })]), list([{}]), () => Response.json(null), () => new Response('<html>'), () => new Response(null, { status: 502 }), () => Promise.reject(new Error('cut')), endless];
    for (const answer of bad) {
      r.stale();
      r.says.answer = answer;
      const look = (await r.fleet.all()).machines[0]!.look;
      assert.deepEqual([look.at, look.apps.map((a) => a.name)], ['2026-12-01T00:00:00.000Z', ['shop']]);
    }
    assert.equal(r.warned.length, bad.length);
    assert.match(r.warned.at(-1)!, /attic .* too large/);
  });

  it('keeps only the few fields it shows, cut to a length, and at most so many apps', async (t) => {
    const many = Array.from({ length: LOOK_LIMITS.apps + 20 }, (_, i) => app({ name: `${i}-${'n'.repeat(400)}`, runbook: 'SECRET', containers: [{ name: 'c', image: 'i'.repeat(4000), state: 'running', health: 'none', envHints: { PASSWORD: 'SECRET' }, labels: { a: 'SECRET' } }] }));
    const r = rig(t, list(many));
    const look = (await r.fleet.all()).machines[0]!.look;
    assert.equal(look.apps.length, LOOK_LIMITS.apps);
    assert.deepEqual([look.apps[0]!.name.length, look.apps[0]!.image!.length], [128, 300]);
    const { apps_json } = r.main.db.sqlite.prepare('SELECT apps_json FROM machine_looks').get() as { apps_json: string };
    assert.ok(!apps_json.includes('SECRET'));
  });

  it('asks a machine once at a time, and when it connects', async (t) => {
    let asked = 0;
    const r = rig(t, (path, req) => (asked++, list([app()])(path, req)));
    await Promise.all([r.fleet.look(ID), r.fleet.look(ID)]);
    assert.equal(asked, 2, 'apps and queue, once each');
    r.link.changed(ID);
    await r.fleet.look(ID);
    await new Promise((res) => setImmediate(res));
    assert.deepEqual([asked, r.told.times], [4, 2], 'the pages hear that it came, and again when its apps are known');
  });

  it('of a removed machine nothing stays', async (t) => {
    const r = rig(t, list([app()]));
    await r.fleet.all();
    r.main.link.store.remove(ID);
    await r.fleet.look(ID);
    assert.deepEqual((await r.fleet.all()).machines, []);
    assert.equal(r.main.db.sqlite.prepare('SELECT * FROM machine_looks').all().length, 0);
  });

  it('the list is for who is signed in', async (t) => {
    const { built, db } = wholeApp(t, {});
    assert.equal((await built.app.request('/api/machines/apps')).status, 401);
    db.createAdminUserIfEmpty('owner', 'x');
    const res = await built.app.request('/api/machines/apps', { headers: { Cookie: `quietus_session=${db.createSession('owner')}` } });
    const body = (await res.json()) as { main: { apps: unknown[] }; machines: unknown[] };
    assert.deepEqual([res.status, body.main.apps.length, body.machines.length], [200, 1, 0]);
  });
});
