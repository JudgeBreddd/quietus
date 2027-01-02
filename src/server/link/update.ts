import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { HELPER } from '../../shared/add-machine.js';
import type { BackupManager } from '../backups.js';
import type { QuietusDB } from '../db.js';
import type { DockerClient } from '../docker.js';
import { dockerSaid } from '../docker-said.js';
import type { OperationLockManager } from '../locks.js';
import type { DockerRun } from '../rehearsal/helper.js';
import { HELPER_OWNER_LABEL, instanceId } from '../sandbox.js';
import { nextContainer, wholeShape } from './next-container.js';
import { SwapFiles, type SwapState } from './swap-state.js';

/** So long the go counts. The old version starts nothing new for longer than the go and the stop after it can take. */
const GO_MS = 30_000;
const PAUSE_MS = 180_000;
/** A swap that did not end by then never will; the helper works on. */
const FOLLOW_MS = 15 * 60_000;
const SPARE_BYTES = 256 * 1024 * 1024;
export const SWAP_KIND = 'swap';

export type UpdateAnswer = { started: true } | { started: false; error: 'helper-updating' | 'helper-busy' | 'watch-only' | 'not-newer' | 'failed-before' | 'cannot-update'; message: string };

export interface OwnUpdateDeps {
  docker: Pick<DockerClient, 'ownHelper' | 'inspectWhole' | 'inspectImage' | 'createContainer'>;
  run: DockerRun;
  locks: Pick<OperationLockManager, 'pause' | 'paused' | 'running' | 'heldStacks'>;
  backups: Pick<BackupManager, 'pause' | 'working'>;
  db: Pick<QuietusDB, 'getSettings' | 'addWorkLog'>;
  dataDir: string;
  backupsDir: string;
  /** This version, and the container it runs in. */
  version: string;
  self: string | null;
  wait?: (ms: number) => Promise<unknown>;
  freeBytes?: (dir: string) => number;
}

const numbers = (v: string): number[] | null => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
export function newer(a: string, than: string): boolean {
  const [x, y] = [numbers(a), numbers(than)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i]! > y[i]!;
}
const imageShape = z.object({ Size: z.number(), Architecture: z.string(), Os: z.string(), Config: z.record(z.string(), z.unknown()).nullish() });
const sizeOf = (file: string): number => (fs.existsSync(file) ? fs.statSync(file).size : 0);
const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`;

/** The fault of this very image: it is remembered, and not tried again by itself. */
class BadImage extends Error {}

/** A helper's side of its own update: everything up to the stop, and what is left to say or clean up after it. */
export class OwnUpdate {
  private readonly files: SwapFiles;
  private readonly wait: (ms: number) => Promise<unknown>;
  private starting = false;

  constructor(private readonly d: OwnUpdateDeps) {
    this.files = new SwapFiles(d.dataDir);
    this.wait = d.wait ?? pause;
  }

  private hold(ms: number): void {
    this.d.locks.pause(ms, 'updated');
    this.d.backups.pause(ms);
  }

  /**
   * Gets the version and hands over to the container that swaps it in. Only a version and a digest are taken: the image is
   * always Quietus's own. Until the old version is stopped, every failure leaves it running as it was.
   */
  async start(to: { version: string; digest: string; again?: boolean }): Promise<UpdateAnswer> {
    const no = (error: Exclude<UpdateAnswer, { started: true }>['error'], message: string): UpdateAnswer => ({ started: false, error, message });
    const { version, digest } = to;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest) || !newer(version, this.d.version)) return no('not-newer', `This helper runs ${this.d.version}, and ${version} is not a newer version.`);
    if (this.starting || this.d.locks.paused()) return no('helper-updating', 'An update or a removal of this helper was started just now.');
    this.starting = true;
    try {
      if (this.files.state()) return no('helper-updating', 'An update of this helper is not over yet.');
      // Both: a digest once asked for under the wrong version must not stand in the way of the right one.
      const before = this.files.failed().find((x) => x.digest === digest && x.version === version);
      if (before && !to.again) return no('failed-before', `${version} was tried here before and did not work: ${before.why}`);
      if (this.d.db.getSettings().watchOnly) return no('watch-only', 'This machine is set to "Watch only", so its helper stays as it is.');
      return (await this.handOver(version, digest)) ?? { started: true };
    } catch (e) {
      const why = dockerSaid(e).why;
      if (e instanceof BadImage) this.files.addFailed({ version, digest, why, at: new Date().toISOString() });
      return no('cannot-update', `The helper stays on ${this.d.version}: ${why}`);
    } finally {
      this.starting = false;
    }
  }

  private room(image: number, after: string): void {
    const free = this.d.freeBytes ?? ((dir: string) => (({ bavail, bsize }) => Number(bavail) * Number(bsize))(fs.statfsSync(dir)));
    const data = 2 * ['quietus.db', 'quietus.db-wal'].reduce((n, x) => n + sizeOf(path.join(this.d.dataDir, x)), 0) + SPARE_BYTES;
    // A container's own "/" is on the disk that holds Docker's images. The data folder may be on the same one.
    for (const [dir, need] of [['/', image + data], [this.d.dataDir, data]] as const) {
      if (free(dir) < need) throw new Error(`there is not enough room ${after}: ${gb(need)} is needed, ${gb(free(dir))} is free`);
    }
  }

  /** Undefined: the swap container has its go. */
  private async handOver(version: string, digest: string): Promise<UpdateAnswer | undefined> {
    const { docker, run, dataDir } = this.d;
    const me = await docker.ownHelper();
    if (!me.socket) throw new Error('it reaches Docker by another way than a mounted socket');
    if (!me.outside || !me.data) throw new Error('its data or its backups are inside its container, and would go with it');
    const old = wholeShape.parse(await docker.inspectWhole(me.id));
    const runs = String(old.Config.Image ?? '');
    if (!runs.startsWith(`${HELPER.image}:`) && !runs.startsWith(`${HELPER.image}@`)) throw new Error(`it runs an image of its own (${runs})`);
    const under = (old.Mounts ?? []).find((m) => m.Destination.startsWith(`${dataDir}/`) && m.Destination !== this.d.backupsDir);
    if (under) throw new Error(`something else is mounted in its data folder (${under.Destination})`);
    const oldImage = imageShape.parse(await docker.inspectImage(old.Image));
    const image = `${HELPER.image}@${digest}`;
    // Before anything is downloaded: can this container be copied at all?
    const body = nextContainer(old, oldImage.Config ?? {}, image);

    const here = () => docker.inspectImage(image).then((i) => imageShape.parse(i));
    let next = await here().catch(() => null);
    this.room(next ? 0 : oldImage.Size * 1.2, 'for the new version');
    if (!next) {
      await run(['pull', '-q', image], 15 * 60_000);
      next = await here();
      this.room(0, 'after the download');
    }
    const label = z.record(z.string(), z.string()).nullish().parse(next.Config?.Labels)?.['org.opencontainers.image.version'];
    if (label !== version) throw new BadImage(`the image says it is ${label ?? 'no version at all'}, not ${version}`);
    if (next.Architecture !== oldImage.Architecture || next.Os !== oldImage.Os) throw new BadImage(`the image is for ${next.Os}/${next.Architecture}, and this machine is ${oldImage.Os}/${oldImage.Architecture}`);

    // From here to the go nothing else may begin. The download may have taken long, so this is asked only now.
    if (this.d.locks.running() > 0 || this.d.backups.working) {
      const on = this.d.locks.heldStacks();
      return { started: false, error: 'helper-busy', message: `Quietus is working there now${on.length ? ` (${on.join(', ')})` : ''}. The update waits until that is done.` };
    }
    const began = Date.now();
    this.hold(PAUSE_MS);
    const mark = randomUUID().slice(0, 8);
    const policy = z.object({ Name: z.string().nullish() }).nullish().parse(old.HostConfig.RestartPolicy)?.Name ?? '';
    const s: SwapState = {
      v: 1, step: 'making', oldId: me.id, oldStarted: old.State.StartedAt, newId: '', name: me.container, newName: `quietus-next-${mark}`, aside: `quietus-before-${mark}`,
      policy, from: this.d.version, version, digest, goUntil: 0, ran: false, fault: false, why: '', resumed: 0, backs: 0,
    };
    try {
      this.files.save(s);
      s.newId = await docker.createContainer(s.newName, body);
      s.step = 'ready';
      this.files.save(s);
      await run(this.swapArgs(`quietus-swap-${mark}`, old, me.data, me.socket), 25_000);
      // A Docker this slow would stop the helper after its pause.
      if (Date.now() - began > PAUSE_MS / 2) throw new Error('Docker did not answer in time');
      Object.assign(s, { step: 'go', goUntil: Date.now() + GO_MS });
      this.files.save(s);
    } catch (e) {
      await this.takeBack(s);
      throw e;
    }
    this.quietly(this.follow());
    return undefined;
  }

  /** Not `--rm`: it has to come back after a reboot. Its labels say what it is, and whose. */
  private swapArgs(name: string, old: z.infer<typeof wholeShape>, data: { type: 'bind' | 'volume'; source: string }, socket: string): string[] {
    const user = String(old.Config.User ?? '');
    const groups = z.array(z.string()).nullish().parse(old.HostConfig.GroupAdd) ?? [];
    const label = (z.array(z.string()).nullish().parse(old.HostConfig.SecurityOpt) ?? []).filter((o) => /^label[:=]/.test(o));
    return [
      'run', '-d', '--restart', 'unless-stopped', '--pull', 'never', '--label', `quietus.helper=${SWAP_KIND}`, '--label', 'quietus-helper=1', '--label', this.owner(), '--network', 'none', '--no-healthcheck',
      '--name', name, '--read-only', '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges', ...label.flatMap((o) => ['--security-opt', o]), '--memory', '256m', '--pids-limit', '64',
      ...(user ? ['--user', user] : []), ...groups.flatMap((g) => ['--group-add', g]),
      '--mount', `type=bind,src=${socket},dst=/var/run/docker.sock`, '--mount', `type=${data.type},src=${data.source},dst=/data`, '--entrypoint', 'node', old.Image, 'dist/server/link/swap.js',
    ];
  }

  private owner(): string {
    return `${HELPER_OWNER_LABEL}=${instanceId(this.d.dataDir)}`;
  }

  /** This helper's own swap containers, known by both labels and never by name. */
  private async swappers(): Promise<string[]> {
    const out = await this.d.run(['ps', '-aq', '--no-trunc', '--filter', `label=quietus.helper=${SWAP_KIND}`, '--filter', `label=${this.owner()}`], 30_000);
    return out.split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l));
  }
  private async clearSwappers(): Promise<void> {
    for (const id of await this.swappers()) await this.d.run(['rm', '-f', id], 60_000);
  }

  /** Before the stop: the swap container goes first, so nothing can begin any more; then the new container, and the state. */
  private async takeBack(s: SwapState): Promise<void> {
    try {
      await this.clearSwappers();
      // By name only when its id was never written down; then it must still be as new, and hold this helper's own key.
      const made = z.object({ Id: z.string(), State: z.object({ Status: z.string() }), Config: z.object({ Env: z.array(z.string()).nullish() }) });
      const c = await this.d.docker.inspectWhole(s.newId || s.newName).then((i) => made.parse(i), (e: unknown) => {
        if (/No such container/i.test(dockerSaid(e).why)) return null;
        throw e;
      });
      if (c && c.State.Status === 'created' && c.Config.Env?.some((e) => e === `QUIETUS_JOIN=${process.env.QUIETUS_JOIN}`)) await this.d.run(['rm', c.Id], 60_000);
      this.files.over();
    } catch (e) {
      // The state stays: the next start of this helper tries again, and no other update begins before that.
      console.warn(`[quietus] update: could not clean up yet: ${dockerSaid(e).why}`);
    } finally {
      this.hold(0);
    }
  }

  /** Until the swap is over this helper starts nothing: the database may still be put back. */
  private async follow(): Promise<void> {
    const end = performance.now() + FOLLOW_MS;
    try {
      for (let s = this.files.state(); s && s.step !== 'stuck'; s = this.files.state()) {
        if (performance.now() > end) {
          console.error('[quietus] update: it never came to an end, so this helper works on. See link/swap in the data folder');
          return;
        }
        this.hold(30_000);
        if (s.step === 'go' && Date.now() > s.goUntil + 15_000) {
          // It goes first: whatever it wrote until then is what counts.
          await this.clearSwappers();
          const now = this.files.state();
          if (now?.step === 'go') {
            this.files.saveResult({ ok: false, stuck: false, from: s.from, version: s.version, digest: s.digest, why: 'the container that swaps it did not begin', at: new Date().toISOString(), noted: false });
            await this.takeBack(now);
            break;
          }
        }
        await this.wait(1_000);
      }
    } finally {
      this.hold(0);
      this.report();
    }
    // It removes itself; this is for one that could not.
    await this.wait(15_000);
    await this.clearSwappers();
  }

  /** Work behind the page: what goes wrong is a line in the log, never the end of the helper. */
  private quietly(p: Promise<void>): void {
    p.catch((e: unknown) => console.warn(`[quietus] update: ${dockerSaid(e).why}`));
  }

  /** Called at the start, before anything else may begin. */
  atBoot(): void {
    try {
      const s = this.files.state();
      if (!s || s.step === 'stuck') {
        this.report();
        // This runs, so somebody got it going again.
        if (s) this.files.over();
        return this.quietly(this.clearSwappers());
      }
      this.hold(PAUSE_MS);
      if (s.step !== 'making' && s.step !== 'ready' && s.step !== 'go') return this.quietly(this.follow());
      // This helper started again before the swap began: its go is worth nothing any more.
      this.files.saveResult({ ok: false, stuck: false, from: s.from, version: s.version, digest: s.digest, why: 'this helper started again before it began', at: new Date().toISOString(), noted: false });
      this.quietly(this.takeBack(s).then(() => this.report()));
    } catch (e) {
      this.hold(0);
      console.error(`[quietus] update: ${dockerSaid(e).why}`);
    }
  }

  /** One line in the work log about how it ended. The database may have been put back, so the files know it, not the database. */
  private report(): void {
    const r = this.files.result();
    if (!r || r.noted) return;
    const summary = r.ok ? `Quietus updated itself from ${r.from} to ${r.version}` : `The update of Quietus from ${r.from} to ${r.version} did not work, ${r.stuck ? 'and the old version did not start either' : `so ${r.from} runs on`}`;
    this.d.db.addWorkLog({ queueId: null, stackName: 'system', actor: 'quietus', provider: null, outcome: r.ok ? 'updated' : r.stuck ? 'rollback-failed' : 'rolled-back', summary, details: r.why || null });
    this.files.saveResult({ ...r, noted: true });
  }

  /** The link stands, or ended: a swap that is under way waits for the first. */
  linked(on: boolean): void {
    try {
      if (this.files.state() || !on) this.files.setJoined(on ? this.d.self : null);
    } catch (e) {
      console.error(`[quietus] update: ${dockerSaid(e).why}`);
    }
  }
}
