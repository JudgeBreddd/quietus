import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInnerScript } from '../scripts/e2e-inner-build.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

describe('live checks 1-5 script (t06b)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-inner-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  buildInnerScript(repo, dir);
  const files = fs.readdirSync(dir).sort();

  it('writes run.mjs and the two helpers it imports', () => {
    assert.deepEqual(files, ['fake-docker.mjs', 'make-stack.mjs', 'run.mjs']);
  });

  it('imports only node built-ins, the image build and its own helpers', () => {
    for (const f of files) {
      const specs = [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
      for (const spec of specs) {
        assert.match(spec, /^(node:|\/app\/dist\/server\/[\w-]+\.js$|\.\/(fake-docker|make-stack)\.mjs$)/, `${f}: ${spec}`);
        const server = spec.match(/^\/app\/dist\/server\/([\w-]+)\.js$/);
        if (server) assert.ok(fs.existsSync(path.join(repo, 'src/server', `${server[1]}.ts`)), `${f}: no src/server/${server[1]}.ts`);
      }
    }
  });

  it('builds its stack records with makeStack and makeContainer, not by hand', () => {
    const run = fs.readFileSync(path.join(dir, 'run.mjs'), 'utf8');
    assert.equal((run.match(/makeStack\(/g) ?? []).length, 4);
    assert.ok((run.match(/makeContainer\(/g) ?? []).length >= 5);
    assert.ok(!/lastSeenAt:/.test(run), 'a hand-written container record is back');
  });

  it('every file is valid JavaScript', () => {
    for (const f of files) execFileSync(process.execPath, ['--check', path.join(dir, f)]);
  });
});
