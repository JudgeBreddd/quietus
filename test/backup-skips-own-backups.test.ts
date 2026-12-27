import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const GB = 1024 ** 3;

// 2026-12-17 live: the quietus stack's nightly backup was refused every night because it tried to save /backups
// (35 GB, Quietus's own backups) and that is over the 20 GB limit.
it("a stack mounting Quietus's own backups folder backs up without it, even when it is over the limit", async (t) => {
  const dir = tmpDir(t, 'quietus-own-backups-');
  const backups = path.join(dir, 'backups');
  const data = path.join(dir, 'data');
  fs.mkdirSync(backups, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'quietus.db'), 'db');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({
      name: 'quietus',
      stackName: 'quietus',
      serviceName: 'quietus',
      image: 'quietus:1',
      currentTag: '1',
      mounts: [
        { type: 'bind', source: data, destination: '/data' },
        { type: 'bind', source: backups, destination: '/backups' },
      ],
    }),
  ]);
  const docker = new FakeDocker({
    listContainers: async () => db.listStacks().flatMap((s) => s.containers),
    containerLifecycle: async (_name, op) => op,
    measureMount: async (m) => ({ kind: 'dir', bytes: m.source === backups ? 35 * GB : 2, empty: false }),
  });
  const mgr = new BackupManager(db, docker, backups);
  mgr.freeBytes = () => 1000 * GB;
  const rec = await mgr.createBackup(db.getStack('quietus')!, '1');
  assert.ok(rec);
  assert.deepEqual(
    rec.mounts?.map((m) => m.destination),
    ['/data'],
  );
});
