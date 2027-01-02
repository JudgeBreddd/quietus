import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { dockerSaid } from '../docker-said.js';
import { type DockerRun, dockerCli } from '../rehearsal/helper.js';
import { SwapFiles, type SwapState } from './swap-state.js';

/**
 * Replaces a helper's container by one of a newer version. It runs in a container of its own, made of the OLD image (the
 * one known to work) by link/update.ts, with the Docker socket, the helper's own data folder and no network. It touches two
 * containers, both by full id from the state file, and nothing else: no volume, network, image or folder.
 *
 * The old one is kept, stopped, until the new one's link has stood for a while; anything else brings the old one back, with
 * its database as it was. Each step is on disk before it is taken, so after a reboot, when Docker starts this container
 * again (it is not `--rm`), the swap is ended or taken back. Its last act is to remove its own container.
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
const MOST_BACKS = 10;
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
    const [c] = shape.parse(JSON.parse(out));
    if (c?.Id !== id) throw new Error('Docker answered about another container');
    return c;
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
    const db = new DatabaseSync(at);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
      const said = z.array(z.object({ integrity_check: z.string() })).parse(db.prepare('PRAGMA integrity_check').all());
      const { n } = z.object({ n: z.number() }).parse(db.prepare('SELECT count(*) AS n FROM settings').get());
      if (said[0]?.integrity_check !== 'ok' || n < 1) throw new Error('the copy of its database is not whole');
    } finally {
      db.close();
    }
    sync(at);
    fs.copyFileSync(path.join(f.dataDir, 'link', HELPER), f.file(HELPER));
  }
  function sync(file: string): void {
    const fd = fs.openSync(file, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  /** Cut off anywhere, the next try does the same again. */
  function putBack(): void {
    for (const [from, to] of [[COPY, path.join(f.dataDir, 'quietus.db')], [HELPER, path.join(f.dataDir, 'link', HELPER)]] as const) {
      fs.copyFileSync(f.file(from), `${to}.back`);
      sync(`${to}.back`);
      // A log that belongs to the other file would be worked into this one.
      if (from === COPY) for (const end of ['-wal', '-shm']) fs.rmSync(`${to}${end}`, { force: true });
      fs.renameSync(`${to}.back`, to);
    }
  }

  async function back(s: SwapState, why: string): Promise<void> {
    if (s.step !== 'back') {
      // The database was never touched, so its copy is of no use, and may be what filled the disk.
      if (!s.ran) dropCopy();
      Object.assign(s, { why, fault: s.ran, step: 'back' });
    }
    if (s.backs >= MOST_BACKS) {
      f.end(s, { ok: false, stuck: true, why: `${s.why}. The old version could not be started again either` });
      return d.log('gave up: see link/swap in the data folder');
    }
    s.backs++;
    note(s);
    d.log(`going back: ${s.why}`);
    if (await look(s.newId)) await d.run(['rm', '-f', s.newId], 60_000);
    const old = await look(s.oldId);
    if (!old) throw new Error('the old container is not there any more');
    if (s.ran) {
      if (old.State.Running) throw new Error('the old container runs while its database has to be put back');
      putBack();
      s.ran = false;
      f.save(s);
    }
    await call(s.oldId, s.name);
    if (s.policy === 'always') await d.run(['update', '--restart', 'always', s.oldId], 30_000);
    if (!old.State.Running) await d.run(['start', s.oldId], 60_000);
    await d.wait(3_000);
    if (!(await look(s.oldId))?.State.Running) throw new Error('the old version stopped again');
    f.end(s, { ok: false, why: s.why });
    d.log('the old version runs again');
  }

  async function finish(s: SwapState): Promise<void> {
    // From here on there is no way back: the copy takes the place of the one from the update before this.
    if (fs.existsSync(f.file(COPY))) fs.renameSync(f.file(COPY), f.file(KEPT));
    // It is stopped. Without -v: its volumes are the new one's now.
    if (await look(s.oldId)) await d.run(['rm', s.oldId], 60_000);
    f.end(s, { ok: true });
    d.log('done: the new version is connected');
  }

  async function watch(s: SwapState): Promise<void> {
    const began = d.now();
    let since: number | null = null;
    // Docker says 0 again as soon as it has restarted a container, so the code is read while it is down.
    let code: number | null = null;
    for (;; await d.wait(1_000)) {
      const c = await look(s.newId);
      if (!c) return back(s, 'its new container is gone');
      if (c.State.Status === 'restarting' || c.State.Status === 'exited') code = c.State.ExitCode;
      if (c.State.Status === 'created') {
        try {
          await d.run(['start', s.newId], 60_000);
          continue;
        } catch (e) {
          const said = dockerSaid(e);
          if (said.refused) return back(s, `the new version did not start: ${said.why}`);
        }
      } else if (c.RestartCount >= 2 || (!c.State.Running && c.State.Status !== 'restarting')) {
        return back(s, `the new version stopped by itself${code === null ? '' : ` (exit code ${code})`}`);
      }
      since = f.joined() === s.newId ? (since ?? d.now()) : null;
      if (since !== null && d.now() - since >= STEADY_MS) {
        step(s, 'joined');
        return finish(s);
      }
      if (since === null && d.now() - began > JOIN_MS) return back(s, `the new version did not connect within ${JOIN_MS / 60_000} minutes`);
    }
  }

  async function forward(s: SwapState): Promise<void> {
    try {
      step(s, 'stopping');
      // "always" would start the old one next to the new one after a reboot. The new one has the old one's own rule.
      if (s.policy === 'always') await d.run(['update', '--restart', 'unless-stopped', s.oldId], 30_000);
      await d.run(['stop', '-t', '30', s.oldId], 90_000).catch((e: unknown) => d.log(`stop: ${words(e)}`));
      for (let i = 0; (await look(s.oldId))?.State.Running; i++) {
        if (i >= 30) throw new Error('the old version did not stop');
        await d.wait(1_000);
      }
      takeCopy();
      step(s, 'copied');
      await call(s.oldId, s.aside);
      await call(s.newId, s.name);
      f.setJoined(null);
      s.ran = true;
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
  let s = f.state();
  for (let i = 0; i < 120 && (s?.step === 'making' || s?.step === 'ready'); i++) {
    await d.wait(500);
    s = f.state();
  }
  if (!s || s.step === 'making' || s.step === 'ready' || s.step === 'stuck') return d.log('nothing to do');
  if (s.step === 'go') {
    const [old, next] = [await look(s.oldId), await look(s.newId)];
    // The helper that gave the go stopped its own work first. After a restart it no longer does, and it takes the go back itself.
    const fresh = Date.now() < s.goUntil && old?.State.Running === true && old.State.StartedAt === s.oldStarted;
    if (!fresh || next?.State.Status !== 'created' || !key(old) || key(old) !== key(next)) return d.log('the go is not good any more');
    return forward(s);
  }
  s.resumed++;
  note(s);
  d.log(`started again at "${s.step}"`);
  if (s.step === 'joined') return finish(s);
  if (s.step === 'back') return back(s, s.why);
  if (s.step === 'started' && s.resumed <= MOST_RESUMES) return watch(s);
  return back(s, 'it was cut off halfway');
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
