import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const runAll = path.resolve('scripts/live/run-all.sh');

function fakeChecks(exits: Record<string, number>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-run-all-'));
  for (const [name, code] of Object.entries(exits)) {
    fs.writeFileSync(path.join(dir, `check-${name}.sh`), `exit ${code}\n`);
  }
  return dir;
}

function run(dir: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string } {
  const res = spawnSync('bash', [runAll, ...args], {
    env: { ...process.env, QT_CHECKS_DIR: dir, QT_SKIP_BUILD: '1', ...env },
    encoding: 'utf8',
  });
  return { code: res.status, out: res.stdout };
}

describe('live run-all summary', () => {
  it('a requested check that skips itself (exit 77) is a failure, unrequested checks are listed as such', () => {
    const dir = fakeChecks({ good: 0, skipper: 77, other: 0 });
    const res = run(dir, ['good', 'skipper']);
    assert.notEqual(res.code, 0);
    assert.match(res.out, /passed +good/);
    assert.match(res.out, /failed +skipper \(skipped itself/);
    assert.match(res.out, /not requested +other/);
  });

  it('lib.sh only accepts throwaway image tags: a real install image is refused before anything runs', () => {
    const lib = path.resolve('scripts/live/lib.sh');
    const env = { ...process.env, QT_LAB_DIR: '/srv/quietus-live' };
    const guard = (tag: string) =>
      spawnSync('bash', ['-c', `source "${lib}"; qt_image_ok "$1"`, 'x', tag], {
        env: { ...env, QT_IMAGE: 'quietus:build-x' },
      }).status;
    for (const bad of ['quietus:dev', 'quietus:latest', 'quietus', 'docker.io/library/quietus:dev']) {
      assert.equal(guard(bad), 1, bad);
      assert.equal(spawnSync('bash', ['-c', `source "${lib}"`], { env: { ...env, QT_IMAGE: bad } }).status, 2, bad);
    }
    assert.equal(guard('quietus:build-r03-compose-args'), 0);
    // Quietus skips /tmp when it looks for protected data, so a lab there would make check-protected prove nothing.
    assert.equal(spawnSync('bash', ['-c', `source "${lib}"`], { env: { ...env, QT_LAB_DIR: '/tmp/quietus-live' } }).status, 2);
    assert.equal(spawnSync('bash', ['-c', `source "${lib}"`], { env: { ...env, QT_PORT: '18250' } }).status, 2);
  });

  it('a named-only check (QT_ONLY_NAMED: one that costs money, say) does not run in a plain run-all; it runs when named', () => {
    const dir = fakeChecks({ a: 0, paid: 3 });
    const plain = run(dir, [], { QT_ONLY_NAMED: 'paid' });
    assert.equal(plain.code, 0, plain.out);
    assert.match(plain.out, /not requested +paid \(runs only when named\)/);
    const named = run(dir, ['check-paid'], { QT_ONLY_NAMED: 'paid' });
    assert.notEqual(named.code, 0);
    assert.match(named.out, /failed +paid \(exit 3\)/);
  });

  it('all requested checks passing exits 0; a failing one exits non-zero; an unknown name fails', () => {
    const dir = fakeChecks({ a: 0, b: 0, bad: 3 });
    assert.equal(run(dir, ['a', 'check-b']).code, 0);
    const all = run(dir, []);
    assert.notEqual(all.code, 0);
    assert.match(all.out, /failed +bad \(exit 3\)/);
    const unknown = run(dir, ['a', 'nope']);
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.out, /failed +nope \(no such check\)/);
  });
});
