// C04: the live-update precheck (rehearsal age) and the failure ladder as a state machine on fakes (spec-phase-14 § Apply and ladder).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Attempt, DEFAULT_LADDER_STOP_PATTERNS, GET_ME, type LadderDeps, runLadder, stopPatternHit } from '../src/server/apply.js';
import { composeHash, parseRecipe, type Recipe, staleReason } from '../src/server/rehearsal/recipe.js';

const OLD = `sha256:${'1'.repeat(64)}`;
const NEW = `sha256:${'2'.repeat(64)}`;
const HASH = composeHash('services: {}\n');
const LIVE = { oldDigest: OLD, newDigest: NEW, composeHash: HASH };
const NOW = new Date('2026-12-10T12:00:00Z');
const recipe = (provenAt?: string): Recipe => ({
  v: 1,
  stack: 's1',
  steps: [{ type: 'set-image', service: 'app', digest: NEW }],
  costs: [],
  provenAgainst: { service: 'app', oldDigest: OLD, newDigest: NEW, composeHash: HASH, ...(provenAt ? { provenAt } : {}) },
});

describe('C04 precheck: the rehearsal must be younger than rehearsalMaxAgeH', () => {
  it('1 h old passes; 24 h or more is stale (rehearse again); no time recorded is stale', () => {
    assert.equal(staleReason(recipe('2026-12-10T11:00:00Z'), LIVE, { now: NOW, maxAgeH: 24 }), null);
    assert.match(staleReason(recipe('2026-12-09T12:00:00Z'), LIVE, { now: NOW, maxAgeH: 24 }) ?? '', /rehearse again \(the rehearsal is 24 h old, the limit is 24 h\)/);
    assert.match(staleReason(recipe(), LIVE, { now: NOW, maxAgeH: 24 }) ?? '', /rehearse again \(the rehearsal has no time recorded\)/);
  });

  it('without an age (a rehearsal copy) only the digests and compose hash count', () => {
    assert.equal(staleReason(recipe(), LIVE), null);
  });

  it('a digest change and an old rehearsal are both named', () => {
    assert.match(staleReason(recipe('2026-12-01T00:00:00Z'), { ...LIVE, composeHash: composeHash('x') }, { now: NOW, maxAgeH: 24 }) ?? '', /compose config changed; the rehearsal is 228 h old/);
  });

  it('parseRecipe keeps provenAt and refuses one that is not a date', () => {
    assert.equal(parseRecipe(recipe('2026-12-10T11:00:00Z')).provenAgainst?.provenAt, '2026-12-10T11:00:00Z');
    assert.throws(() => parseRecipe(recipe('yesterday')), /provenAt is not a date/);
    assert.equal(parseRecipe(recipe()).provenAgainst?.provenAt, undefined);
  });
});

const fail = (over: Partial<Attempt> = {}): Attempt => ({ ok: false, message: 'health check failed', logTail: 'health check failed\nlistening', restoreHealthy: true, dataEqual: true, ...over });
const pass: Attempt = { ok: true, message: 'updated', logTail: '', restoreHealthy: true };

function fake(attempts: Attempt[], o: { agent?: Recipe; patterns?: string[] } = {}) {
  const alerts: string[] = [];
  const logs: string[] = [];
  const tried: Array<Recipe | undefined> = [];
  let asked = 0;
  const deps: LadderDeps = {
    subject: 's1/app to 1.0.1',
    attempt: async (r) => {
      tried.push(r);
      const a = attempts.shift();
      assert.ok(a, 'the ladder tried more often than the test allows');
      return a;
    },
    stopPatterns: o.patterns ?? DEFAULT_LADDER_STOP_PATTERNS,
    askAgent: async () => (asked++, o.agent),
    alert: async (t) => void alerts.push(t),
    log: (l) => void logs.push(l),
  };
  return { deps, alerts, logs, tried, asked: () => asked };
}

describe('C04 the ladder (a state machine on fakes)', () => {
  it('fail -> restore -> retry -> fail -> agent (no recipe) -> one alert, on the old version', async () => {
    const f = fake([fail(), fail({ message: 'health check failed again' })]);
    const r = await runLadder(f.deps);
    assert.deepEqual([r.state, r.attempts], ['gave-up', 2]);
    assert.equal(f.asked(), 1, 'the agent was asked once');
    assert.equal(f.alerts.length, 1, f.alerts.join('\n'));
    assert.ok(f.alerts[0]!.includes(GET_ME), f.alerts[0]);
    assert.match(f.alerts[0]!, /failed 2 times and is back on the old version: health check failed again/);
  });

  it('the retry passing ends the ladder: no agent, no alert', async () => {
    const f = fake([fail(), pass]);
    const r = await runLadder(f.deps);
    assert.deepEqual([r.state, r.attempts, f.asked(), f.alerts], ['done', 2, 0, []]);
  });

  it('a first try that passes: nothing else', async () => {
    const f = fake([pass]);
    assert.deepEqual([(await runLadder(f.deps)).state, f.asked(), f.alerts, f.logs], ['done', 0, [], []]);
  });

  it('a stop pattern skips the retry and goes straight to the agent', async () => {
    for (const log of ['ERROR: migration 0042 failed', 'database schema version 7 is newer', 'option foo is no longer supported', 'open /data/x: Permission denied', 'EACCES: /config']) {
      const f = fake([fail({ logTail: log })]);
      const r = await runLadder(f.deps);
      assert.deepEqual([r.state, r.attempts, f.asked()], ['gave-up', 1, 1], log);
      assert.ok(f.logs.some((l) => /no second try/.test(l)), f.logs.join('\n'));
      assert.equal(f.alerts.length, 1);
    }
  });

  it("the agent's recipe gets one live apply: passing ends it, failing gives up with one alert", async () => {
    const agent = recipe('2026-12-10T11:00:00Z');
    const ok = fake([fail(), fail(), pass], { agent });
    assert.deepEqual([(await runLadder(ok.deps)).state, ok.tried, ok.alerts], ['done', [undefined, undefined, agent], []]);
    const bad = fake([fail(), fail(), fail({ message: 'agent recipe failed' })], { agent });
    const r = await runLadder(bad.deps);
    assert.deepEqual([r.state, r.attempts, bad.alerts.length], ['gave-up', 3, 1]);
    assert.match(bad.alerts[0]!, /failed 3 times.*agent recipe failed.*then get me/);
  });

  it("review P3: an agent recipe the apply gate refused is not a live try: 2 tries counted, and the log and the alert say it waits for the owner's approval", async () => {
    const agent = recipe('2026-12-10T11:00:00Z');
    const refused = fail({ message: "the agent's recipe was not applied: waits for an owner click (written by an agent)", logTail: '', refused: true });
    const f = fake([fail(), fail({ message: 'health check failed again' }), refused], { agent });
    const r = await runLadder(f.deps);
    assert.deepEqual([r.state, r.attempts, f.tried, f.alerts.length], ['gave-up', 2, [undefined, undefined, agent], 1]);
    assert.equal(r.last.message, 'health check failed again', 'the last live try, not the refusal');
    assert.match(f.alerts[0]!, /failed 2 times and is back on the old version: health check failed again\. The agent's recipe was not tried on live and waits for your approval \(waits for an owner click \(written by an agent\)\)\..*then get me/);
    assert.ok(!f.logs.some((l) => /one live apply/.test(l)), f.logs.join('\n'));
    assert.ok(f.logs.some((l) => /the agent's recipe waits for the owner's approval; not applied on live, not counted as a try/.test(l)), f.logs.join('\n'));
    // A stop pattern, then a refused recipe: one live try.
    const one = fake([fail({ logTail: 'ERROR: migration 0042 failed' }), refused], { agent });
    assert.match(((await runLadder(one.deps)), one.alerts[0]!), /failed 1 time and is back on the old version/);
  });

  it('a restore that is not healthy: its own alert, and the ladder stops (no retry, no agent)', async () => {
    const f = fake([fail({ restoreHealthy: false })]);
    const r = await runLadder(f.deps);
    assert.deepEqual([r.state, r.attempts, f.asked()], ['restore-broken', 1, 0]);
    assert.equal(f.alerts.length, 1);
    assert.match(f.alerts[0]!, /restore did not come back healthy/);
    assert.ok(!f.alerts[0]!.includes(GET_ME));
  });

  it('a broken restore the updater already alerted (the hold path) sends no second alert', async () => {
    const f = fake([fail({ restoreHealthy: false, alerted: true })]);
    assert.deepEqual([(await runLadder(f.deps)).state, f.alerts], ['restore-broken', []]);
  });

  it('restored data not equal to before: its own alert, the ladder stops', async () => {
    const f = fake([fail({ dataEqual: false, dataDetail: 'public.users rows 10 -> 9' })]);
    const r = await runLadder(f.deps);
    assert.deepEqual([r.state, r.attempts, f.alerts.length], ['restore-broken', 1, 1]);
    assert.match(f.alerts[0]!, /did not bring the data back equal \(public\.users rows 10 -> 9\)/);
  });

  it('data not proven is not equal: the give-up alert says so, and a later success still alerts once', async () => {
    const gave = fake([fail({ dataEqual: null, dataDetail: 'no data check for this stack' }), fail()]);
    await runLadder(gave.deps);
    assert.equal(gave.alerts.length, 1);
    assert.match(gave.alerts[0]!, /Data: not proven after the restore \(no data check for this stack\)/);
    const won = fake([fail({ dataEqual: null }), pass]);
    assert.equal((await runLadder(won.deps)).state, 'done');
    assert.equal(won.alerts.length, 1);
    assert.match(won.alerts[0]!, /worked on try 2\. Data: not proven/);
  });

  it('a stop pattern that does not compile is ignored with one log line, never a crash', async () => {
    const f = fake([fail({ logTail: 'migration failed' })], { patterns: ['(unclosed', 'migrat'] });
    const r = await runLadder(f.deps);
    assert.equal(r.attempts, 1, 'the good pattern still stops the retry');
    assert.equal(f.logs.filter((l) => /ignored/.test(l)).length, 1, f.logs.join('\n'));
    assert.equal(stopPatternHit('x', ['[', '('], () => undefined), null);
  });
});
