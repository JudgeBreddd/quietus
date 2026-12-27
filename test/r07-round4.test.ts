import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { QuietusDB } from '../src/server/db.js';
import * as docker from '../src/server/docker.js';
import * as shared from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R07 round 4. New symbols are read off the module namespaces, so the code before the fix fails by assertion.

const line = (mountPoint: string) => `36 25 0:50 / ${mountPoint} rw,relatime shared:1 - tmpfs tmpfs rw`;
const ROOT = line('/');

function mountinfo(dir: string, name: string, lines: string[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe('R07 round 4 P2: the archive script checks for a mount below the folder itself', () => {
  it('exits 3 and writes no archive when a mount is below the folder; archives as before when none is', (t) => {
    const dir = fs.realpathSync(tmpDir(t, 'quietus-r07r4-'));
    const folder = path.join(dir, 'data');
    fs.mkdirSync(path.join(folder, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'a.txt'), 'x');
    const sh = Reflect.get(docker, 'ARCHIVE_MOUNT_SH');
    assert.equal(typeof sh, 'string', 'no archive script with the nested check');
    const nested = spawnSync('sh', ['-c', String(sh), 'sh', folder, mountinfo(dir, 'with', [ROOT, line(`${folder}/inner`)])], { encoding: 'buffer' });
    assert.equal(nested.status, 3, nested.stderr.toString());
    assert.equal(nested.stdout.length, 0, 'tar wrote an archive');
    assert.match(nested.stderr.toString(), /another filesystem is mounted at \.\/inner; nothing was archived/);
    const plain = spawnSync('sh', ['-c', String(sh), 'sh', folder, mountinfo(dir, 'without', [ROOT])], { encoding: 'buffer' });
    assert.equal(plain.status, 0, plain.stderr.toString());
    const listed = spawnSync('tar', ['-tf', '-'], { input: plain.stdout, encoding: 'utf8' }).stdout.split('\n');
    assert.ok(listed.includes('./a.txt'), listed.join(','));
  });

  it('a mount that appears after the measure: the backup is refused, no record, no archives left, a plain reason', async (t) => {
    const dir = fs.realpathSync(tmpDir(t, 'quietus-r07r4-'));
    const data = path.join(dir, 'data');
    const cache = path.join(dir, 'cache');
    fs.mkdirSync(path.join(cache, 'inner'), { recursive: true });
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'app.txt'), 'data');
    fs.writeFileSync(path.join(cache, 'c.txt'), 'cache');
    // The measure (an earlier helper) sees no mount; by the time the second folder is archived one is there.
    const before = mountinfo(dir, 'before', [ROOT]);
    const after = mountinfo(dir, 'after', [ROOT, line(`${cache}/inner`)]);
    const client = Object.assign(new docker.DockerClient('/nonexistent.sock', () => []), { selfImage: async () => null });
    Reflect.set(client, 'inContainer', false);
    Reflect.set(client, 'mountReader', async (mount: { source: string }, role: string, script: string) => ({
      cmd: 'sh',
      args: ['-c', script, 'sh', mount.source, role === 'archive' ? after : before],
      helper: null,
    }));
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', mounts: [{ type: 'bind', source: data, destination: '/data' }] }),
      makeContainer({ name: 'app-cache', stackName: 'app', serviceName: 'cache', mounts: [{ type: 'bind', source: cache, destination: '/cache' }] }),
    ]);
    const fake = new FakeDocker({
      listContainers: async () => db.listStacks().flatMap((s) => s.containers),
      measureMount: (...a: Parameters<docker.DockerApi['measureMount']>) => client.measureMount(...a),
      archiveMount: (...a: Parameters<docker.DockerApi['archiveMount']>) => client.archiveMount(...a),
    });
    const backupsDir = path.join(dir, 'backups');
    const mgr = new BackupManager(db, fake, backupsDir);
    mgr.freeBytes = () => 1024 ** 4;
    const err = await mgr.createBackup(db.getStack('app')!, '1.0').then(
      () => '',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    assert.match(err, /^Backup of app stopped after \d of 2 folders: cache \/cache holds another filesystem at \/cache\/inner; Quietus cannot restore that\. Tag the folder backup:skip=\/cache or move the inner one to its own mount\.$/);
    assert.deepEqual(db.listBackups('app'), []);
    assert.deepEqual(fs.existsSync(path.join(backupsDir, 'app')) ? fs.readdirSync(path.join(backupsDir, 'app')) : [], []);
  });
});

describe('R07 round 4 P3-4: the fake reader runs the real nested-only script', () => {
  it('a plain temp folder: no mount below it (the real script over /proc/self/mountinfo)', async (t) => {
    const fake = new FakeDocker({});
    const out = await fake.measureMount({ type: 'bind', source: tmpDir(t, 'quietus-r07r4-') }, 5000, { nestedOnly: true });
    assert.deepEqual(out, { kind: 'dir', bytes: 0, empty: false });
  });

  it('`/` holds mounts below it, and the same fake path names one', async () => {
    const out = await new FakeDocker({}).measureMount({ type: 'bind', source: '/' }, 5000, { nestedOnly: true });
    assert.match(String(out && Reflect.get(out, 'nested')), /^\/[^/]/);
  });
});

describe('R07 round 4 P3-5: when the backup row offers Retry forget', () => {
  it('from FORGET_TRIES failed forgets on, never before', () => {
    const gaveUp = Reflect.get(shared, 'forgetGaveUp');
    assert.equal(typeof gaveUp, 'function', 'no shared forgetGaveUp');
    if (typeof gaveUp !== 'function') return;
    assert.equal(gaveUp({}), false);
    assert.equal(gaveUp({ forgetFailures: shared.FORGET_TRIES - 1 }), false);
    assert.equal(gaveUp({ forgetFailures: shared.FORGET_TRIES }), true);
    assert.equal(gaveUp({ forgetFailures: shared.FORGET_TRIES + 3 }), true);
  });
});
