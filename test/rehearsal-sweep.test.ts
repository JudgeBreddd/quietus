import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { isHiddenContainer } from '../src/server/docker.js';
import type { DockerRun } from '../src/server/rehearsal/helper.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { bootSweep, claimRoot, makeScratch, ownCompose, sweep } from '../src/server/rehearsal/sweep.js';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const A = 'abc123abc123';
const B = 'b2b2b2b2b2b2';
const ok = async (): Promise<string | null> => null;

/** A docker CLI that answers list calls from a fixed world of [name, rehearsal label, owner label] and records every other call. */
function fakeDocker(world: Record<'ps' | 'volume' | 'network', [string, string, string][]>): { run: DockerRun; calls: string[]; helpers: string[][] } {
  const calls: string[] = [];
  const helpers: string[][] = [];
  const run: DockerRun = async (args) => {
    if (args[0] === 'ps' || args[1] === 'ls') {
      const kind = args[0] === 'ps' ? 'ps' : (args[0] as 'volume' | 'network');
      const filter = args[args.indexOf('--filter') + 1] ?? '';
      assert.match(filter, /^label=quietus\.rehearsal\.owner=/);
      // A real daemon applies the filter; this fake does not, so the sweep's own checks are what is tested.
      return world[kind].map((r) => r.join('\t')).join('\n');
    }
    if (args[0] === 'run') {
      helpers.push([...args]);
      // The helper empties the folder as root; here node does it.
      // Old helpers bound the scratch dir at /s; the helper binds the qreh root at /r and names /r/<id>.
      const [, src = '', target = ''] = /^type=bind,source=(.*),target=(\/[rs])$/.exec(args.find((a) => a.startsWith('type=bind')) ?? '') ?? [];
      const where = target === '/r' ? path.join(src, path.basename(args.find((a) => a.startsWith('/r/')) ?? '')) : src;
      for (const e of await readdir(where)) await rm(path.join(where, e), { recursive: true });
      calls.push(`helper ${path.basename(where)}`);
      return '';
    }
    calls.push(`${args.slice(0, 2).join(' ')} ${args[args.length - 1]}`);
    return '';
  };
  return { run, calls, helpers };
}

describe('rehearsal sweep (spec § a11)', () => {
  it('removes only this instance\'s labelled objects: containers, volumes, scratch, then networks', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-sweep-'));
    const scratch = await makeScratch(dir, ME, A);
    await mkdir(path.join(scratch, 'dumps', 'db'), { recursive: true });
    const { run, calls, helpers } = fakeDocker({
      ps: [[`qreh-${A}-app`, A, ME], ['qreh-foo', '', ME], [`qreh-${B}-app`, B, OTHER], ['immich_server', A, ME]],
      volume: [[`qreh-${A}-app-ovl0`, A, ME], ['qreh-live', '', ME]],
      network: [[`qreh-${A}-net`, A, ME], [`qreh-${B}-net`, B, OTHER]],
    });
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(calls, [`rm -f qreh-${A}-app`, `volume rm qreh-${A}-app-ovl0`, `helper ${A}`, `network rm qreh-${A}-net`]);
    assert.equal(existsSync(scratch), false);
    // -xdev: a mount inside a scratch dir is never followed onto another disk.
    assert.deepEqual(helpers[0]?.slice(-11), ['--entrypoint', 'find', 'img', `/r/${A}`, '-xdev', '-mindepth', '1', '!', '-path', `/r/${A}/.qreh`, '-delete']);
    // The qreh root is bound, not the scratch dir: a swapped-in symlink at qreh/<id> is never a bind source.
    assert.ok(helpers[0]?.includes(`type=bind,source=${path.join(dir, 'qreh')},target=/r`));
    assert.ok(helpers[0]?.includes(`quietus.rehearsal.owner=${ME}`));
  });

  it('a clean-up cut off halfway keeps the marker, so the next sweep finishes it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-sweep-'));
    const scratch = await makeScratch(dir, ME, A);
    await mkdir(path.join(scratch, 'sub'));
    await writeFile(path.join(scratch, 'sub', '.qreh'), 'the app\'s own file');
    const { run } = fakeDocker({ ps: [], volume: [], network: [] });
    // The helper's real find, on the real folder; then Quietus is gone.
    const cut: typeof run = async (args) => {
      const i = args.indexOf('find');
      if (i < 0) return run(args);
      const root = path.dirname(scratch);
      execFileSync('find', args.slice(i + 2).map((x) => x.replace(/^\/r(?=\/)/, root)));
      throw new Error('killed');
    };
    await sweep({ run: cut, image: 'img', owner: ME, rehearsalDir: dir });
    assert.deepEqual(await readdir(scratch), ['.qreh']);
    assert.deepEqual((await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir })).scratch, [A]);
    assert.equal(existsSync(scratch), false);
  });

  it('refuses a qreh/ that holds files without a marker, is not mode 0700, or is a symlink', async () => {
    const { run, calls } = fakeDocker({ ps: [], volume: [], network: [] });
    const bare = await mkdtemp(path.join(os.tmpdir(), 'qreh-bare-'));
    await mkdir(path.join(bare, 'qreh'), { mode: 0o700 });
    await mkdir(path.join(bare, 'qreh', 'stuff'));
    await assert.rejects(claimRoot(bare, ME), /holds files but no Quietus marker/);
    assert.match((await sweep({ run, image: 'img', owner: ME, rehearsalDir: bare })).errors.join(';'), /no Quietus marker/);

    const open = await mkdtemp(path.join(os.tmpdir(), 'qreh-open-'));
    await mkdir(path.join(open, 'qreh'));
    await chmod(path.join(open, 'qreh'), 0o755);
    await writeFile(path.join(open, 'qreh', '.quietus-owner'), `${ME}\n`);
    await assert.rejects(claimRoot(open, ME), /not owned by Quietus with mode 0700/);

    const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'qreh-elsewhere-'));
    await chmod(elsewhere, 0o700);
    await writeFile(path.join(elsewhere, '.quietus-owner'), `${ME}\n`);
    const linked = await mkdtemp(path.join(os.tmpdir(), 'qreh-linked-'));
    await symlink(elsewhere, path.join(linked, 'qreh'));
    await assert.rejects(claimRoot(linked, ME), /is a symlink or not a folder/);
    await assert.rejects(makeScratch(linked, ME, A), /is a symlink or not a folder/);
    assert.deepEqual(await readdir(elsewhere), ['.quietus-owner']);
    assert.deepEqual(calls, []);
  });

  it('boot sweeps the dirs used before a rehearsalDir change by the same marker rule, and keeps the ones it could not finish', async () => {
    const cur = await mkdtemp(path.join(os.tmpdir(), 'qreh-cur-'));
    const done = await mkdtemp(path.join(os.tmpdir(), 'qreh-prev-'));
    const left = await makeScratch(done, ME, A);
    await writeFile(path.join(done, 'photo.jpg'), 'x');
    const foreign = await mkdtemp(path.join(os.tmpdir(), 'qreh-prev-foreign-'));
    await makeScratch(foreign, OTHER, B);
    const { run, calls } = fakeDocker({ ps: [], volume: [], network: [] });
    const warned: string[] = [];
    const keep = await bootSweep({ run, image: 'img', owner: ME, checkDir: ok }, cur, [done, foreign, cur], (m) => warned.push(m));
    assert.deepEqual(keep, [foreign]);
    assert.equal(existsSync(left), false);
    assert.ok(existsSync(path.join(done, 'photo.jpg')));
    assert.ok(existsSync(path.join(foreign, 'qreh', B)));
    assert.deepEqual(calls, [`helper ${A}`]);
    assert.match(warned.join(';'), /earlier dir .*qreh-prev-foreign-.*belongs to another Quietus/);
    // No image to run the helper: nothing swept, every earlier dir kept.
    assert.deepEqual(await bootSweep({ run, image: '', owner: ME, checkDir: ok }, cur, [done], () => undefined), [done]);
  });

  it('a volume rm that fails keeps that rehearsal\'s scratch for the next sweep; other ids are still swept (review 3 P3)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-stuck-'));
    const a = await makeScratch(dir, ME, A);
    const b = await makeScratch(dir, ME, B);
    const world = { ps: [] as [string, string, string][], volume: [[`qreh-${A}-db-ovl0`, A, ME], [`qreh-${B}-db-ovl0`, B, ME]] as [string, string, string][], network: [] as [string, string, string][] };
    const base = fakeDocker(world);
    const run: DockerRun = async (args, t) => {
      if (args[0] === 'volume' && args[1] === 'rm' && args[2] === `qreh-${A}-db-ovl0`) throw new Error('volume is in use');
      return base.run(args, t);
    };
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.ok(existsSync(a), 'the overlay upper dir under a stuck volume is not deleted');
    assert.equal(existsSync(b), false);
    assert.deepEqual(r.scratch, [B]);
    assert.match(r.errors.join(';'), new RegExp(`scratch ${A}: kept, a volume of it could not be removed; the next sweep tries again`));
    // The next sweep, with the volume gone, removes it.
    world.volume = [];
    const again = await sweep({ run: base.run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.deepEqual(again.errors, []);
    assert.equal(existsSync(a), false);
  });

  it('boot does not sweep a dir that now fails checkRehearsalDir; it keeps it in the earlier-dir list (review 3 P3)', async () => {
    const cur = await mkdtemp(path.join(os.tmpdir(), 'qreh-cur2-'));
    const curScratch = await makeScratch(cur, ME, A);
    const prev = await mkdtemp(path.join(os.tmpdir(), 'qreh-prev2-'));
    const prevScratch = await makeScratch(prev, ME, B);
    const { run, calls } = fakeDocker({ ps: [], volume: [], network: [] });
    const warned: string[] = [];
    const check = async (d: string): Promise<string | null> => `rehearsal dir ${d} is not mounted into Quietus at the same path`;
    const keep = await bootSweep({ run, image: 'img', owner: ME, checkDir: check }, cur, [prev], (m) => warned.push(m));
    assert.deepEqual(keep, [prev]);
    assert.ok(existsSync(prevScratch));
    assert.ok(existsSync(curScratch));
    assert.deepEqual(calls, [], 'no helper ran');
    assert.match(warned.join(';'), /earlier dir .*qreh-prev2-.*not swept: rehearsal dir .* is not mounted/);
    assert.match(warned.join(';'), /scratch in .*qreh-cur2-.* not swept/);
  });

  it('two Quietus on one host never remove each other\'s rehearsals', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qreh-two-'));
    const world = {
      ps: [[`qreh-${A}-app`, A, ME], [`qreh-${B}-app`, B, OTHER]] as [string, string, string][],
      volume: [] as [string, string, string][],
      network: [[`qreh-${A}-net`, A, ME], [`qreh-${B}-net`, B, OTHER]] as [string, string, string][],
    };
    const mine = fakeDocker(world);
    await sweep({ run: mine.run, image: 'img', owner: ME, rehearsalDir: dir });
    assert.deepEqual(mine.calls, [`rm -f qreh-${A}-app`, `network rm qreh-${A}-net`]);
    const theirs = fakeDocker(world);
    await sweep({ run: theirs.run, image: 'img', owner: OTHER, rehearsalDir: dir });
    assert.deepEqual(theirs.calls, [`rm -f qreh-${B}-app`, `network rm qreh-${B}-net`]);
    // No owner: nothing at all.
    const none = fakeDocker(world);
    const r = await sweep({ run: none.run, image: 'img', owner: '', rehearsalDir: dir });
    assert.deepEqual(none.calls, []);
    assert.deepEqual(r.errors, ['no instance id: nothing swept']);
  });

  it('ownCompose leaves an external volume exactly as it is (Compose refuses external with labels)', () => {
    const ext = { name: `qreh-${A}-app-ovl0`, external: true };
    const c = ownCompose({ services: { app: { image: 'x' } }, volumes: { o: { ...ext } } as Record<string, unknown> }, ME);
    assert.deepEqual(c.volumes?.o, ext);
  });

  it('ownCompose labels every service, network and volume with the owner', () => {
    const c = ownCompose({ services: { app: { image: 'x', labels: { a: '1' } } }, networks: { n: {} } as Record<string, unknown>, volumes: { v: null } as Record<string, unknown> }, ME);
    assert.deepEqual(c.services.app?.labels, { a: '1', 'quietus.rehearsal.owner': ME });
    assert.deepEqual(c.networks?.n, { labels: { 'quietus.rehearsal.owner': ME } });
    assert.deepEqual(c.volumes?.v, { labels: { 'quietus.rehearsal.owner': ME } });
  });

  it('a per-run sweep touches only that rehearsal id', async () => {
    const { run, calls } = fakeDocker({ ps: [[`qreh-${A}-app`, A, ME], [`qreh-${B}-app`, B, ME]], volume: [], network: [] });
    await sweep({ run, image: 'img', owner: ME, rehearsalDir: '', id: A });
    assert.deepEqual(calls, [`rm -f qreh-${A}-app`]);
  });

  it('marks unfinished rows not rehearsed, with the restart reason', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec("CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)");
    const store = new RehearsalStore(db);
    store.start({ id: 'r1', stack: 's', service: 'app', oldDigest: null, newDigest: null, network: 'sealed' });
    store.start({ id: 'r2', stack: 's', service: 'app', oldDigest: null, newDigest: null, network: 'sealed' });
    store.finish('r2', 'passed', [], {});
    const { run } = fakeDocker({ ps: [], volume: [], network: [] });
    const r = await sweep({ run, image: 'img', owner: ME, rehearsalDir: '', markUnfinished: () => store.markUnfinished() });
    assert.equal(r.marked, 1);
    assert.deepEqual(store.get('s', 'r1')?.reasons, ['not rehearsed: Quietus restarted during the run']);
    assert.equal(store.get('s', 'r2')?.result, 'passed');
  });

  it('listContainers and the events stream hide rehearsal copies by name or label', () => {
    assert.equal(isHiddenContainer('qreh-a1-app', {}), true);
    assert.equal(isHiddenContainer('renamed', { 'quietus.rehearsal': 'a1' }), true);
    assert.equal(isHiddenContainer('immich_server', { 'com.docker.compose.project': 'immich' }), false);
  });
});
