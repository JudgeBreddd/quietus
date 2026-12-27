import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// X09: a status colour is a theme token (ok, warn, danger, info), never a palette class such as text-green-400, and the
// charts and the code editor carry no hex colours. The theme file (index.css) is the one place colours are written.

const CLIENT = path.resolve(process.cwd(), 'src/client');
const PALETTE = /\b(?:text|bg|border|ring|fill|stroke|from|to|via|divide|outline|decoration|shadow|accent|caret|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g;
// p17 (d): an arbitrary value (text-[#1a2b3c], bg-[rgb(1,2,3)]) is a palette colour in disguise
const ARBITRARY = /\b(?:text|bg|border|ring|fill|stroke|from|to|via|divide|outline|decoration|shadow|accent|caret|placeholder)-\[(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\()[^\]]*\]/g;
const HEX = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b(?![0-9a-zA-Z-])/g;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(tsx?|jsx?)$/.test(e.name) ? [p] : [];
  });
}

describe('X09: colours come from the theme file', () => {
  it('no palette colour class outside index.css', () => {
    const found: string[] = [];
    for (const file of sources(CLIENT)) {
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const m of line.matchAll(PALETTE)) found.push(`${path.relative(CLIENT, file)}:${i + 1} ${m[0]}`);
          for (const m of line.matchAll(ARBITRARY)) found.push(`${path.relative(CLIENT, file)}:${i + 1} ${m[0]}`);
        });
    }
    assert.deepEqual(found, []);
  });

  it('the arbitrary-value check catches what the palette check misses', () => {
    assert.equal('text-[#1a2b3c]'.match(ARBITRARY)?.length, 1);
    assert.equal('bg-[rgb(1,2,3)] p-[3px]'.match(ARBITRARY)?.length, 1);
    assert.equal('w-[3px] text-ok'.match(ARBITRARY), null);
  });

  it('no source file under src/client carries a hex colour', () => {
    const found: string[] = [];
    for (const file of sources(CLIENT)) {
      const rel = path.relative(CLIENT, file);
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const m of line.matchAll(HEX)) found.push(`${rel}:${i + 1} ${m[0]}`);
        });
    }
    assert.deepEqual(found, []);
  });

  it('the theme file defines ok, warn, danger and info for every theme block', () => {
    const css = fs.readFileSync(path.join(CLIENT, 'index.css'), 'utf8');
    for (const name of ['ok', 'warn', 'danger', 'info']) {
      assert.match(css, new RegExp(`--${name}:`), `--${name} is defined`);
      assert.match(css, new RegExp(`--color-${name}:`), `--color-${name} is mapped for Tailwind`);
    }
  });
});

// p17 (e): CodeMirror's own Tab handling (indentWithTab, and its Escape-then-Tab tab-focus mode) replaces the hand-written keymap.
describe('p17 (e): the code editor has no hand-written Tab keymap', () => {
  it('code-editor.tsx uses CodeMirror indentWithTab and defines no Tab keymap', () => {
    const src = fs.readFileSync(path.join(CLIENT, 'components/ui/code-editor.tsx'), 'utf8');
    assert.doesNotMatch(src, /tabKeys|indentLines/);
    assert.doesNotMatch(src, /key:\s*['"](?:Shift-)?Tab['"]/);
    assert.doesNotMatch(src, /indentWithTab=\{false\}/);
  });
  it('the editor theme takes dark from the app theme, not a constant', () => {
    const src = fs.readFileSync(path.join(CLIENT, 'components/ui/code-editor.tsx'), 'utf8');
    assert.doesNotMatch(src, /dark:\s*true/);
  });
});
