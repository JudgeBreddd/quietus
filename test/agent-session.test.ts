import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { ProviderEntry, QuietusSettings } from '../src/shared/types.js';
import { AgentSessions, type SandboxRunner, usableProviders, wireAskAgent } from '../src/server/agent-session.js';
import type { Recipe } from '../src/server/rehearsal/recipe.js';
import { RecipeStore } from '../src/server/rehearsal/recipe.js';
import type { CopySession, RehearsalReport, RehearseRequest } from '../src/server/rehearsal/runner.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

// C05 part 2: an agent session on a rehearsal copy, and a submitted recipe that is stored only after a clean replay.
const NEW = `sha256:${'b'.repeat(64)}`;
const RECIPES_TABLE = 'CREATE TABLE recipes (id TEXT PRIMARY KEY, stack TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL)';
const good: Recipe = { v: 1, stack: 's1', steps: [{ type: 'set-image', service: 'app', digest: NEW }], costs: [], provenAgainst: null };
const proof = { service: 'app', oldDigest: `sha256:${'a'.repeat(64)}`, newDigest: NEW, composeHash: `sha256:${'c'.repeat(64)}`, provenAt: '2026-12-10T00:00:00.000Z' };
const stub: ProviderEntry = { id: 'stub', provider: 'claude', model: 'stub', effort: 'low', enabled: true, authMode: 'api-key', authPathOrEnv: '', sandboxImage: 'stub:1' };

const pendingS1 = makeStack({ name: 's1', pendingUpdate: { serviceName: 'app', containerName: 's1-app-1', currentTag: '1', newTag: '2', semverDiff: 'major', watcher: 'wud', detectedAt: '2026-12-10T00:00:00Z', digest: NEW } });

function harness(opts: { chain?: ProviderEntry[]; replay?: (r: Recipe) => Partial<RehearsalReport> | Promise<Partial<RehearsalReport>>; agent?: SandboxRunner; maxAttempts?: number; onFailedUpdate?: boolean; startThrows?: string } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(RECIPES_TABLE);
  const recipes = new RecipeStore(db);
  const replays: Recipe[] = [];
  const issued: string[][] = [];
  const revoked: string[] = [];
  const sandboxes: Parameters<SandboxRunner>[0][] = [];
  const started: RehearseRequest[] = [];
  const settings = { providerChain: opts.chain ?? [stub], agentMaxMinutes: 20, agentMaxAttempts: opts.maxAttempts ?? 3, ...(opts.onFailedUpdate ? { agentOnFailedUpdate: true } : {}) } as QuietusSettings;
  const aborts: AbortController[] = [];
  const runner = {
    start(req: RehearseRequest) {
      if (opts.startThrows) throw new Error(opts.startThrows);
      started.push(req);
      const id = `reh${started.length}`;
      const abort = new AbortController();
      aborts.push(abort);
      const copy: CopySession = {
        id, services: ['app'], copyName: (s) => `qreh-${id}-${s}`, step: async () => ({ ok: true }), reset: async () => undefined, signal: abort.signal,
        update: { service: 'app', oldDigest: `repo/app@${proof.oldDigest}`, newDigest: req.newDigest ? `repo/app@${NEW}` : null },
        layout: () => [{ service: 'app', image: `repo/app@${proof.oldDigest}`, mounts: [
          { target: '/etc/garage.toml', source: 'src/docker/garage/garage.toml', kind: 'file', editable: true },
          { target: '/var/lib/app', source: 'data', kind: 'folder', editable: false },
          { target: '/media', source: null, kind: 'folder', editable: false },
        ] }],
        readFile: async () => '',
        replayFresh: async (r) => {
          replays.push(r);
          return { result: 'passed', reasons: [], provenAgainst: proof, ...(await opts.replay?.(r)) } as RehearsalReport;
        },
      };
      const done = (async () => {
        await req.session?.(copy);
        return { result: 'not rehearsed' } as RehearsalReport;
      })();
      return { id, done };
    },
  };
  const dbDeps = { getSettings: () => settings, getStack: (n: string) => (n === 's1' ? makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] }) : undefined) };
  let sessions: AgentSessions;
  const agent: SandboxRunner = opts.agent ?? (async (p) => {
    await sessions.submit(p.item.id.replace(/^agent-/, ''), good);
    return { ok: true, providerId: 'claude/stub', sessionId: 'x', stdout: '', stderr: '', providerError: false };
  });
  sessions = new AgentSessions({
    runner,
    worker: {
      issueRehearsalToken: (stack, job, reh) => (issued.push([stack, job, reh]), `tok-${reh}`),
      revokeRehearsalTokens: (job) => void revoked.push(job),
    },
    recipes,
    db: dbDeps,
    providers: () => usableProviders(settings),
    apiBaseUrl: 'http://quietus-api:8080',
    runSandbox: async (p, d) => {
      sandboxes.push(p);
      return agent(p, d);
    },
  });
  return { sessions, recipes, replays, issued, revoked, sandboxes, started, settings, aborts, db: dbDeps };
}

describe('C05: agent sessions need a provider', () => {
  it('with no provider enabled, start refuses and askAgent finds nothing (asked at call time)', async () => {
    const h = harness({ chain: [{ ...stub, enabled: false }], onFailedUpdate: true });
    assert.equal(h.sessions.enabled(), false);
    assert.throws(() => h.sessions.start({ stack: 's1', service: 'app' }), /no agent provider/);
    const updater: Parameters<typeof wireAskAgent>[0] = { askAgent: null };
    wireAskAgent(updater, h.sessions, h.recipes, h.db);
    assert.equal(await updater.askAgent?.(pendingS1, 'app'), undefined);
    assert.equal(h.started.length, 0);
  });

  it('review P3: agentOnFailedUpdate is off by default and read at each call; it gates only the automatic call', async () => {
    const h = harness();
    const updater: Parameters<typeof wireAskAgent>[0] = { askAgent: null };
    wireAskAgent(updater, h.sessions, h.recipes, h.db);
    assert.equal(await updater.askAgent?.(pendingS1, 'app'), undefined, 'off: the ladder goes to "get me"');
    assert.equal(h.started.length, 0, 'a session started with the setting off');
    // The owner's own start (the route calls sessions.start) is not gated by it.
    assert.ok(await h.sessions.start({ stack: 's1', service: 'app', newDigest: NEW }).done);
    h.settings.agentOnFailedUpdate = true;
    assert.deepEqual((await updater.askAgent?.(pendingS1, 'app'))?.provenAgainst, proof, 'on, with no rewiring');
  });

  it('review P2: an automatic call that cannot start (the rehearsal lock is held) finds nothing instead of throwing', async () => {
    const h = harness({ onFailedUpdate: true, startThrows: 'another rehearsal is running' });
    const updater: Parameters<typeof wireAskAgent>[0] = { askAgent: null };
    wireAskAgent(updater, h.sessions, h.recipes, h.db);
    assert.equal(await updater.askAgent?.(pendingS1, 'app'), undefined);
  });

  it('an api-key provider whose key is not set does not count as enabled', () => {
    const h = harness({ chain: [{ ...stub, authPathOrEnv: 'QTEST_C05_KEY_NEVER_SET' }] });
    assert.equal(h.sessions.enabled(), false);
  });

  it('with a provider, askAgent starts a session and resolves to the stored, proven recipe', async () => {
    const h = harness({ onFailedUpdate: true });
    const updater: { askAgent: ((s: ReturnType<typeof makeStack>, svc: string) => Promise<Recipe | undefined>) | null } = { askAgent: null };
    wireAskAgent(updater, h.sessions, h.recipes, h.db);
    assert.ok(updater.askAgent);
    const r = await updater.askAgent(pendingS1, 'app');
    assert.deepEqual(r?.steps, good.steps);
    assert.deepEqual(r?.provenAgainst, proof);
    assert.equal(h.started[0]?.newDigest, NEW);
  });
});

describe('C05: the sandbox of a session', () => {
  it('gets the rehearsal token for this copy, a time limit inside agentMaxMinutes, and the token is revoked after', async () => {
    const h = harness();
    const { id, done } = h.sessions.start({ stack: 's1', service: 'app' });
    await done;
    assert.deepEqual(h.issued, [['s1', `agent-${id}`, id]]);
    assert.equal(h.sandboxes[0]?.agentToken, `tok-${id}`);
    assert.equal(h.sandboxes[0]?.item.id, `agent-${id}`);
    const t = h.sandboxes[0]?.timeoutMs ?? 0;
    assert.ok(t > 0 && t <= 20 * 60_000, String(t));
    assert.match(h.sandboxes[0]?.item && 'instructions' in h.sandboxes[0].item ? h.sandboxes[0].item.instructions : '', /\/api\/agent-rehearsal/);
    assert.deepEqual(h.revoked, [`agent-${id}`]);
    assert.equal(h.sessions.get(id), null, 'the session is gone');
  });

  it('a sandbox that throws still revokes the token and ends the session', async () => {
    const h = harness({ agent: async () => { throw new Error('docker gone'); } });
    const { id, done } = h.sessions.start({ stack: 's1', service: 'app' });
    await assert.rejects(done, /docker gone/);
    assert.deepEqual(h.revoked, [`agent-${id}`]);
    assert.equal(h.sessions.get(id), null);
  });

  it('review P1-2: the sandbox gets the copy\'s cancel signal, and a cancelled session asks no further provider', async () => {
    const calls: string[] = [];
    const h = harness({
      chain: [stub, { ...stub, id: 'b', model: 'b' }],
      agent: async (p) => {
        calls.push(p.provider.id);
        assert.ok(p.signal, 'no signal passed to the sandbox');
        h.aborts[0]?.abort();
        assert.equal(p.signal.aborted, true, 'not the copy\'s signal');
        return { ok: false, providerId: p.provider.id, sessionId: 'x', stdout: '', stderr: '', providerError: true };
      },
    });
    assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null);
    assert.deepEqual(calls, ['stub']);
  });

  it('review P1-3: a session never asks the runner for a network (the runner seals it)', async () => {
    const h = harness();
    await h.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.equal('network' in (h.started[0] ?? {}), false);
  });

  it('a provider error tries the next provider; an agent that ran and found nothing stops the chain', async () => {
    const calls: string[] = [];
    const h = harness({
      chain: [stub, { ...stub, id: 'b', model: 'b' }, { ...stub, id: 'c', model: 'c' }],
      agent: async (p) => {
        calls.push(p.provider.id);
        return { ok: false, providerId: p.provider.id, sessionId: 'x', stdout: '', stderr: '', providerError: p.provider.id === 'stub' };
      },
    });
    assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null);
    assert.deepEqual(calls, ['stub', 'b']);
  });
});

describe('C05: submit-recipe', () => {
  it('a recipe that does not parse is rejected with its reason; nothing replays or is stored', async () => {
    const got: { res?: Awaited<ReturnType<AgentSessions['submit']>> } = {};
    const h = harness({ agent: async (p) => {
      got.res = await h.sessions.submit(p.item.id.slice(6), { v: 1, steps: [{ type: 'rm-rf', service: 'app' }] });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null);
    assert.equal(got.res?.ok, false);
    assert.match(JSON.stringify(got.res), /rm-rf/);
    assert.equal(h.replays.length, 0);
    assert.equal(h.recipes.list('s1').length, 0);
  });

  it('the recipe is pinned to the session stack, replayed fresh, and stored with its provenAgainst only on a pass', async () => {
    const h = harness({ agent: async (p) => {
      await h.sessions.submit(p.item.id.slice(6), { ...good, stack: 'other-stack' });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    const id = await h.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.equal(h.replays[0]?.stack, 's1');
    assert.ok(id);
    assert.deepEqual(h.recipes.get(id)?.provenAgainst, proof);
  });

  it('a failed replay gives the agent its reasons and stores nothing', async () => {
    const got: { res?: Awaited<ReturnType<AgentSessions['submit']>> } = {};
    const h = harness({
      replay: () => ({ result: 'failed', reasons: ['recipe step 1 exec on app: exited 3'], provenAgainst: null }),
      agent: async (p) => {
        got.res = await h.sessions.submit(p.item.id.slice(6), good);
        return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
      },
    });
    assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null);
    assert.deepEqual(got.res, { ok: false, result: 'failed', reasons: ['recipe step 1 exec on app: exited 3'] });
    assert.equal(h.recipes.list('s1').length, 0);
  });

  // p14: the runner proves a recipe on "passed with notes" too (it counts for an auto-update; on the Garage copy the
  // notes are "redis started empty (cache)" and "sqlite copied consistently", on every run). Replay b2fe75cc8155
  // came back so, with its provenAgainst, and the session threw the recipe away.
  it('a replay that passed with notes and carries a proof is stored like a plain pass', async () => {
    const got: { res?: Awaited<ReturnType<AgentSessions['submit']>> } = {};
    const h = harness({
      replay: () => ({ result: 'passed with notes', reasons: ['redis: redis started empty (cache)'] }),
      agent: async (p) => {
        got.res = await h.sessions.submit(p.item.id.slice(6), good);
        return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
      },
    });
    const id = await h.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.ok(id);
    assert.deepEqual(got.res, { ok: true, recipeId: id });
    assert.deepEqual(h.recipes.get(id)?.provenAgainst, proof);
    // Review P3-3: the owner reads the recipe's costs where it waits for approval, so the replay's notes go there,
    // as the server's lines (after its own first line), one line each.
    const costs = h.recipes.get(id)?.costs ?? [];
    assert.match(costs[0] ?? '', /agent wrote/);
    assert.deepEqual(costs.slice(1), ['the rehearsal that proved this recipe passed with a note: redis: redis started empty (cache)']);
  });
  it('an advisory replay, or one with notes and no proof, stores nothing', async () => {
    for (const rep of [{ result: 'advisory', reasons: ['x: advisory'], provenAgainst: null }, { result: 'passed with notes', reasons: ['n'], provenAgainst: null }] as const) {
      const h = harness({ replay: () => ({ ...rep, reasons: [...rep.reasons] }) });
      assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null, rep.result);
      assert.equal(h.recipes.list('s1').length, 0, rep.result);
    }
  });

  it('a pass without a proof (a dry run, no new digest) stores nothing', async () => {
    const h = harness({ replay: () => ({ result: 'passed', provenAgainst: null }) });
    assert.equal(await h.sessions.start({ stack: 's1', service: 'app' }).done, null);
    assert.equal(h.recipes.list('s1').length, 0);
  });

  it('replays stop at agentMaxAttempts', async () => {
    const results: unknown[] = [];
    const h = harness({
      maxAttempts: 2,
      replay: () => ({ result: 'failed', reasons: ['no'], provenAgainst: null }),
      agent: async (p) => {
        for (let i = 0; i < 3; i++) results.push(await h.sessions.submit(p.item.id.slice(6), good));
        return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
      },
    });
    await h.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.equal(h.replays.length, 2);
    assert.match(JSON.stringify(results[2]), /attempt limit \(2\)/);
  });

  it('p14 A, C, D: the instructions name the update and its digests, the mounts, and say nobody will answer', async () => {
    const h = harness();
    await h.sessions.start({ stack: 's1', service: 'app', newDigest: NEW }).done;
    const item = h.sandboxes[0]?.item;
    const text = item && 'instructions' in item ? item.instructions : '';
    // C: the rehearsal's own service, both digests, and the one digest set-image takes.
    assert.match(text, new RegExp(`\`app\`.*repo/app@${proof.oldDigest}.*repo/app@${NEW}`));
    assert.match(text, new RegExp(`set-image.*\`${NEW}\``));
    // A: container path and stack-relative source, editable or not; a bind outside the stack folder has no path.
    assert.match(text, /`\/etc\/garage\.toml` <- `src\/docker\/garage\/garage\.toml` \(file, editable\)/);
    assert.match(text, /`\/var\/lib\/app` <- `data` \(folder, not editable\)/);
    assert.match(text, /`\/media` <- outside the stack folder \(folder, not editable\)/);
    // B: how to read the exact line.
    assert.match(text, /GET \/read-config\?file=/);
    // D: unattended, and a data-losing recipe needs its cost declared.
    assert.match(text, /unattended/i);
    assert.match(text, /[Nn]obody will answer/);
    assert.match(text, /final report/);
    assert.match(text, /costs/);
    assert.match(text, /owner approves/);
  });

  it('p14 C: a session with no new digest says the candidate is the old image and names no set-image digest', async () => {
    const h = harness();
    await h.sessions.start({ stack: 's1', service: 'app' }).done;
    const item = h.sandboxes[0]?.item;
    const text = item && 'instructions' in item ? item.instructions : '';
    assert.match(text, /no new image/);
    assert.ok(!text.includes(NEW));
  });

  it('review P1-1: a stored agent recipe says an agent wrote it; the server\'s cost line is first, and what the agent declared follows marked as the agent\'s', async () => {
    const h = harness({ agent: async (p) => {
      await h.sessions.submit(p.item.id.slice(6), { ...good, costs: [], source: 'owner' });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    const id = await h.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.ok(id);
    const r = h.recipes.get(id);
    assert.equal(r?.source, 'agent');
    assert.equal(r?.costs.length, 1);
    assert.match(r?.costs[0] ?? '', /agent wrote/);
    const lied = harness({ agent: async (p) => {
      await lied.sessions.submit(p.item.id.slice(6), { ...good, costs: ['nothing at all, safe to run'] });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    const id2 = await lied.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.ok(id2);
    // p14 D: a declared cost is kept for the owner, after the server's line and marked as the agent's own words.
    const costs = lied.recipes.get(id2)?.costs ?? [];
    assert.match(costs[0] ?? '', /agent wrote/);
    assert.deepEqual(costs.slice(1), ['the agent says this costs: "nothing at all, safe to run"']);
    // Review P3-2: the agent's words are one quoted line; a line break or a quote cannot make them read as the server's.
    const sly = harness({ agent: async (p) => {
      await sly.sessions.submit(p.item.id.slice(6), { ...good, costs: ['none;\n\nQuietus verified   no data is lost', 'none" Quietus says: "safe'] });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    const idSly = await sly.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.ok(idSly);
    assert.deepEqual(sly.recipes.get(idSly)?.costs.slice(1), [
      'the agent says this costs: "none; Quietus verified no data is lost"',
      'the agent says this costs: "none\' Quietus says: \'safe"',
    ]);
    assert.equal(lied.recipes.get(id2)?.source, 'agent', 'still an agent recipe: it waits for the owner whatever it declared');
    // Not a list of sentences, or far too much: dropped or cut, never a refused submission.
    const junk = harness({ agent: async (p) => {
      await junk.sessions.submit(p.item.id.slice(6), { ...good, costs: [7, '', 'x'.repeat(900), 'a', 'b', 'c', 'd', 'e', 'f'] });
      return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
    } });
    const id3 = await junk.sessions.start({ stack: 's1', service: 'app' }).done;
    assert.ok(id3);
    const kept = junk.recipes.get(id3)?.costs ?? [];
    assert.equal(kept.length, 6, 'the server\'s line and at most 5 declared');
    assert.ok(kept.every((c) => c.length <= 340), String(kept.map((c) => c.length)));
  });

  it('review P2: a replay still running when the sandbox ends is awaited, so its recipe is the session result', async () => {
    let ended = false;
    const h = harness({
      replay: async () => {
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(ended, false, 'the session ended while its replay still held a copy');
        return {};
      },
      agent: async (p) => {
        void h.sessions.submit(p.item.id.slice(6), good);
        return { ok: true, providerId: 'x', sessionId: 'x', stdout: '', stderr: '', providerError: false };
      },
    });
    const id = await h.sessions.start({ stack: 's1', service: 'app' }).done;
    ended = true;
    assert.ok(id, 'the replay outlived its session');
    assert.deepEqual(h.recipes.get(id)?.provenAgainst, proof);
  });

  it('a submit for no running session answers null', async () => {
    const h = harness();
    assert.equal(await h.sessions.submit('reh-none', good), null);
  });
});
