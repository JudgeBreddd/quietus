import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// X03: every question to the user goes through the one confirm dialog, never the browser's window.confirm / window.prompt.
function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

describe('X03: no native dialogs in the client', () => {
  it('src/client has no window.confirm, window.prompt, bare confirm( or prompt(', () => {
    const bad: string[] = [];
    for (const f of files(path.join(process.cwd(), 'src', 'client'))) {
      if (!/\.(tsx?|jsx?)$/.test(f)) continue;
      fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (/(window\.(confirm|prompt|alert)\b|(^|[^.\w])(confirm|prompt)\()/.test(line)) bad.push(`${path.relative(process.cwd(), f)}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(bad, []);
  });
});
