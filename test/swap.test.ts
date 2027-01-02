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
      v: 1, step: 'go', oldId: OLD, oldStarted: this.boxes.get(OLD)!.State.StartedAt, newId: NEW, name: 'quietus', newName: 'quietus-next-1', aside: 'quietus-before-1', policy,
      from: '0.4.0', version: '0.4.1', digest: `sha256:${'0'.repeat(64)}`, goUntil: Date.now() + 60_000, ran: false, fault: false, why: '', resumed: 0, backs: 0,
    });
    this.steps = 0;
  }

  private box(Id: string, Name: string, policy: string): void {
    this.boxes.set(Id, { Id, Name, policy, RestartCount: 0, State: { Status: 'created', Running: false, StartedAt: '', ExitCode: 0, Error: '' }, Config: { Env: ENV } });
  }
  step(f: () => void): void {
    const cut = ++this.steps === this.cutAt;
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
        if (!this.stopFails) Object.assign(b.State, { Status: 'exited', Running: false });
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
    const was = [...this.boxes.values()].filter((b) => b.State.Status !== 'created' && (b.policy === 'always' || (b.policy === 'unless-stopped' && b.State.Running)));
    for (const b of this.boxes.values()) if (b.State.Running) Object.assign(b.State, { Status: 'exited', Running: false });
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
      assert.deepEqual(m.files.failed().map((f) => [f.version, f.digest]), [['0.4.1', `sha256:${'0'.repeat(64)}`]]);
    });

  for (const way of ['good', 'stops', 'never joins'] as const)
    for (const policy of ['unless-stopped', 'always'])
      it(`cut off anywhere (${way}, restart rule ${policy}): one version runs in the end, with its own database`, async (t) => {
        let cuts = 0;
        for (const after of [false, true])
          for (let at = 1; ; at++) {
            const m = new Machine(t, way, policy);
            Object.assign(m, { cutAt: at, after });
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
              assert.ok(m.boxes.get(OLD)!.State.Running && m.boxes.get(NEW)!.State.Status === 'created');
              continue;
            }
            whole(m, m.files.result()!.ok ? NEW : OLD);
            if (way !== 'good') assert.equal(m.files.result()!.ok, false);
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
    assert.deepEqual([m.files.state()?.step, m.files.result()?.stuck], ['stuck', true]);
    assert.equal(m.madeBy(), 'old');
    assert.ok(m.boxes.has(OLD));
  });
  it('a state that cannot be read is never taken for "nothing to do"', async (t) => {
    const m = new Machine(t, 'good');
    fs.writeFileSync(m.files.file('state.json'), '{');
    await assert.rejects(m.go(), /state\.json in the data folder cannot be read/);
  });
});
