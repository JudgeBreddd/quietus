import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * What the helper, the container that swaps it and the version after it tell each other while a helper is replaced by a
 * newer one. An older version reads what a newer one wrote here (joined.json) and the other way round (the state), so
 * these files are a contract: a field may be added, never renamed or given another meaning.
 */
const id = z.string().regex(/^[0-9a-f]{64}$/);

/** Before `go` only the helper writes the state; from then on only the swap container does. */
const stateShape = z.object({
  v: z.literal(1),
  /**
   * making: the new container is being made. ready: it is, and the swap container starts. go: that one may begin.
   * stopping, copied, started: how far it is. joined: the new version works, the old one goes. back: the old one comes back.
   * stuck: even that failed.
   */
  step: z.enum(['making', 'ready', 'go', 'stopping', 'copied', 'started', 'joined', 'back', 'stuck']),
  oldId: id,
  /** When the old container was started, as Docker says it: after a restart the go is worth nothing. */
  oldStarted: z.string(),
  newId: id.or(z.literal('')),
  /** The name both end up with, the new one's until then, and the old one's from then on. */
  name: z.string().min(1),
  newName: z.string().min(1),
  aside: z.string().min(1),
  /** The old container's own restart rule, and the number of tries of "on-failure". */
  policy: z.string(),
  retries: z.number().default(0),
  from: z.string(),
  version: z.string(),
  digest: z.string(),
  goUntil: z.number(),
  /** The new version may have been started, by this swap or by hand, and may have changed the database. */
  ran: z.boolean(),
  /** It was the new version's fault; that version with that digest is not tried again by itself. */
  fault: z.boolean(),
  /** It may have been: the new version did not connect. Only the second time in a row counts. */
  maybe: z.boolean().default(false),
  why: z.string(),
  /** How often the swap container was started again in the middle, tried to go back, and tried to remove the old container. */
  resumed: z.number(),
  backs: z.number(),
  ends: z.number().default(0),
  /** Since `joined`: before.db is the copy of this swap, and not of one before it. */
  kept: z.boolean().default(false),
  /** What went wrong last, in Docker's words. */
  last: z.string().default(''),
});
export type SwapState = z.infer<typeof stateShape>;

const resultShape = z.object({
  ok: z.boolean(),
  /** Neither version could be started again. */
  stuck: z.boolean(),
  from: z.string(),
  version: z.string(),
  digest: z.string(),
  why: z.string(),
  at: z.string(),
  /** It is in the helper's work log. */
  noted: z.boolean(),
});
export type SwapResult = z.infer<typeof resultShape>;

const failedShape = z.array(z.object({ version: z.string(), digest: z.string(), why: z.string(), at: z.string(), sure: z.boolean().default(true) }));
export type FailedVersion = z.infer<typeof failedShape>[number];
const KEEP_FAILED = 20;

/** Written whole or not at all, also when the power goes. */
function write(file: string, value: unknown): void {
  fs.writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600, flush: true });
  fs.renameSync(`${file}.new`, file);
  syncPath(path.dirname(file));
}
/** What was written to this file, or renamed and removed in this folder, is on the disk after this. */
export function syncPath(at: string): void {
  const fd = fs.openSync(at, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The files of a swap, in the helper's data folder but not in its database, which is put back when a swap fails. */
export class SwapFiles {
  readonly dir: string;
  constructor(readonly dataDir: string) {
    this.dir = path.join(dataDir, 'link', 'swap');
  }

  file(name: string): string {
    return path.join(this.dir, name);
  }

  /** Null: no such file. Anything unreadable throws: it is never taken for "nothing is going on". */
  private read<T>(name: string, shape: z.ZodType<T>): T | null {
    if (!fs.existsSync(this.file(name))) return null;
    try {
      return shape.parse(JSON.parse(fs.readFileSync(this.file(name), 'utf8')));
    } catch {
      throw new Error(`link/swap/${name} in the data folder cannot be read`);
    }
  }

  put(name: string, value: unknown): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    write(this.file(name), value);
  }

  state(): SwapState | null {
    return this.read('state.json', stateShape);
  }
  save(s: SwapState): void {
    this.put('state.json', s);
  }
  over(): void {
    this.drop('state.json');
  }
  private drop(...names: string[]): void {
    for (const n of names) fs.rmSync(this.file(n), { force: true });
    if (fs.existsSync(this.dir)) syncPath(this.dir);
  }

  /**
   * The go is a file that can be taken once: by the swap container, which then has to bring the swap to an end, or by the
   * helper, which then takes everything back. Renaming it is one act, so only one of them gets it, and the name says who,
   * also when the power goes right after it.
   */
  give(): void {
    this.put('go', {});
  }
  take(by: 'swap' | 'helper'): boolean {
    try {
      fs.renameSync(this.file('go'), this.file(`taken-by-${by}`));
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
    }
    if (fs.existsSync(this.dir)) syncPath(this.dir);
    return fs.existsSync(this.file(`taken-by-${by}`));
  }
  /** The swap container has begun: from here on only one of its kind may end it. */
  begun(): boolean {
    return fs.existsSync(this.file('taken-by-swap'));
  }
  /** Before a new swap is prepared. */
  clear(): void {
    this.drop('go', 'taken-by-swap', 'taken-by-helper');
  }

  result(): SwapResult | null {
    return this.read('result.json', resultShape);
  }
  saveResult(r: SwapResult): void {
    this.put('result.json', r);
  }

  failed(): FailedVersion[] {
    return this.read('failed.json', failedShape) ?? [];
  }
  addFailed(f: z.input<typeof failedShape>[number]): void {
    this.put('failed.json', [...this.failed().filter((x) => x.digest !== f.digest || x.version !== f.version), f].slice(-KEEP_FAILED));
  }

  /** The container whose link to the main Quietus is up now. */
  joined(): string | null {
    return this.read('joined.json', z.object({ container: z.string() }))?.container ?? null;
  }
  setJoined(container: string | null): void {
    if (container) this.put('joined.json', { container });
    else fs.rmSync(this.file('joined.json'), { force: true });
  }

  /** How a swap ended: first how, then that it is over, so a cut in between ends it again and loses nothing. */
  end(s: SwapState, how: { ok: boolean; stuck?: boolean; why?: string }): void {
    const at = new Date().toISOString();
    const why = how.why ?? '';
    const again = this.failed().some((x) => x.version === s.version && x.digest === s.digest);
    if (!how.ok && (s.fault || s.maybe)) this.addFailed({ version: s.version, digest: s.digest, why, at, sure: s.fault || again });
    this.saveResult({ ok: how.ok, stuck: how.stuck ?? false, from: s.from, version: s.version, digest: s.digest, why, at, noted: false });
    if (how.stuck) this.save({ ...s, step: 'stuck' });
    else this.over();
  }
}
