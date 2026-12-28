import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { StackUpdater } from '../src/server/updater.js';
import { isFailedUpdate } from '../src/shared/failed-update.js';
import { manualMoveFor, manualMoveLine } from '../src/shared/manual-move.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

describe('an update that needs a manual move (0.2.2)', () => {
  it('finds the sentence in a log or a report', () => {
    for (const [text, want] of [
      ['Tried it. 2.x needs PostgreSQL and a manual data export/import. It refused to start.', '2.x needs PostgreSQL and a manual data export/import.'],
      ['boot\n\x1b[31mError: SQLite is no longer supported\x1b[0m\nbye', 'Error: SQLite is no longer supported'],
      ['FATAL:  database files are incompatible with server', 'FATAL:  database files are incompatible with server'],
      ['The data directory was initialized by PostgreSQL version 15, which is not compatible with this version 16.4.', 'The data directory was initialized by PostgreSQL version 15, which is not compatible with this version 16.4.'],
      ['You must first upgrade to 28.0.', 'You must first upgrade to 28.0.'],
      ['Migrate the database manually, DB_PASSWORD=hunter2', 'Migrate the database manually, DB_PASSWORD=[redacted]'],
    ] as const) assert.equal(manualMoveLine(text), want);
  });

  it('leaves ordinary failures, normal migrations and one-way upgrades alone', () => {
    for (const text of ['', 'Running migration 0042_add_users\nMigrations complete', 'listen EADDRINUSE 0.0.0.0:80', 'No manual migration is needed.', "It doesn't need a manual data import.", 'This is a one-way upgrade; a backup is required.', 'SQLite database opened', 'plugin foo is not supported']) {
      assert.equal(manualMoveLine(text), null, text);
    }
  });

  const rec = { serviceName: 'web', tag: '2.1.10', failedAt: '2026-01-01T00:00:00Z', message: 'x', manualMove: 'move it' };
  const blocked = (tag: string, f = rec, runs?: string) =>
    isFailedUpdate({ failedUpdates: [f], ...(runs ? { containers: [makeContainer({ name: 'w', stackName: 'app', serviceName: 'web', image: `a:${runs}`, currentTag: runs })] } : {}) }, { serviceName: 'web', tag, digest: 'sha256:new' });

  it('blocks that version and newer ones, not fixes of the old line or another service', () => {
    for (const t of ['2.1.10', 'v2.1.11', '2.2', '3.0.0-alpine', '2']) assert.equal(blocked(t), true, t);
    for (const t of ['2.1.9', '1.15.2', '1', 'latest', 'nightly']) assert.equal(blocked(t), false, t);
    assert.equal(isFailedUpdate({ failedUpdates: [rec] }, { serviceName: 'db', tag: '3.0' }), false);
    const { manualMove: _, ...plain } = rec;
    assert.equal(isFailedUpdate({ failedUpdates: [plain] }, { serviceName: 'web', tag: '2.1.11' }), false, 'an ordinary failure blocks its own version only');
  });

  it('blocks a moving tag whatever image it holds next', () => assert.equal(blocked('latest', { ...rec, tag: 'latest' }), true));

  it('is over once the service runs that version or a newer one', () => {
    assert.equal(blocked('2.2.0', rec, '1.15.0'), true);
    assert.equal(blocked('2.2.0', rec, '2.1.10'), false);
    assert.equal(blocked('2.2.0', rec, '2.1.11'), false);
  });

  it('the record outlives a fix of the old line and a newer failure, and ends when the move worked', (t) => {
    const dir = tmpDir(t, 'q-move-');
    const db = new QuietusDB(path.join(dir, 'q.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'w', stackName: 'app', serviceName: 'web', image: 'a:1.0', currentTag: '1.0' })]);
    const docker = new FakeDocker({});
    const u = new StackUpdater(db, docker, new BackupManager(db, docker, path.join(dir, 'b')), path.join(dir, 's'));
    const set = (u as unknown as { setFailedUpdate(s: string, t: { serviceName: string; tag: string }, m: string | null): void }).setFailedUpdate.bind(u);
    const stands = (tag: string) => manualMoveFor(db.getStack('app')!, 'web', tag)?.tag;
    u.noteManualMove('app', { serviceName: 'web', tag: '2.1.10' }, 'All fine, nothing to say.');
    assert.equal(stands('2.1.10'), undefined);
    u.noteManualMove('app', { serviceName: 'web', tag: '2.1.10' }, 'It needs a manual data export.');
    set('app', { serviceName: 'web', tag: '1.15.2' }, 'interrupted');
    set('app', { serviceName: 'web', tag: '1.15.2' }, null);
    assert.equal(stands('2.1.10'), '2.1.10', 'a fix of the old line works');
    set('app', { serviceName: 'web', tag: '2.1.10' }, 'interrupted');
    set('app', { serviceName: 'web', tag: '2.1.10' }, 'Health check failed');
    assert.equal(stands('2.1.10'), '2.1.10', 'the owner tried it again and it failed');
    set('app', { serviceName: 'web', tag: '2.2.0' }, 'Health check failed');
    assert.equal(stands('2.1.11'), '2.1.10', 'a newer version failed');
    set('app', { serviceName: 'web', tag: '2.2.0' }, null);
    assert.deepEqual(db.getStack('app')?.failedUpdates, []);
  });
});
