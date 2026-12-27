import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { ComposeConfigResult } from '../src/server/docker.js';
import { protectedRig } from './helpers/protected-rig.js';

// R23: saving a stack file takes the stack's lock, and a save that fails validation leaves the folder as it was.

const ORIGINAL = 'services:\n  app:\n    image: busybox:1.36\n';
const EDIT = 'services:\n  app:\n    image: busybox:1.37\n';
const BAD: ComposeConfigResult = { ok: false, error: 'service "app" has neither an image nor a build context' };

/** The app over the plain stack, with `docker compose config` answering what the test sets (or waiting until let go). */
async function rig(t: TestContext) {
  let verdict: ComposeConfigResult = { ok: true };
  let gate: Promise<void> | null = null;
  let entered: () => void = () => undefined;
  const r = await protectedRig(t, {
    composeConfigValidate: async () => {
      entered();
      // Only the first check waits: a second writer that gets as far as the check must not hang the test.
      const wait = gate;
      gate = null;
      if (wait) await wait;
      return verdict;
    },
  });
  const dir = path.dirname(r.plainPath);
  const ui = (file: string, content: string, recreate = false) => r.ui('PUT', '/api/stacks/plain/file', { path: file, content, recreate });
  const operator = (file: string, content: string) => r.operator('PUT', '/api/v1/stacks/plain/file', { path: file, content });
  return {
    r,
    dir,
    ui,
    operator,
    setVerdict: (v: ComposeConfigResult) => {
      verdict = v;
    },
    /** Starts `save` and resolves once it waits inside the compose check; `letGo` lets it finish. */
    holdInCheck: async (save: () => Response | Promise<Response>) => {
      let letGo: () => void = () => undefined;
      gate = new Promise<void>((res) => (letGo = res));
      const waiting = new Promise<void>((res) => (entered = res));
      const first = Promise.resolve(save());
      await Promise.race([waiting, first.then(() => assert.fail('the save finished without running the compose check'))]);
      return { first, letGo };
    },
    names: () => fs.readdirSync(dir).sort(),
    read: (file: string) => fs.readFileSync(path.join(dir, file), 'utf8'),
  };
}

const SAVERS = ['ui', 'operator'] as const;

describe('R23: a stack file save takes the stack lock', () => {
  for (const second of SAVERS) {
    for (const first of SAVERS) {
      it(`${second} save while a ${first} save of the same stack is running: conflict, nothing written`, async (t) => {
        const s = await rig(t);
        const held = await s.holdInCheck(() => s[first]('docker-compose.yml', EDIT));
        const res = await s[second]('notes.txt', 'second writer\n');
        assert.equal(res.status, 409);
        assert.equal(fs.existsSync(path.join(s.dir, 'notes.txt')), false);
        held.letGo();
        assert.equal((await held.first).status, 200);
      });
    }

    it(`${second} conflict names the running save`, async (t) => {
      const s = await rig(t);
      const held = await s.holdInCheck(() => s.ui('docker-compose.yml', EDIT));
      const body = (await (await s[second]('notes.txt', 'x\n')).json()) as { error: string };
      assert.match(body.error, /file-save.*already in progress/);
      held.letGo();
      await held.first;
    });

    it(`${second} save works again once the running save is done`, async (t) => {
      const s = await rig(t);
      const held = await s.holdInCheck(() => s.ui('docker-compose.yml', EDIT));
      held.letGo();
      await held.first;
      assert.equal((await s[second]('notes.txt', 'after\n')).status, 200);
      assert.equal(s.read('notes.txt'), 'after\n');
    });
  }

  it('ui save with recreate does not conflict with its own lock', async (t) => {
    const s = await rig(t);
    const res = await s.ui('docker-compose.yml', EDIT, true);
    assert.equal(res.status, 200);
    assert.ok(s.r.docker.called().includes('composeUp'));
  });
});

describe('R23: the other routes that write a compose file follow the same rules', () => {
  const OLD = 'services:\n  app:\n    image: busybox:1.35\n';
  const restore = (s: Awaited<ReturnType<typeof rig>>) =>
    s.r.ui('POST', '/api/stacks/plain/file/restore', { path: 'docker-compose.yml', backupRelPath: 'docker-compose.yml.old.bak' });
  const labels = (s: Awaited<ReturnType<typeof rig>>) =>
    s.r.ui('POST', '/api/label-macros/run', { action: 'set', entries: ['quietus.note=x'], targets: [{ stackName: 'plain' }], dryRun: false, recreate: false });

  it('restore of a backup the compose check refuses: original bytes back, nothing new in the folder', async (t) => {
    const s = await rig(t);
    fs.writeFileSync(path.join(s.dir, 'docker-compose.yml.old.bak'), OLD);
    s.setVerdict(BAD);
    const before = s.names();
    const res = await restore(s);
    assert.equal(res.status, 400);
    assert.equal(s.read('docker-compose.yml'), ORIGINAL);
    assert.deepEqual(s.names(), before);
  });

  it('restore of a backup the check accepts still works', async (t) => {
    const s = await rig(t);
    fs.writeFileSync(path.join(s.dir, 'docker-compose.yml.old.bak'), OLD);
    assert.equal((await restore(s)).status, 200);
    assert.equal(s.read('docker-compose.yml'), OLD);
  });

  it('restore while a save of the same stack is running: conflict', async (t) => {
    const s = await rig(t);
    fs.writeFileSync(path.join(s.dir, 'docker-compose.yml.old.bak'), OLD);
    const held = await s.holdInCheck(() => s.ui('docker-compose.yml', EDIT));
    assert.equal((await restore(s)).status, 409);
    held.letGo();
    await held.first;
    assert.equal(s.read('docker-compose.yml'), EDIT);
  });

  it('a label run while a save of the same stack is running: that stack is reported busy and its file is not touched', async (t) => {
    const s = await rig(t);
    const held = await s.holdInCheck(() => s.ui('docker-compose.yml', EDIT));
    const res = await labels(s);
    const body = (await res.json()) as { results: Array<{ error?: string; changed: boolean }> };
    held.letGo();
    await held.first;
    assert.match(body.results[0]?.error ?? '', /file-save.*already in progress/);
    assert.equal(body.results[0]?.changed, false);
    assert.equal(s.read('docker-compose.yml'), EDIT);
  });

  it('a label run on a free stack still writes the label', async (t) => {
    const s = await rig(t);
    const res = await labels(s);
    assert.equal(res.status, 200);
    assert.match(s.read('docker-compose.yml'), /quietus\.note/);
  });
});

describe('R23: a save that fails validation leaves the folder as it was', () => {
  for (const who of SAVERS) {
    it(`${who}: a refused new compose file in new folders takes the folders it made with it`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      const res = await s[who]('extra/deep/compose.yaml', 'services:\n  app: {}\n');
      assert.equal(res.status, 400);
      assert.equal(fs.existsSync(path.join(s.dir, 'extra')), false);
    });

    it(`${who}: a refused new compose file in a folder that was there leaves that folder and what is in it`, async (t) => {
      const s = await rig(t);
      fs.mkdirSync(path.join(s.dir, 'conf'));
      fs.writeFileSync(path.join(s.dir, 'conf', 'keep.txt'), 'keep\n');
      s.setVerdict(BAD);
      await s[who]('conf/new/compose.yaml', 'services:\n  app: {}\n');
      assert.deepEqual(fs.readdirSync(path.join(s.dir, 'conf')), ['keep.txt']);
    });

    it(`${who}: a new compose file that fails validation is gone after`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      const before = s.names();
      const res = await s[who]('compose.yaml', 'services:\n  app: {}\n');
      assert.equal(res.status, 400);
      assert.deepEqual(s.names(), before);
    });

    it(`${who}: an existing compose file gets its original bytes back after an invalid edit`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      const res = await s[who]('docker-compose.yml', 'services:\n  app: {}\n');
      assert.equal(res.status, 400);
      assert.equal(s.read('docker-compose.yml'), ORIGINAL);
    });

    it(`${who}: a refused edit leaves no backup copy behind`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      const before = s.names();
      await s[who]('docker-compose.yml', 'services:\n  app: {}\n');
      assert.deepEqual(s.names(), before);
    });

    it(`${who}: the refusal says why`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      const body = (await (await s[who]('docker-compose.yml', 'services:\n  app: {}\n')).json()) as { error: string };
      assert.match(body.error, /neither an image nor a build context/);
    });

    it(`${who}: a valid edit is saved with a backup of the old file`, async (t) => {
      const s = await rig(t);
      const res = await s[who]('docker-compose.yml', EDIT);
      assert.equal(res.status, 200);
      assert.equal(s.read('docker-compose.yml'), EDIT);
      const bak = s.names().find((n) => /^docker-compose\.yml\..+\.bak$/.test(n));
      assert.ok(bak);
      assert.equal(s.read(bak), ORIGINAL);
    });

    it(`${who}: a file that is not a compose file is saved without the compose check`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      assert.equal((await s[who]('notes.txt', 'hello\n')).status, 200);
      assert.equal(s.read('notes.txt'), 'hello\n');
    });

    it(`${who}: the lock is free again after a refused save`, async (t) => {
      const s = await rig(t);
      s.setVerdict(BAD);
      await s[who]('docker-compose.yml', 'services:\n  app: {}\n');
      s.setVerdict({ ok: true });
      assert.equal((await s[who]('docker-compose.yml', EDIT)).status, 200);
    });
  }
});

// Review round: the same way back when the write itself fails, for a link, and for a refused label run.

describe('R23 review: a save that cannot finish leaves the folder as it was', () => {
  /** Runs `save` with the last step of the write (the rename into place) failing, as on a full or read-only disk. */
  const withFailingWrite = async (t: TestContext, save: () => Response | Promise<Response>) => {
    const rename = t.mock.method(fs, 'renameSync', () => {
      throw new Error('ENOSPC: no space left on device');
    });
    try {
      return await save();
    } finally {
      rename.mock.restore();
    }
  };

  for (const who of SAVERS) {
    it(`${who}: a write that fails after making folders takes the folders with it`, async (t) => {
      const s = await rig(t);
      const before = s.names();
      const res = await withFailingWrite(t, () => s[who]('extra/deep/notes.txt', 'x\n'));
      assert.notEqual(res.status, 200);
      assert.deepEqual(s.names(), before);
    });

    it(`${who}: a write over the compose file that fails leaves the bytes and no backup or half-written copy`, async (t) => {
      const s = await rig(t);
      const before = s.names();
      const res = await withFailingWrite(t, () => s[who]('docker-compose.yml', EDIT));
      assert.notEqual(res.status, 200);
      assert.equal(s.read('docker-compose.yml'), ORIGINAL);
      assert.deepEqual(s.names(), before);
    });

    it(`${who}: a refused save of a compose file that was a link puts the same link back`, async (t) => {
      const s = await rig(t);
      fs.writeFileSync(path.join(s.dir, 'real.txt'), ORIGINAL);
      fs.symlinkSync('real.txt', path.join(s.dir, 'compose.yaml'));
      const before = s.names();
      s.setVerdict(BAD);
      const res = await s[who]('compose.yaml', EDIT);
      assert.equal(res.status, 400);
      assert.equal(fs.lstatSync(path.join(s.dir, 'compose.yaml')).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(path.join(s.dir, 'compose.yaml')), 'real.txt');
      assert.equal(s.read('real.txt'), ORIGINAL);
      assert.deepEqual(s.names(), before);
    });
  }

  it('a label run the compose check refuses leaves the bytes and no backup copy', async (t) => {
    const s = await rig(t);
    const before = s.names();
    s.setVerdict(BAD);
    const res = await s.r.ui('POST', '/api/label-macros/run', { action: 'set', entries: ['quietus.note=x'], targets: [{ stackName: 'plain' }], dryRun: false, recreate: false });
    const body = (await res.json()) as { results: Array<{ error?: string; changed: boolean; backupPath?: string }> };
    assert.match(body.results[0]?.error ?? '', /reverted/);
    assert.equal(body.results[0]?.backupPath, undefined);
    assert.equal(s.read('docker-compose.yml'), ORIGINAL);
    assert.deepEqual(s.names(), before);
  });
});
