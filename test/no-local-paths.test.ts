import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { tmpDir } from './helpers/tmp.js';

// Built from parts, so this file does not hold what the scan looks for.
const dot = (...n: Array<number | string>) => n.join('.');

function scan(t: TestContext, text: string): { code: number | null; out: string } {
  const file = path.join(tmpDir(t, 'quietus-paths-'), 'body.md');
  fs.writeFileSync(file, text);
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/no-local-paths.ts', '--body', file], {
    encoding: 'utf8',
    env: { ...process.env, NO_LOCAL_PATHS_TERMS: 'secretname' },
  });
  return { code: res.status, out: res.stdout + res.stderr };
}

describe('the scan for private paths and addresses', () => {
  it('refuses a LAN address, a tailnet address and name, a home folder and a private term, each on its own line', (t) => {
    const bad: Array<[string, RegExp]> = [
      [dot(192, 168, 77, 5), /a private LAN address/],
      [dot(100, 90, 1, 2), /a private tailnet address/],
      [dot('box', 'tail1234', 'ts', 'net'), /a private tailnet name/],
      ['/ho' + 'me/jane/stacks/', /a Linux home folder/],
      ['the SecretName box', /a personal term/],
    ];
    const res = scan(t, bad.map(([line]) => line).join('\n'));
    assert.equal(res.code, 1, res.out);
    for (const [, why] of bad) assert.match(res.out, why);
    assert.match(res.out, new RegExp(`${bad.length} issue`));
  });

  it('accepts example addresses, public ones and the rehearsal range', (t) => {
    const ok = [dot(192, 168, 1, 50), dot(192, 168, 0, 1), '192.168.x.x', dot(192, 168, 0, 0) + '/16', dot(100, 64, 0, 0), dot(100, 20, 1, 1), dot(10, 213, 0, 5), '/home/user/stacks/'];
    const res = scan(t, ok.join('\n'));
    assert.equal(res.code, 0, res.out);
  });
});
