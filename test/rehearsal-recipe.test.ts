import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  composeHash,
  editConfigLine,
  jailedFiles,
  parseRecipe,
  type Recipe,
  RecipeStore,
  replay,
  type ReplayDeps,
  replayGate,
  staleReason,
} from '../src/server/rehearsal/recipe.js';

const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const CONFIG = 'name: garage\nservices:\n  garage:\n    image: dxflrs/garage\n';
const HASH = composeHash(CONFIG);
const LIVE = { oldDigest: OLD, newDigest: NEW, composeHash: HASH };

/** The spec § a9 example, proven against LIVE. */
function body(over: Partial<Recipe> = {}): Recipe {
  return {
    v: 1,
    stack: 'garage',
    steps: [
      { type: 'set-image', service: 'garage', digest: NEW },
      { type: 'set-env', service: 'app', name: 'X', value: 'y' },
      { type: 'edit-config-line', file: 'garage.toml', old: 'replication_mode = "none"', new: 'replication_factor = 1' },
      { type: 'exec', service: 'app', cmd: ['php', 'occ', 'upgrade'] },
      { type: 'wait-healthy', service: 'app', maxS: 120 },
    ],
    costs: [],
    provenAgainst: { service: 'garage', oldDigest: OLD, newDigest: NEW, composeHash: HASH, provenAt: '2026-12-10T00:00:00.000Z' },
    ...over,
  };
}

/** Records every call; files live in a map, exec and health answer as told. */
function fakeLive(files: Record<string, string>, opts: { execExit?: number; healthy?: boolean } = {}): { deps: ReplayDeps; calls: string[]; files: Record<string, string> } {
  const calls: string[] = [];
  const deps: ReplayDeps = {
    setImage: async (s, d) => void calls.push(`set-image ${s} ${d}`),
    setEnv: async (s, n, v) => void calls.push(`set-env ${s} ${n}=${v}`),
    readFile: (rel) => {
      const t = files[rel];
      if (t === undefined) throw new Error(`no file ${rel}`);
      return t;
    },
    writeFile: (rel, content) => {
      calls.push(`write ${rel}`);
      files[rel] = content;
    },
    exec: async (s, cmd) => {
      calls.push(`exec ${s} ${cmd.join(' ')}`);
      return { exitCode: opts.execExit ?? 0, output: '' };
    },
    waitHealthy: async (s) => {
      calls.push(`wait ${s}`);
      return opts.healthy ?? true;
    },
  };
  return { deps, calls, files };
}

describe('rehearsal recipe (spec § a9)', () => {
  it('parses the spec example and refuses a bad version, step, digest or multi-line edit', () => {
    const r = parseRecipe(JSON.parse(JSON.stringify(body({ costs: ['resets the admin password'] }))));
    assert.equal(r.steps.length, 5);
    assert.deepEqual(r.costs, ['resets the admin password']);
    assert.throws(() => parseRecipe({ ...body(), v: 2 }), /version 2 is not supported/);
    assert.throws(() => parseRecipe({ ...body(), steps: [{ type: 'rm', path: '/' }] }), /steps\[0\]\.type "rm" is not a known step/);
    assert.throws(() => parseRecipe({ ...body(), steps: [{ type: 'set-image', service: 'a', digest: 'latest' }] }), /steps\[0\]\.digest/);
    assert.throws(() => parseRecipe({ ...body(), steps: [{ type: 'edit-config-line', file: 'f', old: 'a\nb', new: 'c' }] }), /one line each/);
    assert.throws(() => parseRecipe({ ...body(), steps: [{ type: 'exec', service: 'a', cmd: [] }] }), /cmd is a non-empty list/);
    assert.throws(() => parseRecipe({ ...body(), steps: [{ type: 'wait-healthy', service: 'a', maxS: 0 }] }), /maxS is 1 to 3600/);
    assert.throws(() => parseRecipe({ ...body(), provenAgainst: { service: 'garage', oldDigest: OLD, newDigest: NEW } }), /provenAgainst\.composeHash/);
    assert.throws(() => parseRecipe({ ...body(), costs: [''] }), /costs is a list/);
  });

  it('a stale provenAgainst refuses replay and nothing on live is touched', async () => {
    assert.equal(staleReason(body(), LIVE), null);
    // A repo@ prefix on the live digests is fine; the bare digest is what was proven.
    assert.equal(staleReason(body(), { ...LIVE, oldDigest: `garage@${OLD}`, newDigest: `garage@${NEW}` }), null);
    const cases: [Partial<typeof LIVE>, RegExp][] = [
      [{ oldDigest: `sha256:${'c'.repeat(64)}` }, /live old digest changed/],
      [{ newDigest: `sha256:${'c'.repeat(64)}` }, /target new digest is not the one rehearsed/],
      [{ composeHash: composeHash(`${CONFIG}    restart: always\n`) }, /live compose config changed/],
    ];
    for (const [off, why] of cases) {
      const { deps, calls } = fakeLive({ 'garage.toml': 'replication_mode = "none"\n' });
      const r = await replay(body(), { ...LIVE, ...off }, deps);
      assert.equal(r.ok, false);
      assert.match((r as { reason: string }).reason, /^recipe is stale, rehearse again/);
      assert.match((r as { reason: string }).reason, why);
      assert.deepEqual(calls, []);
    }
  });

  it('edit-config-line with 0 or 2 matches fails before any step runs; exactly one is replaced, line ending kept', async () => {
    assert.throws(() => editConfigLine('a = 1\n', 'g.toml', 'b = 2', 'c'), /"b = 2" found 0 times in g\.toml, expected once/);
    assert.throws(() => editConfigLine('b = 2\nx\nb = 2\n', 'g.toml', 'b = 2', 'c'), /found 2 times/);
    // A line that only contains the old text is not a match.
    assert.throws(() => editConfigLine('# b = 2 here\n', 'g.toml', 'b = 2', 'c'), /found 0 times/);
    assert.equal(editConfigLine('x\r\nb = 2\r\ny\r\n', 'g.toml', 'b = 2', 'c = 3'), 'x\r\nc = 3\r\ny\r\n');

    for (const text of ['other = 1\n', 'replication_mode = "none"\nreplication_mode = "none"\n']) {
      const { deps, calls, files } = fakeLive({ 'garage.toml': text });
      const r = await replay(body(), LIVE, deps);
      assert.equal(r.ok, false);
      assert.match((r as { reason: string }).reason, /edit-config-line: .* found [02] times in garage\.toml, expected once/);
      assert.deepEqual(calls, [], 'no image, env, exec or write happened');
      assert.equal(files['garage.toml'], text);
    }
  });

  it('replays every step in order on a fresh recipe; stops at a failing exec or an unhealthy service', async () => {
    const ok = fakeLive({ 'garage.toml': 'a = 1\nreplication_mode = "none"\n' });
    const said: string[] = [];
    assert.deepEqual(await replay(body(), LIVE, ok.deps, (l) => said.push(l)), { ok: true });
    assert.deepEqual(ok.calls, [`set-image garage ${NEW}`, 'set-env app X=y', 'write garage.toml', 'exec app php occ upgrade', 'wait app']);
    assert.equal(ok.files['garage.toml'], 'a = 1\nreplication_factor = 1\n');
    assert.equal(said.length, 5);

    const bad = fakeLive({ 'garage.toml': 'replication_mode = "none"\n' }, { execExit: 3 });
    assert.deepEqual(await replay(body(), LIVE, bad.deps), { ok: false, reason: 'step 4 exec on app: exited 3' });
    assert.ok(!bad.calls.includes('wait app'));

    const sick = fakeLive({ 'garage.toml': 'replication_mode = "none"\n' }, { healthy: false });
    assert.deepEqual(await replay(body(), LIVE, sick.deps), { ok: false, reason: 'step 5 wait-healthy: app not healthy within 120 s' });
  });

  it('D5: non-empty costs on a protected stack waits even under warn; warn runs with the costs in the notice', () => {
    const costly = body({ costs: ['resets the admin password', 'revokes 5 API tokens'] });
    const free = { ok: true };
    const guarded = { ok: false };
    // Protected (guardStack auto-update/scheduler refuses): waits under both policies.
    for (const policy of ['warn', 'wait'] as const) {
      const g = replayGate(costly, { policy, autoUpdate: guarded });
      assert.equal(g.go, false);
      assert.match((g as { reason: string }).reason, /waits for an owner click \(protected stack, costs: resets the admin password; revokes 5 API tokens\)/);
    }
    assert.deepEqual(replayGate(costly, { policy: 'wait', autoUpdate: free }), { go: false, reason: 'waits for an owner click (costs: resets the admin password; revokes 5 API tokens)' });
    assert.deepEqual(replayGate(costly, { policy: 'warn', autoUpdate: free }), { go: true, notice: 'this update costs: resets the admin password; revokes 5 API tokens' });
    // The owner's click releases the wait, protected or not.
    assert.equal(replayGate(costly, { policy: 'wait', autoUpdate: guarded, clicked: true }).go, true);
    // No costs: D5 does not apply.
    assert.deepEqual(replayGate(body(), { policy: 'wait', autoUpdate: guarded }), { go: true, notice: null });
  });

  it('review P1-1: a recipe an agent wrote waits for the owner under wait AND warn, whatever its costs say', () => {
    for (const costs of [[], ['an agent wrote this recipe']]) {
      const r = parseRecipe({ ...body({ costs }), source: 'agent' });
      assert.equal(r.source, 'agent', 'parseRecipe dropped the source');
      for (const policy of ['warn', 'wait'] as const) {
        const g = replayGate(r, { policy, autoUpdate: { ok: true } });
        assert.equal(g.go, false, `ran unattended under ${policy}`);
        assert.match((g as { reason: string }).reason, /waits for an owner click \(written by an agent/);
      }
      assert.equal(replayGate(r, { policy: 'wait', autoUpdate: { ok: true }, clicked: true }).go, true);
    }
    assert.equal('source' in parseRecipe(body()), false, 'an owner recipe gained a source');
    assert.throws(() => parseRecipe({ ...body(), source: 'robot' }), /source/);
  });

  it('edit-config-line goes through the stack-file jail and keeps a .bak', async () => {
    const stackDir = await mkdtemp(path.join(os.tmpdir(), 'qrecipe-jail-'));
    await mkdir(path.join(stackDir, 'conf'));
    await writeFile(path.join(stackDir, 'conf', 'garage.toml'), 'replication_mode = "none"\n');
    const files = jailedFiles(stackDir);
    files.writeFile('conf/garage.toml', editConfigLine(files.readFile('conf/garage.toml'), 'conf/garage.toml', 'replication_mode = "none"', 'replication_factor = 1'));
    assert.equal(await readFile(path.join(stackDir, 'conf', 'garage.toml'), 'utf8'), 'replication_factor = 1\n');
    assert.ok((await readdir(path.join(stackDir, 'conf'))).some((n) => n.endsWith('.bak')));
    assert.throws(() => files.readFile('../outside.toml'));
    assert.throws(() => files.writeFile('/etc/passwd', 'x'));
  });

  it('the recipes table keeps each version; latest is the newest; a body that no longer parses reads as recipe null (held), never an older recipe', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE recipes (id TEXT PRIMARY KEY, stack TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL)');
    const store = new RecipeStore(db);
    const first = store.save(body());
    const second = store.save(body({ costs: ['revokes 5 API tokens'] }));
    assert.deepEqual(store.get(first), body());
    assert.equal(store.latest('garage')?.id, second);
    assert.equal(store.latest('other'), null);
    db.prepare('UPDATE recipes SET body_json = ? WHERE id = ?').run('{"v":9}', second);
    assert.equal(store.get(second), null);
    assert.deepEqual(store.latest('garage'), { id: second, recipe: null });
  });
});
