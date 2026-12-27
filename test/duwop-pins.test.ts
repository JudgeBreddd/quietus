import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { describe, it } from 'node:test';

// DUWOP plan Phase 7: Quietus's UI parts and its Sisyphus theme come from the DUWOP registry unchanged. Each one is
// pinned by sha256 in duwop-source.json; an edit here fails this test (change it in DUWOP and reinstall, or re-pin and
// say why in the entry). Quietus's own behaviour sits in wrappers outside components/ui (dialog, inputs, info-tip, badge).

type Pin = { item: string; target: string; sha256: string };
const manifest = JSON.parse(fs.readFileSync('duwop-source.json', 'utf8')) as { files: Pin[] };

describe('DUWOP pins', () => {
  it('every installed DUWOP file matches its pinned sha256', () => {
    const drift = manifest.files.filter((f) => createHash('sha256').update(fs.readFileSync(f.target)).digest('hex') !== f.sha256);
    assert.deepEqual(drift.map((f) => f.target), []);
  });

  it('every file in components/ui is pinned, except the code editor', () => {
    const pinned = new Set(manifest.files.map((f) => f.target));
    const loose = fs
      .readdirSync('src/client/components/ui')
      .map((n) => `src/client/components/ui/${n}`)
      .filter((p) => !pinned.has(p) && !/code-editor/.test(p));
    assert.deepEqual(loose, []);
  });

  it('no @radix-ui import or dependency is left', () => {
    const pkg = fs.readFileSync('package.json', 'utf8');
    assert.doesNotMatch(pkg, /@radix-ui/);
    const hits = (fs.readdirSync('src', { recursive: true }) as string[])
      .filter((p) => /\.(tsx?|css)$/.test(p) && fs.readFileSync(`src/${p}`, 'utf8').includes('@radix-ui'));
    assert.deepEqual(hits, []);
  });
});
