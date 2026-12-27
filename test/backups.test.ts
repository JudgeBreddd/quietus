import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const ORIGINAL_STATE = JSON.stringify({ version: 1, items: ['a', 'b', 'c'] });

/** A stack `myvol` with a non-empty bind volume, and a backup manager. */
function setup(t: TestContext) {
  const dir = tmpDir(t, 'quietus-bkp-');
  const dataVol = path.join(dir, 'vol-data');
  const backupsDir = path.join(dir, 'backups');
  fs.mkdirSync(path.join(dataVol, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dataVol, 'state.json'), ORIGINAL_STATE, 'utf8');
  fs.writeFileSync(path.join(dataVol, 'nested', 'note.txt'), 'hello quietus backup roundtrip', 'utf8');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({
      id: 'c20',
      name: 'myvol',
      image: 'alpine:3.20',
      currentTag: '3.20',
      mounts: [{ type: 'bind', source: dataVol, destination: '/data' }],
    }),
  ]);
  const docker = new FakeDocker({ listContainers: async () => db.getStack('myvol')?.containers ?? [], containerLifecycle: async (_n, op) => op });
  return { db, dataVol, backupsDir, stack: db.getStack('myvol')!, mgr: new BackupManager(db, docker, backupsDir) };
}

describe('Backups: volume round trip', () => {
  it('backs up a non-empty bind volume to a verified archive over 32 bytes', async (t) => {
    const { mgr, stack } = setup(t);
    const rec = await mgr.createBackup(stack, '3.20');
    assert.ok(rec);
    assert.equal(rec.driver, 'volume-tar');
    assert.equal(rec.verified, true);
    assert.ok(rec.sizeBytes > 32, `Expected archive > 32 bytes, got ${rec.sizeBytes}`);
    assert.ok(fs.existsSync(rec.location));
  });

  it('restores the exact original files over changed and deleted ones', async (t) => {
    const { mgr, stack, dataVol } = setup(t);
    const rec = await mgr.createBackup(stack, '3.20');
    assert.ok(rec);
    fs.writeFileSync(path.join(dataVol, 'state.json'), '{"corrupted":true}', 'utf8');
    fs.unlinkSync(path.join(dataVol, 'nested', 'note.txt'));
    await mgr.restoreBackup(stack, rec.id);
    assert.equal(fs.readFileSync(path.join(dataVol, 'state.json'), 'utf8'), ORIGINAL_STATE);
    assert.equal(fs.readFileSync(path.join(dataVol, 'nested', 'note.txt'), 'utf8'), 'hello quietus backup roundtrip');
  });

  it('a Restic backup with no RESTIC_PASSWORD throws and leaves no staging folder', async (t) => {
    const { mgr, stack, db, backupsDir } = setup(t);
    assert.ok(await mgr.createBackup(stack, '3.20'));
    db.updateSettings({ backupBackend: 'restic' });
    const prevPw = process.env.RESTIC_PASSWORD;
    delete process.env.RESTIC_PASSWORD;
    t.after(() => {
      if (prevPw !== undefined) process.env.RESTIC_PASSWORD = prevPw;
    });
    const beforeDirs = fs.readdirSync(path.join(backupsDir, 'myvol'));
    await assert.rejects(() => mgr.createBackup(stack, '3.21'), /RESTIC_PASSWORD/);
    assert.deepEqual(fs.readdirSync(path.join(backupsDir, 'myvol')), beforeDirs);
  });
});
