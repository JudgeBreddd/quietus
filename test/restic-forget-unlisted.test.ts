import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// Restic snapshots no restore point names (records dropped before Quietus kept IDs) are forgotten at the next prune.

function fakeRestic(t: TestContext, dir: string) {
  const bin = path.join(dir, 'restic-bin');
  const log = path.join(dir, 'restic.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'restic'),
    ['#!/bin/sh', `printf '%s\\n' "restic $*" >> "${log}"`, 'case "$1" in', '  snapshots) printf "%s\\n" "${FAKE_SNAPSHOTS:-[]}" ;;', 'esac', ''].join('\n'),
    { mode: 0o755 },
  );
  const saved = { PATH: process.env.PATH, RESTIC_PASSWORD: process.env.RESTIC_PASSWORD, FAKE_SNAPSHOTS: process.env.FAKE_SNAPSHOTS };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.RESTIC_PASSWORD = 'test-only';
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

function rig(t: TestContext) {
  const dir = tmpDir(t, 'quietus-unlisted-');
  const restic = fakeRestic(t, dir);
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web' })]);
  const repo = path.join(dir, 'repo');
  db.updateSettings({ backupBackend: 'restic', resticRepo: repo });
  db.updateStack('app', { retentionCount: 3 });
  const mgr = new BackupManager(db, new FakeDocker() as never, path.join(dir, 'backups'));
  let clock = Date.parse('2026-06-02T00:00:00Z');
  Reflect.set(mgr, 'now', () => clock);
  const rec = (id: string, loc: string, at: string) =>
    db.addBackup({ id, stackName: 'app', driver: 'volume-tar', backend: 'restic', fromTag: '1', location: `restic://${repo}#${loc}`, sizeBytes: 1, createdAt: at, verified: true });
  return { db, mgr, restic, rec, tick: (ms: number) => (clock += ms), stack: () => db.getStack('app')! };
}

const snaps = (...s: [string, string][]) => JSON.stringify(s.map(([id, time]) => ({ id, time })));
const forgets = (calls: string[]) => calls.filter((c) => c.startsWith('restic forget'));

describe('forgetUnlisted', () => {
  it('forgets only the old, unnamed snapshots of the stack, once its tag-only record is gone, at most once a day', async (t) => {
    const r = rig(t);
    r.rec('aaaaaaaa', 'aaaaaaaa', '2026-06-01T03:00:00Z');
    r.rec('bbbbbbbb', 'bbbbbbbb', '2026-06-01T04:00:00Z');
    r.rec('cccccccc', 'cccccccc', '2026-06-01T05:00:00Z');
    r.rec('legacy01', 'quietus:app', '2026-05-01T03:00:00Z');
    process.env.FAKE_SNAPSHOTS = snaps(
      ['aaaaaaaa11', '2026-06-01T03:00:00Z'], ['bbbbbbbb11', '2026-06-01T04:00:00Z'], ['cccccccc11', '2026-06-01T05:00:00Z'],
      ['dddddddd11', '2026-05-01T03:00:00Z'], // the legacy record's, now named by nothing
      ['eeeeeeee11', '2026-06-01T23:30:00Z'], // under an hour old: a backup may still be writing its record
    );
    // The prune drops the tag-only record (4 > 3), then the sweep runs with no tag-only record left.
    assert.equal(await r.mgr.pruneRetention(r.stack()), 1);
    assert.deepEqual(forgets(r.restic.calls()), ['restic forget dddddddd11']);
    assert.ok(r.restic.calls().some((c) => c.startsWith('restic snapshots --json --no-lock --tag quietus:app')));
    assert.ok(r.restic.calls().includes('restic prune'));
    assert.ok(r.db.listWorkLogs().some((l) => l.summary.startsWith('Forgot 1 Restic snapshot(s) of app')));
    await r.mgr.pruneRetention(r.stack());
    assert.equal(forgets(r.restic.calls()).length, 1, 'looked again within the day');
    r.tick(25 * 60 * 60_000);
    process.env.FAKE_SNAPSHOTS = snaps(['aaaaaaaa11', '2026-06-01T03:00:00Z'], ['bbbbbbbb11', '2026-06-01T04:00:00Z'], ['cccccccc11', '2026-06-01T05:00:00Z'], ['eeeeeeee11', '2026-06-01T23:30:00Z']);
    await r.mgr.pruneRetention(r.stack());
    assert.deepEqual(forgets(r.restic.calls()), ['restic forget dddddddd11', 'restic forget eeeeeeee11']);
  });

  it('leaves everything while a tag-only record is still kept, and on a held stack', async (t) => {
    const r = rig(t);
    r.rec('legacy01', 'quietus:app', '2026-05-01T03:00:00Z');
    process.env.FAKE_SNAPSHOTS = snaps(['dddddddd11', '2026-05-01T03:00:00Z']);
    await r.mgr.pruneRetention(r.stack());
    assert.equal(forgets(r.restic.calls()).length, 0, 'counted, not forgotten');
    const n = r.restic.calls().length;
    r.db.deleteBackup('legacy01');
    r.db.setStackHold('app', { since: '2026-06-01T00:00:00Z', restartPolicies: {} } as never);
    r.tick(25 * 60 * 60_000);
    await r.mgr.pruneRetention(r.stack());
    assert.equal(r.restic.calls().length, n, 'a held stack keeps every snapshot');
  });
});

describe('pileUp: the Overview alert for old backups not being removed', () => {
  it('names a stack over 5 restore points, and one over 5 Restic snapshots at the last daily look', async (t) => {
    const r = rig(t);
    for (let i = 0; i < 6; i++) r.rec(`0000000${i}`, `0000000${i}`, `2026-06-01T0${i}:00:00Z`);
    r.db.setStackHold('app', { since: '2026-06-01T00:00:00Z', restartPolicies: {} } as never); // a held stack keeps them all
    assert.deepEqual(r.mgr.pileUp(), [{ stack: 'app', records: 6, snapshots: null }]);
    r.db.setStackHold('app', null);
    for (let i = 0; i < 6; i++) r.db.deleteBackup(`0000000${i}`);
    r.rec('aaaaaaaa', 'aaaaaaaa', '2026-06-01T03:00:00Z');
    r.db.countForgetFailure('aaaaaaaa'); // the repository refused a forget: counted, nothing forgotten
    process.env.FAKE_SNAPSHOTS = snaps(...Array.from({ length: 7 }, (_, i): [string, string] => [`aaaaaaaa${i}0`, '2026-05-01T00:00:00Z']));
    await r.mgr.pruneRetention(r.stack());
    assert.equal(forgets(r.restic.calls()).length, 0);
    assert.deepEqual(r.mgr.pileUp(), [{ stack: 'app', records: 1, snapshots: 7 }]);
  });
});
