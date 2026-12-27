import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DockerRun } from '../src/server/rehearsal/helper.js';
import { checkRehearsalDir } from '../src/server/rehearsal/runner.js';
import { sweep } from '../src/server/rehearsal/sweep.js';

/**
 * The confinement rules of the rehearsal scratch (c01 review P0/P2), with every folder and marker built by hand so
 * the tests stand on their own against any sweep: only `sweep` and `checkRehearsalDir` come from the source.
 */
const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const A = 'abc123abc123';
const B = 'b2b2b2b2b2b2';

/** `<dir>/qreh` (mode 0700) marked for `owner`, with `qreh/<id>` scratch dirs marked for it too. */
async function handBuilt(dir: string, owner: string, ids: string[]): Promise<string> {
  const root = path.join(dir, 'qreh');
  await mkdir(dir, { recursive: true });
  await mkdir(root, { mode: 0o700 });
  await writeFile(path.join(root, '.quietus-owner'), `${owner}\n`);
  for (const id of ids) {
    await mkdir(path.join(root, id), { mode: 0o700 });
    await writeFile(path.join(root, id, '.qreh'), `${owner} ${id}\n`);
    await writeFile(path.join(root, id, 'copied.db'), 'x');
  }
  return root;
}

/** Lists nothing; the helper (`docker run`) empties what it is pointed at, as the real one does as root. */
function fakeDocker(): { run: DockerRun; helpers: string[] } {
  const helpers: string[] = [];
  const run: DockerRun = async (args) => {
    if (args[0] !== 'run') return '';
    const [, src = '', target = ''] = /^type=bind,source=(.*),target=(\/[rs])$/.exec(args.find((a) => a.startsWith('type=bind')) ?? '') ?? [];
    const where = target === '/r' ? path.join(src, path.basename(args.find((a) => a.startsWith('/r/')) ?? '')) : src;
    for (const e of await readdir(where)) await rm(path.join(where, e), { recursive: true });
    helpers.push(path.basename(where));
    return '';
  };
  return { run, helpers };
}

describe('rehearsal confinement', () => {
  it('never touches photos/ beside or inside the rehearsal dir, or an id-shaped dir without its marker', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'qconf-photos-'));
    const dir = path.join(parent, 'reh');
    await mkdir(path.join(parent, 'photos'));
    await writeFile(path.join(parent, 'photos', 'a.jpg'), 'x');
    const root = await handBuilt(dir, ME, [B]);
    await mkdir(path.join(dir, 'photos'));
    await writeFile(path.join(dir, 'photos', 'b.jpg'), 'x');
    await mkdir(path.join(dir, A)); // id-shaped, directly under rehearsalDir
    await mkdir(path.join(root, A)); // id-shaped inside qreh/, no marker
    await mkdir(path.join(root, 'photos'));
    const { run, helpers } = fakeDocker();
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(helpers, [B]);
    assert.equal(existsSync(path.join(root, B)), false);
    for (const p of [path.join(parent, 'photos', 'a.jpg'), path.join(dir, 'photos', 'b.jpg'), path.join(dir, A), path.join(root, A), path.join(root, 'photos')]) {
      assert.ok(existsSync(p), `${p} survived`);
    }
  });

  it('refuses a qreh/ another Quietus marked and leaves it whole', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qconf-foreign-'));
    const root = await handBuilt(dir, OTHER, [A]);
    const { run, helpers } = fakeDocker();
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.match(r.errors.join(';'), /belongs to another Quietus/);
    assert.deepEqual(helpers, []);
    assert.ok(existsSync(path.join(root, A, 'copied.db')));
  });

  it('refuses a symlinked qreh/<id> whose target carries a forged marker, and the target is untouched', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qconf-link-'));
    const root = await handBuilt(dir, ME, []);
    const target = await mkdtemp(path.join(os.tmpdir(), 'qconf-target-'));
    await writeFile(path.join(target, '.qreh'), `${ME} ${A}\n`);
    await writeFile(path.join(target, 'family.jpg'), 'x');
    await symlink(target, path.join(root, A));
    const { run, helpers } = fakeDocker();
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.match(r.errors.join(';'), new RegExp(`scratch ${A}: .*is a symlink or not a folder`));
    assert.deepEqual(helpers, []);
    assert.deepEqual((await readdir(target)).sort(), ['.qreh', 'family.jpg']);
    assert.equal(await readFile(path.join(target, 'family.jpg'), 'utf8'), 'x');
  });

  it('checkRehearsalDir refuses a file-system root and a dir that holds the stacks dir', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qconf-dir-'));
    await mkdir(path.join(root, 'stacks'));
    await mkdir(path.join(root, 'reh'));
    assert.match((await checkRehearsalDir(root, '', `50 29 9:0 / ${root} rw - ext4 /dev/md0 rw`)) ?? '', /is the root of a file system/);
    const bind = `30 1 0:30 / / rw - overlay overlay rw\n51 30 9:0 /lab ${root} rw - ext4 /dev/md0 rw`;
    assert.match((await checkRehearsalDir(root, path.join(root, 'stacks'), bind)) ?? '', /holds the stacks dir/);
    // A sibling of the stacks dir, on a bind mount, not a root: usable.
    assert.equal(await checkRehearsalDir(path.join(root, 'reh'), path.join(root, 'stacks'), bind), null);
  });

  it('checkRehearsalDir refuses a dir that exists only in the container (its own layer, a tmpfs, no mount): existsSync is not proof (review 3 P2)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'qconf-layer-'));
    const reh = path.join(root, 'reh');
    await mkdir(reh);
    const overlayOnly = '30 1 0:30 / / rw - overlay overlay rw,lowerdir=/x';
    assert.match((await checkRehearsalDir(reh, '', overlayOnly)) ?? '', /is not mounted into Quietus at the same path \(it is on the container's own overlay at \/\)/);
    const tmpfs = `${overlayOnly}\n52 30 0:40 / ${path.dirname(root)} rw - tmpfs tmpfs rw`;
    assert.match((await checkRehearsalDir(reh, '', tmpfs)) ?? '', /the container's own tmpfs/);
    assert.match((await checkRehearsalDir(reh, '', '')) ?? '', /it is on no mount/);
    // The deepest covering mount decides: a host bind under the tmpfs makes it usable.
    assert.equal(await checkRehearsalDir(reh, '', `${tmpfs}\n53 52 9:0 /lab/reh ${reh} rw - ext4 /dev/md0 rw`), null);
    // A bind of a parent folder covers it too.
    assert.equal(await checkRehearsalDir(reh, '', `${overlayOnly}\n54 30 9:0 /lab ${root} rw - ext4 /dev/md0 rw`), null);
    // A mount at a sibling path whose name only starts the same does not cover it.
    assert.match((await checkRehearsalDir(reh, '', `${overlayOnly}\n55 30 9:0 /lab ${root}-other rw - ext4 /dev/md0 rw`)) ?? '', /own overlay/);
  });
});
