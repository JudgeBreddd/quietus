import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { baseOutcomes, summarizeLiveChecks } from '../scripts/live-summary.js';

const ALL_PASS = [1, 2, 3, 4, 5].map((n) => `PASS ${n} | ok`).join('\n');

describe('live check summary (T04)', () => {
  it('a requested check that was skipped is a failure and the exit code is non-zero', () => {
    const s = summarizeLiveChecks([
      { name: 'base', requested: true, outcome: 'passed' },
      { name: 'UI login', requested: true, outcome: 'skipped', detail: 'no browser' },
    ]);
    assert.equal(s.exitCode, 1);
    assert.equal(s.failed, 1);
    assert.ok(s.lines.includes('failed        | UI login: skipped (no browser)'));
    assert.ok(!s.lines.some((l) => l.includes('ALL REQUESTED LIVE CHECKS PASSED')));
  });

  it('a requested check the run never reached is a failure', () => {
    const s = summarizeLiveChecks([{ name: 'agent', requested: true }]);
    assert.equal(s.exitCode, 1);
    assert.ok(s.lines.includes('failed        | agent: did not run'));
  });

  it('an explicit failure is a failure', () => {
    const s = summarizeLiveChecks([{ name: 'base', requested: true, outcome: 'failed', detail: 'exit 1' }]);
    assert.equal(s.exitCode, 1);
  });

  it('a check that was not requested is listed as not requested and does not fail the run', () => {
    const s = summarizeLiveChecks([
      { name: 'base', requested: true, outcome: 'passed' },
      { name: 'UI login', requested: false },
      { name: 'agent', requested: false, outcome: 'skipped' },
    ]);
    assert.equal(s.exitCode, 0);
    assert.deepEqual(s.lines, [
      'passed        | base',
      'not requested | UI login',
      'not requested | agent',
      'ALL REQUESTED LIVE CHECKS PASSED',
    ]);
  });

  it('a secret in an error detail never reaches the summary lines', () => {
    const key = 'sk-ant-api03-AbC_dEf-123';
    const s = summarizeLiveChecks([
      { name: 'agent', requested: true, outcome: 'failed', detail: `Command failed: docker run -e ANTHROPIC_API_KEY=${key} img` },
      { name: 'other', requested: true, detail: 'did not run: -e DB_PASSWORD=hunter2 -e GH_TOKEN=ghp_x1' },
    ]);
    const text = s.lines.join('\n');
    for (const secret of [key, 'hunter2', 'ghp_x1']) assert.ok(!text.includes(secret), `leaked ${secret}`);
    assert.ok(text.includes('ANTHROPIC_API_KEY=***'));
  });
});

describe('inner run outcomes (T04)', () => {
  it('all PASS lines and exit 0: every base check and the exit code pass', () => {
    const checks = baseOutcomes(ALL_PASS, 0);
    assert.equal(checks.length, 6);
    assert.ok(checks.every((c) => c.outcome === 'passed'));
    assert.equal(summarizeLiveChecks(checks).exitCode, 0);
  });

  it('PASS 1-2 then exit 1: check 3 failed, 4-5 did not run, the exit code failed', () => {
    const checks = baseOutcomes('PASS 1 | a\nPASS 2 | b\nAssertionError', 1);
    assert.deepEqual(checks.map((c) => c.outcome), ['passed', 'passed', 'failed', undefined, undefined, 'failed']);
    const s = summarizeLiveChecks(checks);
    assert.equal(s.exitCode, 1);
    assert.ok(s.lines.some((l) => l.startsWith('failed        | 4 ') && l.endsWith('did not run')));
  });

  it('all PASS lines but exit 1: check 5 is not blamed, the exit-code entry fails', () => {
    const checks = baseOutcomes(ALL_PASS, 1);
    assert.ok(checks.slice(0, 5).every((c) => c.outcome === 'passed'));
    assert.deepEqual(checks[5], { name: 'inner run exit code', requested: true, outcome: 'failed', detail: 'inner run exited 1' });
    assert.equal(summarizeLiveChecks(checks).exitCode, 1);
  });

  it('a PASS line for a later check without the earlier one does not count the earlier one', () => {
    assert.equal(baseOutcomes('PASS 2 | b', 0)[0]?.outcome, 'failed');
  });
});
