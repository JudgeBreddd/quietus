import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CopySession, RehearsalReport } from '../src/server/rehearsal/runner.js';
import { good, harness, NEW } from './helpers/runner-harness.js';

// C05 part 2: the runner keeps a copy up for an agent session and replays a submitted recipe on a fresh copy.
describe('C05: an agent session on a copy', () => {
  it('keeps the copy up from the baseline until the session ends, then removes it', async () => {
    const h = await harness();
    const got: { seen?: { id: string; services: string[]; name: string; up: boolean; downsInside: number } } = {};
    const { id, done } = h.runner.start({ stack: 's1', service: 'app', newDigest: NEW, session: async (copy) => {
      got.seen = { id: copy.id, services: copy.services, name: copy.copyName('app'), up: h.calls.some((c) => c[0] === 'compose' && c.includes('up')), downsInside: h.downs().length };
    } });
    const rep = await done;
    const s = got.seen;
    assert.ok(s, rep.log.join('\n'));
    assert.equal(s.id, id);
    assert.deepEqual(s.services, ['app']);
    assert.equal(s.name, `qreh-${id}-app`);
    assert.equal(s.up, true, 'the baseline copy is up while the agent works');
    assert.equal(s.downsInside, 0, 'nothing removed while the session runs');
    assert.deepEqual(h.downs(), [`qreh-${id}`], 'removed after');
    assert.equal(rep.result, 'not rehearsed');
    assert.ok(!h.calls.some((c) => c.some((x) => x.endsWith('candidate.json'))), 'a session never starts a candidate');
  });

  it('a set-env step recreates only that service from session.json, and its value is never in the report', async () => {
    const h = await harness();
    const got: { r?: Awaited<ReturnType<CopySession['step']>> } = {};
    const { done } = h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      got.r = await copy.step({ type: 'set-env', service: 'app', name: 'MODE', value: 'zz-agent-value-zz' });
    } });
    const rep = await done;
    assert.deepEqual(got.r, { ok: true });
    const up = h.calls.find((c) => c[0] === 'compose' && c.some((x) => x.endsWith('session.json')) && c.includes('up'));
    assert.ok(up, h.calls.map((c) => c.join(' ')).join('\n'));
    assert.deepEqual(up.slice(-4), ['up', '-d', '--no-deps', 'app']);
    assert.ok(!JSON.stringify(rep).includes('zz-agent-value-zz'));
  });

  it('a step on a service outside the stack fails with its reason and recreates nothing', async () => {
    const h = await harness();
    const got: { r?: Awaited<ReturnType<CopySession['step']>> } = {};
    await h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      got.r = await copy.step({ type: 'set-image', service: 'ghost', digest: NEW });
    } }).done;
    assert.ok(got.r && !got.r.ok);
    assert.match(got.r.reason, /ghost/);
    assert.ok(!h.calls.some((c) => c.some((x) => x.endsWith('session.json')) && c.includes('up')));
  });

  it('reset puts the baseline definition back and recreates the copy', async () => {
    const h = await harness();
    let after = '';
    const { done } = h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      await copy.step({ type: 'set-env', service: 'app', name: 'MODE', value: 'x1' });
      await copy.reset();
      after = await readFile(path.join(h.reh, 'qreh', copy.id, 'session.json'), 'utf8');
    } });
    await done;
    assert.ok(after.includes('"app"'), after);
    assert.ok(!after.includes('MODE'), after);
    assert.ok(h.calls.some((c) => c.some((x) => x.endsWith('session.json')) && c.includes('--force-recreate')));
  });

  it('review P1-2: cancel aborts the copy\'s signal while the session runs, and the row says cancelled', async () => {
    const h = await harness();
    const got: { before?: boolean; after?: boolean } = {};
    const { id, done } = h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      got.before = copy.signal.aborted;
      assert.equal(h.runner.cancel(copy.id), true);
      got.after = copy.signal.aborted;
    } });
    const rep = await done;
    assert.deepEqual(got, { before: false, after: true });
    assert.match(rep.reasons.join('\n'), /cancelled by the owner/);
    assert.deepEqual(h.downs(), [`qreh-${id}`]);
  });

  it('review P1-3: a session copy is sealed whatever network was asked for or is the default', async () => {
    const h = await harness({ rehearsalNetworkDefault: 'open' });
    const { id, done } = h.runner.start({ stack: 's1', service: 'app', network: 'downloads', session: async () => undefined });
    await done;
    assert.equal(h.store.get('s1', id)?.network, 'sealed');
  });

  it('a session that throws still removes its copy', async () => {
    const h = await harness();
    const { id, done } = h.runner.start({ stack: 's1', service: 'app', session: async () => {
      throw new Error('agent crashed');
    } });
    const rep = await done;
    assert.equal(rep.result, 'not rehearsed');
    assert.match(rep.reasons.join('\n'), /agent crashed/);
    assert.deepEqual(h.downs(), [`qreh-${id}`]);
  });
});

describe('C05: a submitted recipe replays on a fresh copy', () => {
  it('inside a session: its own row and copy, proven but not stored, removed before the session copy', async () => {
    const h = await harness();
    const got: { fresh?: RehearsalReport; downs?: (string | undefined)[] } = {};
    const { id, done } = h.runner.start({ stack: 's1', service: 'app', newDigest: NEW, session: async (copy) => {
      got.fresh = await copy.replayFresh(good);
      got.downs = h.downs();
    } });
    await done;
    const f = got.fresh;
    const downsAfterReplay = got.downs ?? [];
    assert.ok(f);
    assert.equal(f.result, 'passed', f.log.join('\n'));
    assert.ok(f.provenAgainst, 'the caller gets the proof to store');
    assert.equal(f.provenAgainst?.newDigest, NEW);
    assert.deepEqual(h.proved, [], 'the runner stores nothing for a submitted recipe');
    assert.equal(downsAfterReplay.length, 1);
    assert.notEqual(downsAfterReplay[0], `qreh-${id}`, 'the fresh copy is removed, the session copy stays');
    assert.equal(h.store.list('s1').length, 2, 'its own row');
    assert.ok(h.calls.some((c) => h.project(c) === downsAfterReplay[0] && c.some((x) => x.endsWith('baseline.json')) && c.includes('up')), 'the fresh copy starts from its own baseline');
  });

  it('a recipe that fails on the fresh copy carries its reason and no proof', async () => {
    const h = await harness();
    const got: { fresh?: RehearsalReport } = {};
    await h.runner.start({ stack: 's1', service: 'app', newDigest: NEW, session: async (copy) => {
      got.fresh = await copy.replayFresh({ ...good, steps: [{ type: 'edit-config-line', file: 'compose.yml', old: 'a', new: 'b' }] });
    } }).done;
    const f = got.fresh;
    assert.ok(f);
    assert.equal(f.result, 'failed');
    assert.match(f.reasons.join('\n'), /compose\.yml is in no copied mount/);
    assert.equal(f.provenAgainst, null);
  });

  it('outside a session it is refused', async () => {
    const h = await harness();
    await assert.rejects(h.runner.replayFresh({ stack: 's1', service: 'app', recipe: good }), /no agent session/);
    assert.equal(h.calls.length, 0);
  });
});
