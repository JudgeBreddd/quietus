import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { good, harness } from './helpers/runner-harness.js';

// Review P0-1 (2026-12-10): compose substitutes ${VAR} in a definition from Quietus's own environment, so a set-env
// value is written with every `$` doubled; the copy then sees the literal text, never a Quietus variable.
const env = (def: string) => (JSON.parse(def) as { services: { app: { environment?: Record<string, string> } } }).services.app.environment ?? {};

describe('a set-env value reaches compose as literal text', () => {
  it('a session step writes ${HOME} escaped into session.json', async () => {
    const h = await harness();
    let def = '';
    await h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      await copy.step({ type: 'set-env', service: 'app', name: 'X', value: '${HOME}' });
      def = await readFile(path.join(h.reh, 'qreh', copy.id, 'session.json'), 'utf8');
    } }).done;
    assert.equal(env(def).X, '$${HOME}');
  });

  it('a replayed recipe writes ${HOME} escaped into candidate.json', async () => {
    const h = await harness();
    let sessionId = '';
    await h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      sessionId = copy.id;
      await copy.replayFresh({ ...good, steps: [...good.steps, { type: 'set-env', service: 'app', name: 'X', value: 'a$b${HOME}' }] });
    } }).done;
    const ids = (await readdir(path.join(h.reh, 'qreh'))).filter((d) => d !== sessionId && !d.startsWith('.')); // not the session's own copy, not the folder's .quietus-owner marker
    assert.equal(ids.length, 1);
    const def = await readFile(path.join(h.reh, 'qreh', ids[0] ?? '', 'candidate.json'), 'utf8');
    assert.equal(env(def).X, 'a$$b$${HOME}');
  });
});
