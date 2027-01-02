import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { dockerSaid } from '../docker-said.js';
import { type DockerRun, dockerCli } from '../rehearsal/helper.js';
import { SwapFiles, type SwapState, syncPath } from './swap-state.js';

/**
 * Replaces a helper's container by one of a newer version. It runs in a container of its own, made by link/update.ts of the
 * OLD image, the one known to work (of the new one only when this is started again and the old container is gone), with the Docker socket, the helper's own data folder and no network. It touches two
 * containers, both by full id from the state file, and nothing else: no volume, network, image or folder.
 *
 * The old one is kept, stopped, until the new one's link has stood for a while; anything else brings the old one back, with
 * its database as it was. Each step is on disk before it is taken, so after a reboot, when Docker starts this container
 * again (it is not `--rm`), the swap is ended or taken back. When it is gone, the helper that runs starts another one from
 * the same state (link/update.ts). Its last act is to remove its own container.
 */
export interface SwapDeps {
  run: DockerRun;
  files: SwapFiles;
  log: (text: string) => void;
  wait: (ms: number) => Promise<unknown>;
  /** A clock that never jumps. */
  now: () => number;
}

/** So long the new version may take until its link stands, and so long that must hold. */
export const JOIN_MS = 120_000;
export const STEADY_MS = 10_000;
/** So often this container may be started again while it waits for the new version; then it goes back. */
const MOST_RESUMES = 3;
/** So many tries to go back, and so many to remove the old container; then it ends and says what is left. */
const MOST_TRIES = 10;
const COPY = 'copy.db';
const KEPT = 'before.db';
const HELPER = 'helper.json';

const shape = z.array(z.object({
  Id: z.string(),
  Name: z.string(),
  RestartCount: z.number(),
  State: z.object({ Status: z.string(), Running: z.boolean(), StartedAt: z.string(), ExitCode: z.number(), Error: z.string().nullish() }),
  Config: z.object({ Env: z.array(z.string()).nullish() }),
}));
type Seen = z.infer<typeof shape>[number];
const key = (c: Seen): string | undefined => c.Config.Env?.find((e) => e.startsWith('QUIETUS_JOIN='));

export async function swap(d: SwapDeps): Promise<void> {
  const { files: f } = d;
  const words = (e: unknown): string => dockerSaid(e).why;

  /** Null only when Docker says there is no such container; Docker not answering is an error, never "gone". */
  async function look(id: string): Promise<Seen | null> {
    let out: string;
    try {
      out = await d.run(['container', 'inspect', id], 30_000);
    } catch (e) {
      if (/No such container/i.test(words(e))) return null;
      throw e;
    }
    const [c] = shape.parse(json(out, "Docker's answer about a container"));
    if (c?.Id !== id) throw new Error('Docker answered about another container');
    return c;
  }
  /** Node's own message can hold a part of the text, and these texts hold keys. */
  function json(text: string, what: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${what} cannot be read`);
    }
  }
  const step = (s: SwapState, next: SwapState['step']): void => {
    s.step = next;
    f.save(s);
    d.log(next);
  };
  /** While the new version never ran, a full disk must not keep the old one off: then the note can wait. */
  function note(s: SwapState): void {
    try {
      f.save(s);
    } catch (e) {
      if (s.ran || !(e instanceof Error && 'code' in e)) throw e;
      d.log(`cannot write: ${e.message}`);
    }
  }
  function dropCopy(): void {
    for (const end of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${f.file(COPY)}${end}`, { force: true });
  }
  /** Every rule but these two could start the old one next to the new one after a reboot. */
  const rule = (s: SwapState): string => (['', 'no', 'unless-stopped'].includes(s.policy) ? '' : s.policy + (s.retries ? `:${s.retries}` : ''));
  async function halt(id: string): Promise<void> {
    await d.run(['stop', '-t', '30', id], 90_000).catch((e: unknown) => d.log(`stop: ${words(e)}`));
    for (let i = 0; (await look(id))?.State.Running; i++) {
      if (i >= 30) throw new Error('the old version did not stop');
      await d.wait(1_000);
    }
  }
  async function call(id: string, name: string): Promise<void> {
    if ((await look(id))?.Name !== `/${name}`) await d.run(['rename', id, name], 30_000);
  }

  /** One file that is whole by itself: the log of the stopped database is worked in, and the copy is checked. */
  function takeCopy(): void {
    const at = f.file(COPY);
    dropCopy();
    for (const end of ['', '-wal']) {
      const from = path.join(f.dataDir, `quietus.db${end}`);
      if (!end || fs.existsSync(from)) fs.copyFileSync(from, `${at}${end}`);
    }
    checkCopy(at);
    syncPath(at);
    f.put(HELPER, json(fs.readFileSync(path.join(f.dataDir, 'link', HELPER), 'utf8'), 'link/helper.json'));
  }
  function checkCopy(at: string): void {
    const db = new DatabaseSync(at);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
      const said = z.array(z.object({ integrity_check: z.string() })).parse(db.prepare('PRAGMA integrity_check').all());
      const { n } = z.object({ n: z.number() }).parse(db.prepare('SELECT count(*) AS n FROM settings').get());
      if (said[0]?.integrity_check !== 'ok' || n < 1) throw new Error('the copy of its database is not whole');
    } finally {
      db.close();
    }
  }
  /** The copy this swap made, found whole; never one from an update before it. */
  function wholeCopy(s: SwapState): string {
    const db = f.file(s.kept && !fs.existsSync(f.file(COPY)) ? KEPT : COPY);
    if (!fs.existsSync(db)) throw new Error('the copy of its database is gone');
    checkCopy(db);
    return db;
  }
  /** Writes the copies beside what they replace. Until `put` runs nothing is replaced, so a full disk does no harm. */
  function beside(db: string): { put: () => void } {
    const all: Array<[string, string]> = [[db, path.join(f.dataDir, 'quietus.db')]];
    try {
      JSON.parse(fs.readFileSync(f.file(HELPER), 'utf8'));
      all.push([f.file(HELPER), path.join(f.dataDir, 'link', HELPER)]);
    } catch {
      d.log('the copy of link/helper.json cannot be read, so the present one stays');
    }
    for (const [from, to] of all) {
      fs.copyFileSync(from, `${to}.back`);
      syncPath(`${to}.back`);
    }
    const put = (): void => {
      // A log that belongs to the other file would be worked into this one.
      for (const end of ['-wal', '-shm', '-journal']) fs.rmSync(path.join(f.dataDir, `quietus.db${end}`), { force: true });
      for (const [, to] of all) {
        fs.renameSync(`${to}.back`, to);
        syncPath(path.dirname(to));
      }
    };
    return { put };
  }
  /** Cut off anywhere, the next try does the same again. */
  async function putBack(s: SwapState, old: Seen): Promise<void> {
    let db: string;
    try {
      db = wholeCopy(s);
    } catch (e) {
      if (!old.State.Running) throw e;
      // Somebody started it by hand, and there is nothing better to give it.
      s.why += `. The copy of its database cannot be used (${words(e)}), so it runs on with the one that is there`;
      return;
    }
    const copies = beside(db);
    // Started by hand, it has the new version's database open.
    if (old.State.Running) await halt(s.oldId);
    copies.put();
  }

  async function back(s: SwapState, why: string, whose: 'fault' | 'maybe' | 'none' = 'none'): Promise<void> {
    if (s.step !== 'back') {
      // The database was never touched, so its copy is of no use, and may be what filled the disk.
      if (!s.ran) dropCopy();
      Object.assign(s, { why, fault: whose === 'fault', maybe: whose === 'maybe', step: 'back' });
    }
    if (s.backs >= MOST_TRIES) return stuck(s);
    s.backs++;
    const old = await look(s.oldId);
    const next = await look(s.newId);
    // Docker says "created" only of one that never ran.
    if (next?.State.Status === 'created') s.ran = false;
    note(s);
    d.log(`going back: ${s.why}`);
    if (!old) {
      if (!next) throw new Error('neither container is there any more');
      await call(s.newId, s.name);
      if (!next.State.Running) await d.run(['start', s.newId], 60_000);
      f.end(s, { ok: true, why: `${s.why}, but the old container is gone, so the new version stays` });
      return d.log('the old container is gone: the new version stays');
    }
    if (next) await d.run(['rm', '-f', s.newId], 60_000);
    if (s.ran) {
      await putBack(s, old);
      s.ran = false;
      f.save(s);
    }
    await call(s.oldId, s.name);
    if (rule(s)) await d.run(['update', '--restart', rule(s), s.oldId], 30_000);
    if (!(await look(s.oldId))?.State.Running) await d.run(['start', s.oldId], 60_000);
    await d.wait(3_000);
    if (!(await look(s.oldId))?.State.Running) throw new Error('the old version stopped again');
    f.end(s, { ok: false, why: s.why });
    d.log('the old version runs again');
  }

  /** Says what is there now and how to get it going: this container's own log goes with it. */
  async function stuck(s: SwapState): Promise<void> {
    const [old, next] = [await look(s.oldId).catch(() => null), await look(s.newId).catch(() => null)];
    const now = next?.State.Running ? 'The new version still runs' : old?.State.Running ? 'The old version runs' : old ? `Start the old one with: docker start ${old.Name.slice(1)}` : 'Its container was not found';
    f.end(s, { ok: false, stuck: true, why: `${s.why}. Going back did not work either${s.last ? `: ${s.last}` : ''}. ${now}` });
    d.log('gave up: see link/swap in the data folder');
  }

  async function finish(s: SwapState): Promise<void> {
    const [old, next] = [await look(s.oldId), await look(s.newId)];
    if (!next) return back(s, 'its new container is gone');
    if (s.ends >= MOST_TRIES) {
      if (!next.State.Running) return back(s, `the new version could not be started again: ${s.last}`);
      f.end(s, { ok: true, why: old ? `The old container could not be removed: ${s.last}. It is still there, stopped. Remove it with: docker rm ${old.Name.slice(1)}` : '' });
      return d.log('done, but the old container is still there');
    }
    s.ends++;
    s.kept ||= fs.existsSync(f.file(COPY));
    f.save(s);
    if (old?.State.Running) await halt(s.oldId);
    if (!next.State.Running && next.State.Status !== 'restarting') await d.run(['start', s.newId], 60_000);
    // From here on the copy takes the place of the one from the update before this.
    if (fs.existsSync(f.file(COPY))) {
      fs.renameSync(f.file(COPY), f.file(KEPT));
      syncPath(f.dir);
    }
    // It is stopped. Without -v: its volumes are the new one's now.
    if (old) await d.run(['rm', s.oldId], 60_000);
    f.end(s, { ok: true });
    d.log('done: the new version is connected');
  }

  async function watch(s: SwapState): Promise<void> {
    const began = d.now();
    let since: number | null = null;
    // Docker says 0 again as soon as it has restarted a container, so the code is read while it is down.
    let code: number | null = null;
    // After a power cut a restart rule may leave it stopped: then it is started once more, and that is not its fault.
    let again = s.resumed > 0;
    for (;; await d.wait(1_000)) {
      if ((await look(s.oldId))?.State.Running) return back(s, 'the old version was started again');
      const c = await look(s.newId);
      if (!c) return back(s, 'its new container is gone');
      if (c.State.Status === 'restarting' || c.State.Status === 'exited') code = c.State.ExitCode;
      if (c.State.Status === 'created' || (again && c.State.Status === 'exited')) {
        again = false;
        try {
          await d.run(['start', s.newId], 60_000);
          continue;
        } catch (e) {
          const said = dockerSaid(e);
          if (said.refused) return back(s, `the new version did not start: ${said.why}`, 'fault');
        }
      } else if (c.RestartCount >= 2 || (!c.State.Running && c.State.Status !== 'restarting')) {
        return back(s, `the new version stopped by itself${code === null ? '' : ` (exit code ${code})`}`, 'fault');
      }
      since = f.joined() === s.newId ? (since ?? d.now()) : null;
      if (since !== null && d.now() - since >= STEADY_MS) {
        step(s, 'joined');
        return finish(s);
      }
      if (since === null && d.now() - began > JOIN_MS) return back(s, `the new version did not connect within ${JOIN_MS / 60_000} minutes. The main Quietus may have been off`, 'maybe');
    }
  }

  async function forward(s: SwapState): Promise<void> {
    try {
      step(s, 'stopping');
      // The new one has the old one's own rule.
      if (rule(s)) await d.run(['update', '--restart', 'unless-stopped', s.oldId], 30_000);
      await halt(s.oldId);
      takeCopy();
      f.setJoined(null);
      // From the renames on somebody can start the new one by hand. When this cannot be written, it was not copied either.
      f.save({ ...s, step: 'copied', ran: true });
      Object.assign(s, { step: 'copied', ran: true });
      d.log('copied');
      await call(s.oldId, s.aside);
      await call(s.newId, s.name);
      step(s, 'started');
    } catch (e) {
      return back(s, words(e));
    }
    return watch(s);
  }

  // After a reboot this container may come up before Docker answers.
  for (let i = 0; ; i++) {
    try {
      await d.run(['version'], 10_000);
      break;
    } catch (e) {
      if (i >= 60) throw e;
      await d.wait(2_000);
    }
  }
  let s: SwapState | null;
  for (let i = 0; ; i++) {
    try {
      s = f.state();
      break;
    } catch (e) {
      // There is nothing it could do with an unreadable state, now or later. The helper says so too.
      if (i >= 5) return d.log(words(e));
      await d.wait(2_000);
    }
  }
  for (let i = 0; i < 120 && (s?.step === 'making' || s?.step === 'ready'); i++) {
    await d.wait(500);
    s = f.state();
  }
  if (!s || s.step === 'making' || s.step === 'ready' || s.step === 'stuck') return d.log('nothing to do');
  if (s.step === 'go' && !f.begun()) {
    const [old, next] = [await look(s.oldId), await look(s.newId)];
    // The helper that gave the go stopped its own work first. After a restart it no longer does, and it takes the go back itself.
    const fresh = Date.now() < s.goUntil && old?.State.Running === true && old.State.StartedAt === s.oldStarted;
    if (!fresh || next?.State.Status !== 'created' || !key(old) || key(old) !== key(next)) return d.log('the go is not good any more');
    if (!f.take('swap')) return d.log('the helper took its go back');
    return ending(s, forward);
  }
  s.resumed++;
  note(s);
  d.log(`started again at "${s.step}"`);
  return ending(s, async (x) => {
    if (x.step === 'joined') return finish(x);
    if (x.step === 'back') return back(x, x.why);
    if (x.step === 'started' && x.resumed <= MOST_RESUMES) return watch(x);
    return back(x, 'it was cut off halfway');
  });

  /** What went wrong is kept for the result; then Docker starts this container again. */
  async function ending(x: SwapState, go: (x: SwapState) => Promise<void>): Promise<void> {
    try {
      await go(x);
    } catch (e) {
      x.last = words(e);
      try {
        f.save(x);
      } catch {
        // The first error is the one that counts.
      }
      throw e;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = (text: string): void => console.log(`[swap] ${new Date().toISOString()} ${text}`);
  try {
    await swap({ run: dockerCli, files: new SwapFiles('/data'), log, wait: pause, now: () => performance.now() });
    // Docker names a container's host after its id.
    await dockerCli(['rm', '-f', os.hostname()], 60_000);
  } catch (e) {
    log(`failed, and Docker starts this again: ${dockerSaid(e).why}`);
    await pause(5_000);
    process.exit(1);
  }
}
