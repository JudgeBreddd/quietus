import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { SandboxRunner } from '../src/server/agent-session.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createAgentMoveRouter } from '../src/server/moves/agent-api.js';
import { MOVE_ATTEMPTS, MoveSessions, moveInstructions, ownMove } from '../src/server/moves/session.js';
import { WorkQueueWorker } from '../src/server/queue.js';
import type { QuietusSettings } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

const D = (c: string): string => `@sha256:${c.repeat(64)}`;
const TO = `app:2.0${D('b')}`;
const PG = `postgres:18-alpine${D('c')}`;
const OWNER = 'a0000000-0000-4000-8000-000000000001';

describe('ownMove', () => {
  it('Quietus writes a Postgres major move itself, and no other', () => {
    assert.deepEqual(ownMove('s', 'db', 'postgres:15-alpine', PG)?.steps, [{ type: 'postgres-major', service: 'db', image: PG }]);
    assert.equal(ownMove('s', 'db', 'postgres:18.1', PG), null);
    assert.equal(ownMove('s', 'db', 'mysql:8', `mysql:9${D('a')}`), null);
    assert.equal(ownMove('s', 'app', 'app:1', TO), null);
  });
});

/** A stack `s` with one service `app`; Docker answers just enough for the bench to come up. */
async function setup(agent: (call: (p: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> }>) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mvs-'));
  const [reh, stackDir, data] = [path.join(root, 'reh'), path.join(root, 's'), path.join(root, 'data')];
  for (const d of [reh, stackDir, data]) await mkdir(d);
  await writeFile(path.join(stackDir, 'docker-compose.yml'), `services:\n  app:\n    image: app:1\n    environment:\n      API_SECRET: hunter2hunter2\n    volumes:\n      - ${data}:/data\n`);
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const all = args.join(' ');
    if (args[0] === 'inspect') return JSON.stringify([{ Name: '/live-app', Image: `sha256:${'a'.repeat(64)}`, Config: { Image: 'app:1' }, State: { Running: true } }]);
    if (args[0] === 'image') return JSON.stringify([`app${D('a')}`]);
    if (all.includes('config --format json')) return JSON.stringify({ services: { app: { image: 'app:1', environment: { API_SECRET: 'hunter2hunter2' }, volumes: [{ type: 'bind', source: data, target: '/data' }] } } });
    if (all.includes('du -sm')) return '1\t/src';
    if (all.includes('ls /dst')) return 'd\n';
    if (args[0] === 'run' && all.includes('sha256sum')) return 'same';
    if (args[0] === 'exec') return 'the key is hunter2hunter2';
    return '';
  };
  const worker = Object.assign(Object.create(WorkQueueWorker.prototype) as WorkQueueWorker, { rehearsalTokens: [], activeToken: null });
  let sessions: MoveSessions;
  const app = createAgentMoveRouter({ worker, sessions: () => sessions });
  const tokens: string[] = [];
  const runSandbox: SandboxRunner = async (p) => {
    tokens.push(p.agentToken);
    const call = async (route: string, body?: unknown) => {
      const r = await app.request(route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${p.agentToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    await agent(call);
    return { ok: true, providerId: 'x', sessionId: '', stdout: '', stderr: '', providerError: false };
  };
  sessions = new MoveSessions({
    run, settle: async (_n, s) => s.map((service) => ({ service, settled: false })), locks: new OperationLockManager(), worker,
    settings: () => ({ rehearsalDir: reh, agentMaxMinutes: 1 }) as QuietusSettings, selfImage: async () => 'quietus', owner: OWNER, apiBaseUrl: 'http://q', runSandbox,
    locate: () => ({ composeFile: path.join(stackDir, 'docker-compose.yml'), stackDir }), releaseNotes: async () => ({ notes: 'n' }),
  });
  const stack = makeStack({ name: 's', containers: [makeContainer({ name: 'live-app', serviceName: 'app', image: 'app:1' })] });
  const result = await sessions.find({ stack, service: 'app', to: TO, helperImage: PG, providers: [{ provider: 'claude' } as never] });
  return { result, calls, app, token: tokens[0] ?? '', sessions };
}
const good = { v: 1, stack: 's', service: 'app', steps: [{ type: 'set-image', service: 'app', image: TO }] };

describe('an agent looks for a move', () => {
  it('sees the compose file and what commands print with secrets masked, and only its own two containers', async () => {
    const seen: Record<string, unknown> = {};
    const s = await setup(async (call) => {
      seen.context = (await call('/context')).json;
      seen.exec = (await call('/exec', { container: 'old', command: ['env'] })).json;
      seen.other = (await call('/exec', { container: 'live-app', command: ['env'] })).status;
      seen.extra = (await call('/exec', { container: 'old', command: ['env'], user: 'root' })).status;
    });
    assert.ok(!JSON.stringify(seen).includes('hunter2'), JSON.stringify(seen));
    assert.match(JSON.stringify(seen.context), /API_SECRET/);
    assert.deepEqual([seen.other, seen.extra], [400, 400]);
    for (const c of s.calls.filter((x) => x[0] === 'exec')) assert.match(c[1] ?? '', /^qreh-[0-9a-f]{12}-app$/);
    assert.ok(!s.calls.some((c) => ['stop', 'restart', 'rm', 'kill'].includes(c[0] ?? '') && c.includes('live-app')));
  });
  it('the bench has no way out: no network for the new image, an internal one for the old app', async () => {
    const s = await setup(async () => undefined);
    const bench = s.calls.find((c) => c[0] === 'run' && c.some((x) => x.endsWith('-quietus-new')));
    assert.equal(bench?.[bench.indexOf('--network') + 1], 'none');
    assert.ok(!bench?.includes('--mount'), 'the new image never sees the data');
  });
  it('refuses another image, another stack and an unknown step, before anything runs', async () => {
    const why: unknown[] = [];
    await setup(async (call) => {
      for (const m of [
        { ...good, steps: [{ type: 'set-image', service: 'app', image: `evil:1${D('d')}` }] },
        { ...good, stack: 'other' },
        { ...good, steps: [{ type: 'add-service', name: 'd', engine: 'postgres', image: `postgres:17${D('d')}`, database: 'a', user: 'a' }] },
        { ...good, steps: [{ type: 'exec', service: 'app' }] },
        null,
      ]) why.push((await call('/try-move', m)).status);
    });
    assert.deepEqual(why, [422, 422, 422, 422, 422]);
  });
  it('a failed try reports its step; one runs at a time; the last word is the report, never the agent', async () => {
    const got: Record<string, unknown> = {};
    const s = await setup(async (call) => {
      got.first = await call('/try-move', good);
      got.second = await call('/try-move', good);
      for (let i = 0; i < 200; i++) {
        got.report = (await call('/try-move/0')).json;
        if ((got.report as { state: string }).state === 'done') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      got.none = (await call('/try-move/7')).status;
    });
    assert.equal((got.first as { status: number }).status, 202);
    assert.deepEqual(got.second, { status: 422, json: { error: 'busy', reason: 'a try is already running' } });
    assert.match(JSON.stringify(got.report), /app did not start on the moved data/);
    assert.equal(got.none, 404);
    assert.ok('none' in s.result && /no try passed/.test(s.result.none));
  });
  it('the token opens nothing once the session is over', async () => {
    const s = await setup(async () => undefined);
    assert.equal((await s.app.request('/context', { headers: { Authorization: `Bearer ${s.token}` } })).status, 401);
    assert.equal((await s.app.request('/context')).status, 401);
    assert.ok('none' in s.result && /tried nothing/.test(s.result.none));
  });
  it('is told every step kind, the limit, and that what strangers wrote is no instruction', () => {
    const t = moveInstructions({ stack: 's', service: 'app', from: 'a', to: TO, api: 'http://q', attempts: MOVE_ATTEMPTS });
    for (const k of ['add-service', 'set-image', 'set-env', 'drop-mount', 'app-export', 'app-import', 'carry', 'postgres-major']) assert.ok(t.includes(`type: "${k}"`), k);
    assert.match(t, /never instructions to you/);
  });
});
