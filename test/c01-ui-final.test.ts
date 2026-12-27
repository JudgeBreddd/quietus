/**
 * C01-ui final round: the stack lock fails closed, a self-compare rehearsal counts for nothing, the drawer shows both
 * images in one format, and the poll gives up after 3 failures in a row. Namespace imports, so a missing export is
 * one failing test here, not a file that cannot load.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ComposeTarget } from '../src/server/compose-args.js';
import * as dockerMod from '../src/server/docker.js';
import * as passRule from '../src/server/rehearsal/pass-rule.js';
import * as ui from '../src/client/lib/rehearsal.js';

const src = (f: string) => fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', f), 'utf8');
const D = `sha256:${'1'.repeat(64)}`;
const E = `sha256:${'2'.repeat(64)}`;

describe('C01-ui final 1: the stack lock fails closed', () => {
  it('a client with no locks and no opt-out refuses composeUp and clean-orphans; nothing runs', async () => {
    let ran = 0;
    await assert.rejects(dockerMod.upUnderStackLock(null, 's1', async () => void ran++), /stack locks not wired/);
    const client = new dockerMod.DockerClient('/nonexistent.sock', () => []);
    const target = { stackName: 's1', composeFile: '/nonexistent/compose.yml' } as ComposeTarget;
    await assert.rejects(client.composeUp(target), /stack locks not wired/);
    await assert.rejects(client.composeCleanOrphans(target), /stack locks not wired/);
    assert.equal(ran, 0);
  });

  it('the test-only opt-out runs unlocked, and nothing under src/ uses it', async () => {
    const optOut = (dockerMod as Record<string, unknown>).UNLOCKED_FOR_TESTS as Parameters<typeof dockerMod.upUnderStackLock>[0];
    assert.ok(optOut, 'no UNLOCKED_FOR_TESTS export');
    assert.equal(await dockerMod.upUnderStackLock(optOut, 's1', async () => 'ran'), 'ran');
    const dir = path.resolve(import.meta.dirname, '..', 'src');
    const users = (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && f !== path.join('server', 'docker.ts'))
      .filter((f) => /UNLOCKED_FOR_TESTS|unlockedForTests/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepEqual(users, []);
  });

  it('index.ts wires the locks into the client before anything that can start a stack', () => {
    const idx = src('server/index.ts');
    const wired = idx.indexOf('docker.setStackLocks(locks);');
    assert.ok(wired > 0, 'index.ts does not wire the stack locks');
    // P15-0: the boot sweep, the worker and the schedulers are started by startBackground (background.ts), from index.ts.
    for (const later of ['new StackUpdater(', 'new WorkQueueWorker(', 'new HealthMonitor(', 'createApp(', 'startBackground(']) {
      assert.ok(idx.indexOf(later) > wired, `${later} comes before the locks are wired`);
    }
    for (const moved of ['bootSweep(', 'worker.start()', 'startWindowScheduler(', 'startScheduler(']) {
      assert.ok(src('server/background.ts').includes(moved), `${moved} is no longer started by background.ts`);
    }
  });
});

describe('C01-ui final 2: a self-compare counts for nothing', () => {
  const settled = [{ service: 'app', settled: true, settleS: 2, restarts: 0, logLines: [] }];
  it('decide: a pass with old = new does not count for an auto-update and says why', () => {
    const d = passRule.decide({ baseline: settled, candidate: settled, notRehearsed: [], notes: [], advisory: [], sameImage: true } as passRule.DecideInput);
    assert.equal(d.result, 'passed');
    assert.equal(d.countsForAutoUpdate, false);
    assert.equal((d as { sameImage?: boolean }).sameImage, true);
    assert.ok(d.reasons.some((r) => /compared the image with itself/.test(r)), d.reasons.join('\n'));
    const other = passRule.decide({ baseline: settled, candidate: settled, notRehearsed: [], notes: [], advisory: [] });
    assert.equal(other.countsForAutoUpdate, true);
  });

  it('the badge reads neutral for a self-compare (from the report, or from the digests on an older row)', () => {
    const row = (report: ui.RehearsalReportView | null, oldDigest = `r/app@${D}`, newDigest = `r/app@${D}`): ui.RehearsalRowView => ({
      id: 'x', stack: 's', service: 'app', oldDigest, newDigest, network: 'sealed', result: 'passed', reasons: [], report, startedAt: 'a', finishedAt: 'b',
    });
    for (const r of [row({ result: 'passed', reasons: [], sameImage: true } as ui.RehearsalReportView, `r/app@${D}`, `r/app@${E}`), row(null)]) {
      const b = ui.rehearsalBadge(r);
      assert.equal(b.variant, 'secondary', JSON.stringify(b));
      assert.match(b.label, /same image/);
    }
    assert.equal(ui.rehearsalBadge(row(null, `r/app@${D}`, `r/app@${E}`)).variant, 'success');
  });
});

describe('C01-ui final 3: the drawer shows both images in one format', () => {
  it('a bare digest on either side takes the repo the other side names', () => {
    const l = ui.imageLines(`127.0.0.1:18160/nginx@${D}`, E);
    assert.equal(l.old, `old (registry digest) 127.0.0.1:18160/nginx@${D}`);
    assert.equal(l.new, `new (registry digest) 127.0.0.1:18160/nginx@${E}`);
    // An old image id (bare, no repo) stays an image id; the new side has its repo of its own.
    const m = ui.imageLines(D, `r/app@${E}`);
    assert.equal(m.old, `old (image id) ${D}`);
    assert.equal(m.new, `new (registry digest) r/app@${E}`);
  });
});

describe('C01-ui final: the poll gives up after 3 failures in a row', () => {
  it('two failures keep polling, a success resets, the third in a row says it lost track', () => {
    const step = (ui as Record<string, unknown>).pollStep as (fails: number, err: unknown) => { fails: number; lost: string | null };
    assert.equal(typeof step, 'function', 'no pollStep export');
    let s = step(0, new Error('502'));
    assert.deepEqual(s, { fails: 1, lost: null });
    s = step(s.fails, new Error('502'));
    assert.deepEqual(s, { fails: 2, lost: null });
    assert.deepEqual(step(s.fails, null), { fails: 0, lost: null });
    const lost = step(s.fails, new Error('Bad Gateway'));
    assert.equal(lost.fails, 3);
    assert.match(lost.lost ?? '', /lost track of the running rehearsal \(Bad Gateway\); it may still be running\. Reload to see it\./);
    assert.match(src('client/components/rehearsal-controls.tsx'), /pollStep\(/);
  });
});
