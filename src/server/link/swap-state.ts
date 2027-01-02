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
  /** The old container's own restart rule. */
  policy: z.string(),
  from: z.string(),
  version: z.string(),
  digest: z.string(),
  goUntil: z.number(),
  /** The new version was started, so it may have changed the database. */
  ran: z.boolean(),
  /** It was the new version's fault; that version with that digest is not tried again by itself. */
  fault: z.boolean(),
  why: z.string(),
  /** How often the swap container was started again in the middle, and how often it tried to go back. */
  resumed: z.number(),
  backs: z.number(),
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

const failedShape = z.array(z.object({ version: z.string(), digest: z.string(), why: z.string(), at: z.string() }));
export type FailedVersion = z.infer<typeof failedShape>[number];
const KEEP_FAILED = 20;

/** Written whole or not at all, also when the power goes. */
function write(file: string, value: unknown): void {
  fs.writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600, flush: true });
  fs.renameSync(`${file}.new`, file);
  const dir = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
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

  private put(name: string, value: unknown): void {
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
    fs.rmSync(this.file('state.json'), { force: true });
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
  addFailed(f: FailedVersion): void {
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
    if (!how.ok && s.fault) this.addFailed({ version: s.version, digest: s.digest, why, at });
    this.saveResult({ ok: how.ok, stuck: how.stuck ?? false, from: s.from, version: s.version, digest: s.digest, why, at, noted: false });
    if (how.stuck) this.save({ ...s, step: 'stuck' });
    else this.over();
  }
}
