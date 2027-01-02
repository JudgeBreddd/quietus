import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { swap } from '../src/server/link/swap.js';
import { SwapFiles, type SwapState } from '../src/server/link/swap-state.js';
import { tmpDir } from './helpers/tmp.js';

const OLD = 'ab12'.repeat(16);
const NEW = 'cd34'.repeat(16);
const ENV = ['QUIETUS_JOIN=made-up-key'];
/** The power goes: everything stops right there. */
class Cut extends Error {}
const refuse = (why: string): never => {
  throw Object.assign(new Error('Command failed: docker'), { stderr: `Error response from daemon: ${why}\n` });
};

interface Box {
  Id: string;
  Name: string;
  RestartCount: number;
  State: { Status: string; Running: boolean; StartedAt: string; ExitCode: number; Error: string };
  Config: { Env: string[] };
  policy: string;
}
/** What the new version does once it runs. */
type Way = 'good' | 'no start' | 'stops' | 'never joins' | 'joins and goes';

class Machine {
  readonly boxes = new Map<string, Box>();
  readonly calls: string[][] = [];
  readonly files: SwapFiles;
  readonly log: string[] = [];
  clock = 0;
  private starts = 0;
  /** So often the new version still stops, with code 3; Docker starts it again each time and then says code 0. */
  private fall = 0;
  private dead = false;
  /** A stop that had to be forced: code 137, and "on-failure" looks at that after a reboot. */
  forced = false;
  /** Cut before (or after) this many steps, counting calls that change something and every note on disk. */
  cutAt = Infinity;
  after = false;
  steps = 0;
  stopFails = false;

  constructor(t: TestContext, readonly way: Way, readonly policy = 'unless-stopped') {
    const dir = tmpDir(t, 'q-swap-');
    fs.mkdirSync(path.join(dir, 'link'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'link', 'helper.json'), '"old"');
    const db = new DatabaseSync(path.join(dir, 'quietus.db'));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE settings (key TEXT, value TEXT); INSERT INTO settings VALUES ('made by', 'old')");
    db.close();
    const step = (f: () => void) => this.step(f);
    this.files = new (class extends SwapFiles {
      override save(s: SwapState): void {
        step(() => super.save(s));
      }
      override take(by: 'swap' | 'helper'): boolean {
        let mine = false;
        step(() => void (mine = super.take(by)));
        return mine;
      }
      override over(): void {
        step(() => super.over());
      }
      override saveResult(r: Parameters<SwapFiles['saveResult']>[0]): void {
        step(() => super.saveResult(r));
      }
    })(dir);
    this.box(OLD, '/quietus', policy);
    this.box(NEW, '/quietus-next-1', policy);
    this.start(this.boxes.get(OLD)!);
    this.files.save({
      v: 1, step: 'go', oldId: OLD, oldStarted: this.boxes.get(OLD)!.State.StartedAt, newId: NEW, name: 'quietus', newName: 'quietus-next-1', aside: 'quietus-before-1', policy: policy.split(':')[0]!, retries: Number(policy.split(':')[1] ?? 0),
      from: '0.4.0', version: '0.4.1', digest: `sha256:${'0'.repeat(64)}`, goUntil: Date.now() + 60_000, ran: false, fault: false, why: '', resumed: 0, backs: 0, maybe: false, ends: 0, kept: false, last: '',
    });
    this.files.give();
    this.steps = 0;
  }

  private box(Id: string, Name: string, policy: string): void {
    this.boxes.set(Id, { Id, Name, policy, RestartCount: 0, State: { Status: 'created', Running: false, StartedAt: '', ExitCode: 0, Error: '' }, Config: { Env: ENV } });
  }
  step(f: () => void): void {
    if (this.dead) throw new Cut();
    const cut = ++this.steps === this.cutAt;
    if (cut) this.dead = true;
    if (cut && !this.after) throw new Cut();
    f();
    if (cut) throw new Cut();
  }
  madeBy(): string {
    const db = new DatabaseSync(path.join(this.files.dataDir, 'quietus.db'));
    try {
      return String(db.prepare("SELECT value FROM settings WHERE key = 'made by'").get()!.value);
    } finally {
      db.close();
    }
  }
  private start(b: Box): void {
    assert.ok(![...this.boxes.values()].some((x) => x !== b && x.State.Running), 'two versions over one database');
    Object.assign(b.State, { Status: 'running', Running: true, StartedAt: `start ${++this.starts}` });
    if (b.Id !== NEW) return;
    if (this.way === 'stops') this.fall = 3;
    // A new version changes the database as soon as it starts, and leaves its log behind.
    const db = new DatabaseSync(path.join(this.files.dataDir, 'quietus.db'));
    db.exec("PRAGMA journal_mode = WAL; UPDATE settings SET value = 'new'");
    const log = path.join(this.files.dataDir, 'quietus.db-wal');
    const kept = fs.readFileSync(log);
    db.close();
    fs.writeFileSync(log, kept);
    fs.writeFileSync(path.join(this.files.dataDir, 'link', 'helper.json'), '"new"');
    this.files.setJoined(this.way === 'good' || this.way === 'joins and goes' ? NEW : null);
  }
  run = async (args: string[]): Promise<string> => {
    const [verb, ...rest] = args;
    const id = rest.find((a) => a === OLD || a === NEW) ?? '';
    const b = this.boxes.get(id);
    if (verb === 'version') return '';
    this.calls.push(args);
    if (!b) return refuse(`No such container: ${id}`);
    if (verb === 'container') return JSON.stringify([b]);
    this.step(() => {
      if (verb === 'update') b.policy = rest[1]!;
      else if (verb === 'rename') {
        if ([...this.boxes.values()].some((x) => x.Name === `/${rest[1]}`)) refuse('Conflict');
        b.Name = `/${rest[1]}`;
      } else if (verb === 'stop') {
        if (!this.stopFails) Object.assign(b.State, { Status: 'exited', Running: false, ExitCode: this.forced ? 137 : 0 });
      } else if (verb === 'start') {
        if (id === NEW && this.way === 'no start') refuse('exec: "/no/such": no such file');
        this.start(b);
      } else if (verb === 'rm') {
        if (b.State.Running && !rest.includes('-f')) refuse('container is running');
        this.boxes.delete(id);
      } else assert.fail(`unexpected: docker ${args.join(' ')}`);
    });
    return '';
  };
  wait = async (ms: number): Promise<void> => {
    this.clock += ms;
    const b = this.boxes.get(NEW);
    if (b && this.fall > 0 && b.State.Status === 'running') {
      this.fall--;
      Object.assign(b.State, { Status: 'restarting', ExitCode: 3 });
    } else if (b?.State.Status === 'restarting') {
      b.RestartCount++;
      Object.assign(b.State, { Status: 'running', ExitCode: 0 });
    }
    if (this.way === 'joins and goes' && this.clock % 7_000 < 1_000) this.files.setJoined(null);
  };
  go = () => swap({ run: this.run, files: this.files, log: (l) => this.log.push(l), wait: this.wait, now: () => this.clock });

  /** Docker comes up again and starts what was running, and with "always" also what was stopped. */
  reboot(): void {
    this.cutAt = Infinity;
    this.dead = false;
    const was = [...this.boxes.values()].filter((b) => b.State.Status !== 'created' && (b.policy === 'always' || (b.policy === 'unless-stopped' && b.State.Running) || (b.policy.startsWith('on-failure') && (b.State.Running || b.State.ExitCode !== 0))));
    for (const b of this.boxes.values()) if (b.State.Running) Object.assign(b.State, { Status: 'exited', Running: false, ExitCode: 255 });
    for (const b of was) this.start(b);
  }
}

/** One version, whole: its container under the helper's name, its database, and nothing left over. */
function whole(m: Machine, id: string): void {
  assert.deepEqual([...m.boxes.values()].map((b) => [b.Id, b.Name, b.State.Running, b.policy]), [[id, '/quietus', true, m.policy]], m.log.join('\n'));
  assert.equal(m.madeBy(), id === OLD ? 'old' : 'new');
  assert.equal(fs.readFileSync(path.join(m.files.dataDir, 'link', 'helper.json'), 'utf8'), id === OLD ? '"old"' : '"new"');
  assert.equal(m.files.state(), null);
  assert.equal(m.files.result()?.ok, id === NEW);
}

describe('a helper is replaced by a newer version', () => {
  it('a version that connects stays: the old container goes without force and without its volumes, and the copy is kept', async (t) => {
    const m = new Machine(t, 'good');
    await m.go();
    whole(m, NEW);
    assert.deepEqual(m.calls.filter(([v]) => v === 'rm'), [['rm', OLD]]);
    assert.ok(m.clock >= 10_000, 'its link has to hold for a while');
    const copy = new DatabaseSync(m.files.file('before.db'), { readOnly: true });
    assert.equal(copy.prepare('SELECT value FROM settings').get()!.value, 'old');
    copy.close();
    assert.deepEqual(m.files.failed(), []);
  });
  it('the copy is made only after the old one has stopped, and the new one starts only after that', async (t) => {
    const m = new Machine(t, 'good');
    let copied = -1;
    const run = m.run;
    m.run = async (a) => {
      if (fs.existsSync(m.files.file('copy.db'))) copied = copied < 0 ? m.calls.length : copied;
      return run(a);
    };
    await m.go();
    const order = m.calls.map((c) => c.join(' '));
    const stopped = order.indexOf(`stop -t 30 ${OLD}`);
    assert.ok(stopped >= 0 && stopped < copied - 1 && order[copied - 1] === `container inspect ${OLD}`, 'Docker said that it stopped');
    assert.ok(copied < order.indexOf(`start ${NEW}`));
  });

  for (const [way, why] of [['no start', /did not start: exec: "\/no\/such"/], ['stops', /stopped by itself \(exit code 3\)/], ['never joins', /did not connect within 2 minutes/], ['joins and goes', /did not connect within 2 minutes/]] as const)
    it(`a version that ${way}: the old one is back with its database, and that image is remembered`, async (t) => {
      const m = new Machine(t, way);
      await m.go();
      whole(m, OLD);
      assert.match(m.files.result()!.why, why);
      assert.deepEqual(m.files.failed().map((f) => [f.version, f.digest, f.sure]), [['0.4.1', `sha256:${'0'.repeat(64)}`, !/connect/.test(why.source)]]);
    });

  for (const way of ['good', 'stops', 'never joins'] as const)
    for (const policy of ['unless-stopped', 'always', 'on-failure:5', 'no'])
      it(`cut off anywhere (${way}, restart rule ${policy}): one version runs in the end, with its own database`, async (t) => {
        let cuts = 0;
        for (const after of [false, true])
          for (let at = 1; ; at++) {
            const m = new Machine(t, way, policy);
            Object.assign(m, { cutAt: at, after, forced: true });
            const done = await m.go().then(() => true, (e: unknown) => {
              if (!(e instanceof Cut)) throw e;
              return false;
            });
            if (done && m.steps < at) break;
            cuts++;
            if (!done) {
              m.reboot();
              await m.go();
            }
            if (m.files.state()?.step === 'go') {
              // Before the first step: the helper that came up again takes it back itself (link/update.ts).
              assert.ok((policy === 'no' || m.boxes.get(OLD)!.State.Running) && m.boxes.get(NEW)!.State.Status === 'created');
              continue;
            }
            const stays = m.files.result()!.ok ? NEW : OLD;
            // Cut off after the swap was over: with "no" its owner starts it after a power cut, as before.
            if (policy === 'no' && m.log.at(-1) === 'nothing to do' && !m.boxes.get(stays)!.State.Running) await m.run(['start', stays]);
            whole(m, stays);
            if (way !== 'good') assert.equal(m.files.result()!.ok, false);
            else assert.deepEqual(m.files.failed(), [], 'a power cut is not its fault');
          }
        assert.ok(cuts > 20, `only ${cuts} places`);
      });

  it('a copy that is not whole stops it before the new one ever starts, and that is not the new version\'s fault', async (t) => {
    const m = new Machine(t, 'good');
    const db = path.join(m.files.dataDir, 'quietus.db');
    fs.writeFileSync(db, 'no database');
    await m.go();
    assert.ok(!m.calls.some((c) => c[0] === 'start' && c[1] === NEW));
    assert.equal(m.boxes.get(OLD)?.State.Running, true);
    assert.equal(fs.readFileSync(db, 'utf8'), 'no database', 'what was there is not touched');
    assert.deepEqual([m.files.result()?.ok, m.files.failed()], [false, []]);
  });
  it('the disk is full once the old one has stopped: it is started again at once, and the swap ends when there is room', async (t) => {
    const m = new Machine(t, 'good');
    const save = m.files.save.bind(m.files);
    const full = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    m.files.save = (s) => (m.boxes.get(OLD)!.State.Running && s.step === 'stopping' ? save(s) : full());
    const end = m.files.saveResult.bind(m.files);
    m.files.saveResult = full;
    await assert.rejects(m.go(), /ENOSPC/);
    assert.equal(m.boxes.get(OLD)?.State.Running, true);
    assert.ok(!m.boxes.has(NEW) && !fs.existsSync(m.files.file('copy.db')));
    Object.assign(m.files, { save, saveResult: end });
    await m.go();
    whole(m, OLD);
    assert.match(m.files.result()!.why, /cut off halfway/);
  });
  for (const [what, harm] of [
    ['has a damaged page', (file: string) => {
      const fd = fs.openSync(file, 'r+');
      fs.writeSync(fd, Buffer.alloc(3_000, 7), 0, 3_000, fs.statSync(file).size - 3_500);
      fs.closeSync(fd);
    }],
    ['is empty of settings', (file: string) => {
      const db = new DatabaseSync(file);
      db.exec('DELETE FROM settings');
      db.close();
    }],
  ] as const)
    it(`a database that ${what}: the new version never starts`, async (t) => {
      const m = new Machine(t, 'good');
      const file = path.join(m.files.dataDir, 'quietus.db');
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE apps (name TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO apps SELECT 'app number ' || i FROM n");
      db.close();
      harm(file);
      await m.go();
      assert.match(m.files.result()!.why, /the copy of its database is not whole/);
      assert.ok(m.boxes.get(OLD)?.State.Running && !m.calls.some((c) => c[0] === 'start' && c[1] === NEW));
    });
  it('an old version that does not stop is left as it is', async (t) => {
    const m = new Machine(t, 'good');
    m.stopFails = true;
    await m.go();
    whole(m, OLD);
    assert.match(m.files.result()!.why, /did not stop/);
    assert.ok(!m.calls.some((c) => c[0] === 'start'));
  });
  it('a go that is late, for a helper that started again, or for a container with another key, does nothing', async (t) => {
    for (const change of [
      (m: Machine) => m.files.save({ ...m.files.state()!, goUntil: Date.now() - 1 }),
      (m: Machine) => m.files.save({ ...m.files.state()!, oldStarted: 'before' }),
      (m: Machine) => void (m.boxes.get(NEW)!.Config.Env = ['QUIETUS_JOIN=another']),
      (m: Machine) => void (m.boxes.get(NEW)!.State.Status = 'exited'),
      (m: Machine) => m.files.over(),
    ]) {
      const m = new Machine(t, 'good');
      change(m);
      await m.go();
      assert.deepEqual(m.calls.filter((c) => c[0] !== 'container'), []);
      assert.equal(m.boxes.size, 2);
    }
  });
  it('when Docker does not answer, nothing is taken for gone', async (t) => {
    const m = new Machine(t, 'good');
    const run = m.run;
    m.run = async (a) => {
      if (a[0] === 'container' && m.files.state()?.step === 'started') throw Object.assign(new Error('x'), { killed: true, stderr: '' });
      return run(a);
    };
    await assert.rejects(m.go());
    assert.equal(m.boxes.size, 2);
    assert.equal(m.files.state()?.step, 'started', 'the next start of its container goes on here');
    m.run = run;
    await m.go();
    whole(m, NEW);
  });
  it('gives up after ten tries to go back, and says so', async (t) => {
    const m = new Machine(t, 'never joins');
    const run = m.run;
    m.run = async (a) => (a[0] === 'start' && a[1] === OLD ? refuse('port is already allocated') : run(a));
    for (let i = 0; i < 10; i++) await assert.rejects(m.go());
    await m.go();
    assert.match(m.files.result()!.why, /port is already allocated.*Start the old one with: docker start quietus$/);
    assert.deepEqual([m.files.state()?.step, m.files.result()?.stuck], ['stuck', true]);
    assert.equal(m.madeBy(), 'old');
    assert.ok(m.boxes.has(OLD));
  });
  it('a state that cannot be read: it touches nothing, and ends after a few tries', async (t) => {
    const m = new Machine(t, 'good');
    fs.writeFileSync(m.files.file('state.json'), '{');
    await m.go();
    assert.deepEqual(m.calls, []);
    assert.match(m.log.join(), /state\.json in the data folder cannot be read/);
    assert.equal(fs.readFileSync(m.files.file('state.json'), 'utf8'), '{');
  });

  /** Runs until its link is waited for, and is cut off there; the new version runs on. */
  async function inTheWatch(t: TestContext, way: Way, policy?: string): Promise<Machine> {
    const m = new Machine(t, way, policy);
    const wait = m.wait;
    m.wait = async () => {
      throw new Cut();
    };
    await assert.rejects(m.go(), Cut);
    m.wait = wait;
    assert.equal(m.files.state()?.step, 'started');
    return m;
  }

  it('the helper took its go back first: nothing is stopped', async (t) => {
    const m = new Machine(t, 'good');
    assert.equal(m.files.take('helper'), true);
    await m.go();
    assert.deepEqual(m.calls.filter((c) => c[0] !== 'container'), []);
    assert.equal(m.files.begun(), false);
  });
  it('cut off between taking the go and the first step: it is its own to end, and the old version stays', async (t) => {
    const m = new Machine(t, 'good');
    assert.equal(m.files.take('swap'), true);
    assert.equal(m.files.take('helper'), false, 'the helper cannot have it any more');
    m.reboot();
    await m.go();
    whole(m, OLD);
  });
  it('a copy of helper.json that is empty never replaces the present one', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    fs.writeFileSync(m.files.file('helper.json'), '');
    await m.go();
    assert.equal(fs.readFileSync(path.join(m.files.dataDir, 'link', 'helper.json'), 'utf8'), '"new"');
    assert.deepEqual([m.madeBy(), m.boxes.get(OLD)?.State.Running, m.files.state()], ['old', true, null]);
  });
  it('a helper.json that cannot be read stops it before the new version starts', async (t) => {
    const m = new Machine(t, 'good');
    fs.writeFileSync(path.join(m.files.dataDir, 'link', 'helper.json'), '');
    await m.go();
    assert.ok(m.boxes.get(OLD)?.State.Running && !m.calls.some((c) => c[0] === 'start' && c[1] === NEW));
  });
  it('a copy of the database that is damaged never replaces the present one', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    fs.writeFileSync(m.files.file('copy.db'), 'no database');
    await assert.rejects(m.go());
    assert.equal(m.madeBy(), 'new');
  });
  it('what is written is on the disk before the next step is noted', async (t) => {
    const m = new Machine(t, 'never joins');
    const did: string[] = [];
    const open = new Map<number, string>();
    const [openSync, fsyncSync] = [fs.openSync, fs.fsyncSync];
    t.mock.method(fs, 'openSync', (...a: Parameters<typeof fs.openSync>) => {
      const fd = openSync(...a);
      open.set(fd, path.relative(m.files.dataDir, String(a[0])) || '.');
      return fd;
    });
    t.mock.method(fs, 'fsyncSync', (fd: number) => (did.push(open.get(fd) ?? '?'), fsyncSync(fd)));
    const save = m.files.save.bind(m.files);
    m.files.save = (s) => (did.push(`${s.step} ${s.ran}`), save(s));
    await m.go();
    const between = (a: string, b: string) => {
      const [from, to] = [did.indexOf(a), did.indexOf(b)];
      assert.ok(from >= 0 && to > from, `${a}, ${b}: ${did.join()}`);
      return did.slice(from, to);
    };
    const copied = between('stopping false', 'copied true');
    assert.ok(copied.includes('link/swap/copy.db') && copied.filter((x) => x === 'link/swap').length >= 2, copied.join());
    const back = between('back true', 'back false');
    for (const x of ['quietus.db.back', '.', 'link/helper.json.back', 'link']) assert.ok(back.includes(x), `${x}: ${back.join()}`);
  });
  it('the old version was started by hand over the new one\'s database: it is stopped first, then its own database comes back', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    const [old, next] = [m.boxes.get(OLD)!, m.boxes.get(NEW)!];
    Object.assign(next.State, { Status: 'exited', Running: false });
    Object.assign(old.State, { Status: 'running', Running: true });
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (a: string, b: string) => {
      if (b === path.join(m.files.dataDir, 'quietus.db')) assert.equal(old.State.Running, false, 'replaced while it is open');
      rename(a, b);
    });
    m.calls.length = 0;
    await m.go();
    whole(m, OLD);
    assert.ok(!m.calls.some((c) => c[0] === 'start' && c[1] === NEW));
    assert.match(m.files.result()!.why, /old version was started again/);
  });
  it('rule "no" and a power cut: the new version is started once more and stays', async (t) => {
    const m = await inTheWatch(t, 'good', 'no');
    m.reboot();
    assert.equal(m.boxes.get(NEW)?.State.Running, false);
    await m.go();
    whole(m, NEW);
  });
  it('cut off again and again: the fourth time it goes back, and that is not the new version\'s fault', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    const wait = m.wait;
    for (let i = 0; i < 3; i++) {
      m.wait = async () => {
        throw new Cut();
      };
      await assert.rejects(m.go(), Cut);
      assert.equal(m.files.state()?.step, 'started');
    }
    m.wait = wait;
    const before = m.clock;
    await m.go();
    whole(m, OLD);
    assert.ok(m.clock - before < 10_000, 'it does not wait for the link once more');
    assert.match(m.files.result()!.why, /cut off halfway/);
    assert.deepEqual(m.files.failed(), []);
  });
  it('a version that does not connect is remembered for good only the second time', async (t) => {
    const m = new Machine(t, 'never joins');
    m.files.addFailed({ version: '0.4.1', digest: `sha256:${'0'.repeat(64)}`, why: 'did not connect', at: '', sure: false });
    await m.go();
    assert.deepEqual(m.files.failed().map((f) => f.sure), [true]);
  });
  it('the old container is gone: the new version stays, whatever was wrong with it', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    m.boxes.delete(OLD);
    await m.go();
    assert.deepEqual([...m.boxes.values()].map((b) => [b.Id, b.Name, b.State.Running]), [[NEW, '/quietus', true]]);
    assert.equal(m.files.state(), null);
    assert.match(m.files.result()!.why, /did not connect.*the old container is gone, so the new version stays/);
  });
  it('the old container cannot be removed: after ten tries it ends well, and names it', async (t) => {
    const m = new Machine(t, 'good');
    const run = m.run;
    m.run = async (a) => (a[0] === 'rm' ? refuse('device or resource busy') : run(a));
    for (let i = 0; i < 10; i++) await assert.rejects(m.go());
    await m.go();
    assert.equal(m.files.state(), null);
    assert.equal(m.files.result()?.ok, true);
    assert.match(m.files.result()!.why, /resource busy.*docker rm quietus-before-1$/);
    assert.ok(m.boxes.get(NEW)?.State.Running && !m.boxes.get(OLD)?.State.Running);
  });
  it('the new container vanished after it was found good: the old version comes back with its database', async (t) => {
    const m = new Machine(t, 'good');
    const run = m.run;
    m.run = async (a) => (a[0] === 'rm' ? refuse('busy') : run(a));
    await assert.rejects(m.go());
    m.run = run;
    m.boxes.delete(NEW);
    await m.go();
    whole(m, OLD);
  });
  it('the new one cannot be removed, or the old one not renamed: the result says what runs and what Docker said, and a later try puts all back', async (t) => {
    for (const [verb, says] of [['rm', /is in use.*The new version still runs$/], ['rename', /is in use.*docker start quietus-before-1$/]] as const) {
      const m = await inTheWatch(t, 'never joins', 'always');
      const run = m.run;
      m.run = async (a) => (a[0] === verb ? refuse('it is in use') : run(a));
      for (let i = 0; i < 10; i++) await assert.rejects(m.go());
      await m.go();
      assert.equal(m.files.state()?.step, 'stuck');
      assert.match(m.files.result()!.why, says);
      m.run = run;
      m.files.save({ ...m.files.state()!, step: 'back', backs: 0 });
      await m.go();
      whole(m, OLD);
    }
  });

  it('a damaged or missing copy, and the old version started by hand: it is never stopped again, and the swap ends', async (t) => {
    for (const harm of [(f: string) => fs.writeFileSync(f, 'no database'), (f: string) => fs.rmSync(f)]) {
      const m = await inTheWatch(t, 'never joins');
      harm(m.files.file('copy.db'));
      for (let i = 0; i < 10; i++) await assert.rejects(m.go());
      await m.go();
      assert.match(m.files.result()!.why, /docker start quietus-before-1$/);
      await m.run(['start', OLD]);
      m.files.save({ ...m.files.state()!, step: 'back', backs: 0 });
      m.calls.length = 0;
      await m.go();
      assert.ok(!m.calls.some((c) => c[0] === 'stop'));
      assert.deepEqual([m.boxes.get(OLD)?.State.Running, m.boxes.get(OLD)?.Name, m.files.state()], [true, '/quietus', null]);
      assert.match(m.files.result()!.why, /copy of its database cannot be used.*it runs on with the one that is there$/);
    }
  });
  it('the disk is full when the copies are written beside: the old version that was started by hand is not stopped for it', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    Object.assign(m.boxes.get(NEW)!.State, { Status: 'exited', Running: false });
    Object.assign(m.boxes.get(OLD)!.State, { Status: 'running', Running: true });
    const copy = fs.copyFileSync;
    const full = t.mock.method(fs, 'copyFileSync', (a: string, b: string) => {
      if (b.endsWith('.back')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      copy(a, b);
    });
    await assert.rejects(m.go(), /ENOSPC/);
    assert.equal(m.boxes.get(OLD)?.State.Running, true);
    full.mock.restore();
    await m.go();
    whole(m, OLD);
  });
  it('its container is gone right after the second rename, and somebody starts the one named quietus: the old version gets its own database back', async (t) => {
    const n = new Machine(t, 'never joins');
    const run = n.run;
    n.run = async (a) => {
      const out = await run(a);
      if (a[0] === 'rename' && a[1] === NEW) await new Promise(() => undefined);
      return out;
    };
    void n.go();
    for (let i = 0; n.boxes.get(NEW)?.Name !== '/quietus' && i < 200; i++) await new Promise((r) => setTimeout(r, 5));
    n.run = run;
    await n.run(['start', NEW]);
    assert.equal(n.madeBy(), 'new');
    await n.go();
    whole(n, OLD);
  });
  it('no room to note "started": the new version never ran, so the old one is started again', async (t) => {
    const m = new Machine(t, 'good');
    const save = m.files.save.bind(m.files);
    const result = m.files.saveResult.bind(m.files);
    const full = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    m.files.save = (x) => (['stopping', 'copied'].includes(x.step) ? save(x) : full());
    m.files.saveResult = full;
    await assert.rejects(m.go(), /ENOSPC/);
    assert.deepEqual([m.boxes.get(OLD)?.State.Running, m.boxes.has(NEW), m.madeBy()], [true, false, 'old']);
    Object.assign(m.files, { save, saveResult: result });
    await m.go();
    whole(m, OLD);
  });
  it('the old version is started by hand in the middle of the watch: seen in the next round, and put back', async (t) => {
    const m = new Machine(t, 'good');
    const wait = m.wait;
    let n = 0;
    m.wait = async (ms) => {
      await wait(ms);
      if (++n === 3) Object.assign(m.boxes.get(OLD)!.State, { Status: 'running', Running: true });
    };
    await m.go();
    whole(m, OLD);
    assert.ok(n <= 6, `${n} rounds`);
  });
  it('a broken helper.json or a broken answer of Docker never shows up in what is written', async (t) => {
    const secret = 'zq7secret-key';
    const m = new Machine(t, 'good');
    const said: string[] = [];
    const save = m.files.save.bind(m.files);
    m.files.save = (x) => (said.push(JSON.stringify(x)), save(x));
    fs.writeFileSync(path.join(m.files.dataDir, 'link', 'helper.json'), secret);
    await m.go();
    assert.match(m.files.result()!.why, /^link\/helper\.json cannot be read$/);
    const n = new Machine(t, 'good');
    n.run = async (a) => (a[0] === 'version' ? '' : secret);
    await assert.rejects(n.go(), (e: Error) => !e.message.includes('zq7'));
    for (const x of [...said, ...m.log, ...n.log, JSON.stringify(m.files.result())]) assert.ok(!x.includes('zq7'), x);
  });
  it('the copy of an update before this one is never put back; the one this swap renamed is', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    fs.renameSync(m.files.file('copy.db'), m.files.file('before.db'));
    await assert.rejects(m.go(), /the copy of its database is gone/);
    assert.equal(m.madeBy(), 'new');
    const n = new Machine(t, 'good');
    const run = n.run;
    n.run = async (a) => (a[0] === 'rm' ? refuse('busy') : run(a));
    await assert.rejects(n.go());
    assert.ok(n.files.state()?.kept && !fs.existsSync(n.files.file('copy.db')));
  });
  it('no log of the other database stays beside the one that is put back, and what is removed is on the disk', async (t) => {
    const m = await inTheWatch(t, 'never joins');
    for (const end of ['-journal', '-shm']) fs.writeFileSync(path.join(m.files.dataDir, `quietus.db${end}`), 'x');
    await m.go();
    assert.ok(!fs.existsSync(path.join(m.files.dataDir, 'quietus.db-journal')));
    for (const drop of ['over', 'clear'] as const) {
      const synced: string[] = [];
      const open = fs.openSync;
      const mock = t.mock.method(fs, 'openSync', (...a: Parameters<typeof fs.openSync>) => (synced.push(String(a[0])), open(...a)));
      new SwapFiles(m.files.dataDir)[drop]();
      mock.mock.restore();
      assert.deepEqual(synced, [m.files.dir], drop);
    }
  });
});
