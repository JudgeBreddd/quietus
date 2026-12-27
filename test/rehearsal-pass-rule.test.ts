import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type DecideInput, type ServiceRun, decide, normalizeLine, summaryLines } from '../src/server/rehearsal/pass-rule.js';

const run = (over: Partial<ServiceRun> = {}): ServiceRun => ({ service: 'app', settled: true, settleS: 12, restarts: 0, logLines: [], ...over });
const input = (over: Partial<DecideInput> = {}): DecideInput => ({ baseline: [run()], candidate: [run()], notRehearsed: [], notes: [], advisory: [], ...over });

describe('normalizeLine (spec § a7)', () => {
  it('keeps error lines only, without timestamps, UUIDs, hex ids and big numbers', () => {
    assert.equal(normalizeLine('2026-12-10T06:54:54.123Z INFO started'), null);
    assert.equal(
      normalizeLine('2026-12-10T06:54:54.123Z ERROR job 3f2a9c1e-1b2c-4d5e-8f90-0a1b2c3d4e5f in container 4fc13904fe05abcd failed after 15342 ms'),
      'ERROR job in container failed after ms',
    );
    assert.equal(normalizeLine('[06:54:54.5] Fatal: worker 12 died'), '[] Fatal: worker 12 died');
  });
});

describe('decide', () => {
  it('a baseline error repeated with another timestamp is not new; one new error fails', () => {
    const base = [run({ logLines: ['2026-12-10T01:00:00Z error: cache miss 4411'] })];
    assert.equal(decide(input({ baseline: base, candidate: [run({ logLines: ['2026-12-10T02:00:00Z error: cache miss 9876'] })] })).result, 'passed');
    const d = decide(input({ baseline: base, candidate: [run({ logLines: ['panic: migration 42 failed'] })] }));
    assert.equal(d.result, 'failed');
    assert.deepEqual(d.services[0]?.newErrors, ['panic: migration 42 failed']);
    assert.equal(d.countsForAutoUpdate, false);
  });
  // p14: bigcapital's migration one-shot leaves its MySQL connections open when it exits, at every start, old image
  // or new. The rehearsal stops and starts the copy between baseline and candidate; Docker then hands out the copy
  // addresses again (replay 9c315570afc6: the one-shot had 10.213.0.39, then 10.213.0.40), and mysqld counts its
  // connections from 1 again (copy b34ba15a98a6: ids 10, 12, 11, then 9, 11, 10). Neither is the new image's doing.
  const aborted = (conn: number, db: string, host: string, at = '5:30:17'): string =>
    `2026-12-11  ${at} 137776724973312 [Warning] Aborted connection ${conn} to db: '${db}' user: 'bigcapital' host: '${host}' (Got an error reading communication packets)`;
  it('an error the old image logged is not new when only the client address of a copy container changed', () => {
    const base = [run({ service: 'mysql', logLines: [aborted(9, 'bigcapital_system', '10.213.0.39'), aborted(10, 'bigcapital_system', '10.213.0.39'), aborted(11, 'bigcapital_tenant_1', '10.213.0.39')] })];
    const cand = [run({ service: 'mysql', logLines: [aborted(9, 'bigcapital_system', '10.213.0.40', '5:30:44'), aborted(11, 'bigcapital_tenant_1', '10.213.0.40', '5:30:48'), aborted(10, 'bigcapital_system', '10.213.0.40', '5:30:48')] })];
    // Review P1-1: only an address inside the copy's own subnets is dropped (the runner passes them in).
    const d = decide(input({ baseline: base, candidate: cand, copySubnets: ['10.213.0.32/27'] }));
    assert.deepEqual(d.reasons, []);
    assert.equal(d.result, 'passed');
    assert.equal(decide(input({ baseline: base, candidate: cand })).result, 'failed', 'with no copy subnet known, no address is dropped');
    assert.equal(decide(input({ baseline: base, candidate: cand, copySubnets: ['10.213.0.0/27'] })).result, 'failed', 'an address outside the copy subnets stays');
    // The port stays as written. A client's source port is over 9999 and goes with the big numbers, as before.
    const port = decide(input({ copySubnets: ['10.213.0.32/27'], baseline: [run({ logLines: ['error: read tcp 10.213.0.39:41234->10.213.0.34:5432: connection reset'] })], candidate: [run({ logLines: ['error: read tcp 10.213.0.40:50112->10.213.0.35:5432: connection reset'] })] }));
    assert.equal(port.result, 'passed', 'copy addresses with a source port');
  });
  it('review P1-1: loopback, 0.0.0.0, an outside address, a port and a version are never dropped, so a real new error stays new', () => {
    const copySubnets = ['10.213.0.32/27'];
    const isNew = (was: string, now: string): void => {
      const d = decide(input({ copySubnets, baseline: [run({ logLines: [was] })], candidate: [run({ logLines: [now] })] }));
      assert.equal(d.result, 'failed', now);
      assert.deepEqual(d.services[0]?.newErrors.length, 1, now);
      assert.equal(d.countsForAutoUpdate, false);
    };
    isNew('Error: connect ECONNREFUSED 10.213.0.35:3306', 'Error: connect ECONNREFUSED 127.0.0.1:3306');
    isNew('error: listen tcp 0.0.0.0:80: bind: address already in use', 'error: listen tcp 0.0.0.0:443: bind: address already in use');
    isNew('error: plugin 1.2.3.4 failed to load', 'error: plugin 1.2.3.5 failed to load');
    isNew('error: dial tcp 192.168.1.10:53: i/o timeout', 'error: dial tcp 192.168.1.11:53: i/o timeout');
    isNew('error: dial tcp 10.213.0.39:80: connection refused', 'error: dial tcp 10.213.0.40:443: connection refused');
    // The fast-fail branch compares exit-log lines by the same rule.
    const fast = decide(input({ copySubnets, oldRunsAgain: true, baseline: [run({ logLines: ['connect ECONNREFUSED 10.213.0.35:3306'] })], candidate: [run({ exitedFast: true, settled: false, logLines: ['connect ECONNREFUSED 127.0.0.1:3306'] })] }));
    assert.deepEqual(fast.services[0]?.newErrors, ['connect ECONNREFUSED 127.0.0.1:3306']);
    const fastSame = decide(input({ copySubnets, oldRunsAgain: true, baseline: [run({ logLines: ['connect ECONNREFUSED 10.213.0.35:3306'] })], candidate: [run({ exitedFast: true, settled: false, logLines: ['connect ECONNREFUSED 10.213.0.36:3306'] })] }));
    assert.deepEqual(fastSame.services[0]?.newErrors, []);
  });
  it('review P3-7: a date is dropped whole, also before a one-digit hour, so an old error is not new across midnight', () => {
    assert.equal(normalizeLine('2026-12-11  5:30:17 0 [ERROR] InnoDB: cannot open'), '0 [ERROR] InnoDB: cannot open');
    assert.equal(normalizeLine('2026-12-12  0:01:02 0 [ERROR] InnoDB: cannot open'), '0 [ERROR] InnoDB: cannot open');
    assert.equal(normalizeLine('2026-12-12 error: nightly job failed'), 'error: nightly job failed');
    const d = decide(input({ baseline: [run({ logLines: ['2026-12-11 23:59:58 0 [ERROR] InnoDB: cannot open'] })], candidate: [run({ logLines: ['2026-12-12  0:00:03 0 [ERROR] InnoDB: cannot open'] })] }));
    assert.equal(d.result, 'passed');
  });
  it('an error the old image logged is not new when only its connection id changed', () => {
    const base = [run({ service: 'mysql', logLines: [aborted(10, 'bigcapital_system', '10.213.0.7'), aborted(12, 'bigcapital_tenant_1', '10.213.0.7'), aborted(11, 'bigcapital_system', '10.213.0.7')] })];
    const cand = [run({ service: 'mysql', logLines: [aborted(9, 'bigcapital_system', '10.213.0.7'), aborted(11, 'bigcapital_tenant_1', '10.213.0.7'), aborted(10, 'bigcapital_system', '10.213.0.7')] })];
    assert.equal(decide(input({ baseline: base, candidate: cand })).result, 'passed');
  });
  it('the same kind of line about another database, with another cause, or with another small number is still new', () => {
    const base = [run({ service: 'mysql', logLines: [aborted(9, 'bigcapital_system', '10.213.0.39'), 'panic: migration 41 failed', 'error: exit status 1'] })];
    const fails = (line: string): void => {
      const d = decide(input({ baseline: base, candidate: [run({ service: 'mysql', logLines: [line] })] }));
      assert.equal(d.result, 'failed', line);
      assert.equal(d.services[0]?.newErrors.length, 1, line);
    };
    fails(aborted(9, 'bigcapital_other', '10.213.0.39'));
    fails(aborted(9, 'bigcapital_system', '10.213.0.39').replace('Got an error reading', 'Got an error writing'));
    fails('panic: migration 42 failed');
    fails('error: exit status 2');
  });
  it('no settle fails; the restart count is reported, never a rule (copies run restart "no": a crash is "did not settle")', () => {
    const r = decide(input({ candidate: [run({ restarts: 2 })] }));
    assert.doesNotMatch(r.reasons.join(), /restarts/);
    assert.equal(r.services[0]?.restarts, 2);
    assert.match(decide(input({ candidate: [run({ settled: false })] })).reasons.join(), /did not settle/);
  });
  it('a baseline that does not settle, or any skip, gives not rehearsed with its reason', () => {
    const d = decide(input({ baseline: [run({ settled: false })] }));
    assert.equal(d.result, 'not rehearsed');
    assert.match(d.reasons[0] ?? '', /baseline did not settle \(app\)/);
    assert.deepEqual(decide(input({ notRehearsed: ['not rehearsed: app: /data (shared with jellyfin)'] })).reasons, ['not rehearsed: app: /data (shared with jellyfin)']);
  });
  // p15: bigcapital's migration one-shot exited 1 on the copy (its MySQL was still starting on a slow disk). The reason
  // is what the phase 15 table and the "not rehearsed" list show: it must name the exit code and why, read cold.
  it('a baseline service that exited non-zero says so in the reason: its exit code and its last error lines', () => {
    const logLines = [
      'Using environment: production',
      '\u001b[31mError: connect ECONNREFUSED 10.213.0.35:3306\u001b[0m',
      '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1555:16)',
      `error Command failed with exit code 1. ${'x'.repeat(400)}`,
      '',
    ];
    const d = decide(input({ baseline: [run(), run({ service: 'database_migration', settled: false, settleS: null, exitCode: 1, logLines })], candidate: null }));
    assert.equal(d.result, 'not rehearsed');
    assert.equal(d.reasons.length, 1);
    assert.equal(
      d.reasons[0],
      `not rehearsed: the baseline did not settle (database_migration exited with code 1; its last log lines: "Error: connect ECONNREFUSED 10.213.0.35:3306" | "error Command failed with exit code 1. ${'x'.repeat(161)}")`,
    );
    // No error word in the log: the last two lines that say anything. No log at all: the exit code alone.
    const plain = decide(input({ baseline: [run({ settled: false, exitCode: 137, logLines: ['a', 'b', 'c', ' '] })] }));
    assert.equal(plain.reasons[0], 'not rehearsed: the baseline did not settle (app exited with code 137; its last log lines: "b" | "c")');
    assert.equal(decide(input({ baseline: [run({ settled: false, exitCode: 2 })] })).reasons[0], 'not rehearsed: the baseline did not settle (app exited with code 2)');
    // Still running at the ceiling (no exit code): as before, next to one that exited.
    const two = decide(input({ baseline: [run({ service: 'db', settled: false }), run({ settled: false, exitCode: 2 })] }));
    assert.equal(two.reasons[0], 'not rehearsed: the baseline did not settle (db, app exited with code 2)');
  });
  it('fast-fail: the new image exits and the old one runs again', () => {
    const d = decide(input({ candidate: [run({ exitedFast: true, settled: false })], oldRunsAgain: true }));
    assert.equal(d.result, 'failed');
    assert.match(d.reasons[0] ?? '', /new image exits on this data, old image still runs/);
  });
  // p13 t5 (tududi 1.14.0 -> 2.1.6 on the real stack): the candidate's own last words say why it exited. They hold no
  // error word, so the error filter dropped them and the report said only "exits". Lines the old image also logged stay out.
  it('fast-fail: the report carries the exited service log lines the old image did not log', () => {
    const why = 'A tududi 1.x SQLite database was found, but tududi 2.0 runs on PostgreSQL only';
    // The size keeps its digits: lines are compared digit-stripped, but reported as logged.
    const file = '/app/db/production.sqlite3 (126976 bytes)';
    const d = decide(input({
      baseline: [run({ logLines: ['2026-12-10T22:25:01Z Server listening on port 3002'] })],
      candidate: [run({ exitedFast: true, settled: false, logLines: ['2026-12-10T22:26:40Z Server listening on port 3002', why, file, 'Exiting.'] })],
      oldRunsAgain: true,
    }));
    assert.equal(d.result, 'failed');
    assert.match(d.reasons[0] ?? '', /new image exits on this data, old image still runs \(app\)/);
    assert.deepEqual(d.reasons.slice(1), [`app: exit log: ${why}`, `app: exit log: ${file}`, 'app: exit log: Exiting.']);
    assert.deepEqual(d.services, [{ service: 'app', settleS: 12, restarts: 0, newErrors: [why, file, 'Exiting.'] }]);
    const gone = decide(input({ candidate: [run({ exitedFast: true, settled: false, logLines: [why] })], oldRunsAgain: false }));
    assert.equal(gone.result, 'not rehearsed');
    assert.deepEqual(gone.reasons.slice(1), [`app: exit log: ${why}`]);
  });
  it('exit log lines lose terminal colour codes (garage v2.6.0 logs them on the real stack)', () => {
    const d = decide(input({ candidate: [run({ exitedFast: true, settled: false, logLines: ['\u001b[2m\u001b[0m \u001b[32m INFO\u001b[0m loading', '\u001b[31mError:\u001b[0m legacy replication_mode'] })], oldRunsAgain: true }));
    assert.deepEqual(d.reasons.slice(1), ['app: exit log: INFO loading', 'app: exit log: Error: legacy replication_mode']);
  });
  it('exit log lines lose every control sequence (OSC title, cursor CSI, bell, bare bytes) and stop at 500 chars', () => {
    const odd = '\u001b]0;window title\u0007\u001b[2K\u001b[1Gstarting\u0008\u0000 up\u001b(B';
    const long = `E ${'x'.repeat(2000)}`;
    const d = decide(input({ candidate: [run({ exitedFast: true, settled: false, logLines: [odd, long] })], oldRunsAgain: true }));
    assert.deepEqual(d.reasons.slice(1), ['app: exit log: starting up', `app: exit log: ${long.slice(0, 500)}`]);
    assert.deepEqual(d.services[0]?.newErrors.map((l) => l.length), [11, 500]);
  });
  it('no data check gives data: not proven, never ok', () => {
    assert.equal(decide(input()).data, 'not proven');
    assert.equal(decide(input({ dataCheck: { ok: true, detail: 'rows equal' } })).data, 'proven');
    assert.equal(decide(input({ dataCheck: { ok: false, detail: 'rows 3 vs 5' } })).result, 'failed');
  });
  it('result order: passed, passed with notes (counts), advisory (does not count), not rehearsed', () => {
    assert.equal(decide(input()).result, 'passed');
    const notes = decide(input({ notes: ['cache: redis started empty (cache)'] }));
    assert.equal(notes.result, 'passed with notes');
    assert.equal(notes.countsForAutoUpdate, true);
    const adv = decide(input({ notes: ['x'], advisory: ['app: /data: advisory: sqlite on a non-snapshot copy'] }));
    assert.equal(adv.result, 'advisory');
    assert.equal(adv.countsForAutoUpdate, false);
    assert.equal(decide(input({ advisory: ['a'], notRehearsed: ['not rehearsed: b'] })).result, 'not rehearsed');
  });
  it('the summary keeps notes, advisory and not rehearsed on separate lines, with the class list under them', () => {
    const plan = { notes: ['cache: redis started empty (cache)'], advisory: [], notRehearsed: ['not rehearsed: db: /x (y)'], classes: [{ svc: 'db', target: '/x', cls: 'skip' }] };
    const lines = summaryLines(decide(input({ notRehearsed: plan.notRehearsed })), plan);
    assert.deepEqual(lines, ['not rehearsed: db: /x (y)', 'notes: cache: redis started empty (cache)', 'advisory: none', 'not rehearsed: db: /x (y)', 'data: not proven', '  db: /x: skip']);
  });
});
