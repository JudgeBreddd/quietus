import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as backups from '../src/server/backups.js';
import * as docker from '../src/server/docker.js';
import { QuietusDB } from '../src/server/db.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R07 round 3, second pass: the mount-point reader fed a mountinfo file (round 4 P3-2: as a script argument, never an
// environment switch), the restore load script's exit-3 fail-safe, and the nested refusal for a path too long to tag.

const line = (mountPoint: string) => `36 25 0:50 / ${mountPoint} rw,relatime shared:1 - tmpfs tmpfs rw`;
const ROOT = line('/');

function mountinfo(dir: string, lines: string[]): string {
  const file = path.join(dir, 'mountinfo');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

/** $n of the nested-mount check for `folder`, reading `info` (its second argument) instead of /proc/self/mountinfo. */
function nestedBelow(folder: string, info: string): string {
  const r = spawnSync('sh', ['-c', `${docker.nestedMountSh(2)}; printf %s "$n"`, 'sh', folder, info], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

describe('R07 round 3: the mount-point reader decodes every mountinfo escape and fails closed', () => {
  it('a mount below the folder whose path holds a space, a tab, a backslash or a newline is found, decoded', (t) => {
    const dir = tmpDir(t, 'quietus-r07mi-');
    const cases: Array<[string, string]> = [
      [String.raw`/qf/my\040inner`, '/my inner'],
      [String.raw`/qf/t\011t`, '/t\tt'],
      [String.raw`/qf/a\134b`, '/a\\b'],
      [String.raw`/qf/x\012y`, '/x\ny'],
    ];
    for (const [raw, want] of cases) {
      assert.equal(nestedBelow('/qf', mountinfo(dir, [ROOT, line(raw)])), want, raw);
    }
  });

  it('a folder whose own path holds a backslash is matched as it is (no awk -v unescaping)', (t) => {
    const dir = tmpDir(t, 'quietus-r07mi-');
    assert.equal(nestedBelow('/qf/b\\x', mountinfo(dir, [ROOT, line(String.raw`/qf/b\134x/in`)])), '/in');
  });

  it('a prefix sibling (/qf/inner2 for the folder /qf/inner) does not match; a real mount below it does', (t) => {
    const dir = tmpDir(t, 'quietus-r07mi-');
    assert.equal(nestedBelow('/qf/inner', mountinfo(dir, [ROOT, line('/qf/inner2'), line('/qf/inner/deep')])), '/deep');
  });

  it('a line it cannot parse or decode, or a mountinfo it cannot read, counts as another file system (fails closed)', (t) => {
    const dir = tmpDir(t, 'quietus-r07mi-');
    assert.match(nestedBelow('/qf', mountinfo(dir, [ROOT, line(String.raw`/elsewhere\9zz`)])), /^\/\(/);
    assert.match(nestedBelow('/qf', mountinfo(dir, [ROOT, '36 25 0:50'])), /^\/\(/);
    assert.match(nestedBelow('/qf', path.join(dir, 'no-such-mountinfo')), /^\/\(/);
  });
});

describe('R07 round 3: the restore load script', () => {
  it('exits 3 and deletes nothing when a mount appeared below the folder', (t) => {
    const dir = fs.realpathSync(tmpDir(t, 'quietus-r07mi-'));
    const folder = path.join(dir, 'data');
    fs.mkdirSync(path.join(folder, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'marker.txt'), 'keep me');
    const info = mountinfo(dir, [ROOT, line(`${folder}/inner`)]);
    const r = spawnSync('sh', ['-c', backups.RESTORE_LOAD_SH, 'sh', folder, '-z', info], { input: '', encoding: 'utf8' });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /another filesystem is mounted at \.\/inner; nothing was deleted/);
    assert.equal(fs.readFileSync(path.join(folder, 'marker.txt'), 'utf8'), 'keep me');
    assert.ok(fs.existsSync(path.join(folder, 'inner')));
  });
});

describe('R07 round 3: the nested refusal for a path too long to tag', () => {
  it('a bind destination over 52 characters gets no backup:skip= suggestion it could not set', async (t) => {
    const dir = tmpDir(t, 'quietus-r07mi-');
    const data = path.join(dir, 'data');
    fs.mkdirSync(data, { recursive: true });
    const dest = `/${'d'.repeat(60)}`;
    const db = new QuietusDB(path.join(dir, 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ name: 'app-web', stackName: 'app', serviceName: 'web', mounts: [{ type: 'bind', source: data, destination: dest }] })]);
    const fake = new FakeDocker({
      listContainers: async () => db.listStacks().flatMap((s) => s.containers),
      measureMount: async () => ({ kind: 'dir' as const, bytes: 0, empty: false, nested: '/inner' }),
    });
    const mgr = new backups.BackupManager(db, fake, path.join(dir, 'backups'));
    mgr.freeBytes = () => 1024 ** 4;
    const err = await mgr.createBackup(db.getStack('app')!, '1.0').then(
      () => '',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    assert.equal(
      err,
      `Backup of app refused before anything was copied: web ${dest} holds another filesystem at ${dest}/inner; Quietus cannot restore that. ` +
        'Move the inner one to its own mount (its path is too long for a backup:skip= tag).',
    );
  });
});
