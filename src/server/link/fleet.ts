import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import type { FleetResponse } from '../../shared/api.js';
import type { MachineApp, MachineLook } from '../../shared/machine-levels.js';
import { bySize, getStackStatus, type StackFacts } from '../../shared/stack-status.js';
import type { QueueItem, UpdateMark, UpdateTier } from '../../shared/types.js';
import type { LinkMain } from './main.js';

/** The little of the link this needs. */
type Link = Pick<LinkMain, 'list' | 'pass' | 'changed'> & { store: { get(id: string): { name: string } | undefined } };

/** Limits on what one machine can make this one read and keep. */
export const LOOK_LIMITS = { bytes: 8 * 1024 * 1024, apps: 500, ms: 5_000, freshMs: 5_000 } as const;
/** A name, and a picture's name or version: longer ones are cut, as they are only shown. */
const [SHORT, LONG] = [128, 300];

const text = z.string();
const mark = z.object({ kind: z.enum(['major', 'itself', 'choice']) });
/** What is read of an app another machine describes. Everything else it sends is left out. */
const stackShape = z.object({
  name: text.min(1),
  tier: z.enum(['unassigned', 'auto-all', 'auto-minor', 'agent-only', 'pinned']),
  composeFile: text.nullable(),
  hold: z.object({}).nullish(),
  operatorStopped: z.record(text, text).optional(),
  activity: z.object({ stopped: z.array(text).optional() }).optional(),
  containers: z.array(z.object({ name: text, image: text, state: text, health: text, exitCode: z.number().nullish() })),
  pendingUpdates: z.array(z.object({ newTag: text, mark: mark.optional() })).optional(),
});
const keptShape = z.array(
  z.object({
    name: text, status: z.enum(['ok', 'issue', 'down', 'loose']), hold: z.boolean(), tier: stackShape.shape.tier, containers: z.number(), image: text.nullable(), updates: z.number(),
    biggest: z.object({ kind: mark.shape.kind, version: text }).nullable(),
  }),
);

type Update = { newTag: string; mark?: Pick<UpdateMark, 'kind'> };
type Seen = StackFacts<StackFacts['containers'][number] & { image: string }> & { name: string; tier: UpdateTier; pendingUpdate?: Update | null; pendingUpdates?: Update[] };

export function appOf(s: Seen): MachineApp {
  const waiting = bySize<Update>({ pendingUpdate: s.pendingUpdate ?? null, ...(s.pendingUpdates ? { pendingUpdates: s.pendingUpdates } : {}) });
  const first = waiting[0];
  return {
    name: s.name.slice(0, SHORT),
    status: getStackStatus(s),
    hold: Boolean(s.hold),
    tier: s.tier,
    containers: s.containers.length,
    image: s.containers[0]?.image.slice(0, LONG) ?? null,
    updates: waiting.length,
    biggest: first ? { kind: first.mark?.kind ?? 'choice', version: first.newTag.slice(0, LONG) } : null,
  };
}

/** The body as JSON, or an error once it is larger than a machine's list can be. */
export async function readCapped(res: Response, most: number = LOOK_LIMITS.bytes): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  for (let part = await reader?.read(); part?.value; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > most) {
      await reader?.cancel();
      throw new Error('its answer is too large');
    }
    parts.push(part.value);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

/** What the main Quietus knows of the apps on every machine. For one that is off: what it told last, and when. */
export class Fleet {
  private readonly asking = new Map<string, Promise<void>>();

  constructor(
    private readonly link: Link,
    private readonly sql: DatabaseSync,
    private readonly own: () => { stacks: Seen[]; queue: Array<Pick<QueueItem, 'status'>> },
    /** Tells the open pages that a machine came, went, or told something new. */
    private readonly changed: () => void,
  ) {
    sql.exec('CREATE TABLE IF NOT EXISTS machine_looks (machine TEXT PRIMARY KEY, at TEXT NOT NULL, apps_json TEXT NOT NULL, escalated INTEGER NOT NULL)');
    link.changed = (id) => {
      changed();
      if (this.connected(id)) void this.look(id).then(changed);
    };
  }

  private connected(id: string): boolean {
    return this.link.list().some((m) => m.id === id && m.state === 'connected');
  }

  kept(id: string): MachineLook {
    const row = this.sql.prepare('SELECT at, apps_json, escalated FROM machine_looks WHERE machine = ?').get(id) as { at: string; apps_json: string; escalated: number } | undefined;
    const apps = row && keptShape.safeParse(JSON.parse(row.apps_json));
    return row && apps?.success ? { at: row.at, apps: apps.data, escalated: row.escalated } : { at: null, apps: [], escalated: 0 };
  }

  /** Asks a machine for its apps and keeps the answer. One that answers badly or late keeps what was known. */
  look(id: string): Promise<void> {
    const now = this.asking.get(id);
    if (now) return now;
    const one = this.ask(id)
      .catch((e: unknown) => console.warn(`[quietus] machines: ${this.link.store.get(id)?.name ?? 'a machine'} did not say how its apps are: ${e instanceof z.ZodError ? 'its answer makes no sense' : e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.asking.delete(id));
    this.asking.set(id, one);
    return one;
  }

  private async ask(id: string): Promise<void> {
    const signal = AbortSignal.timeout(LOOK_LIMITS.ms);
    const get = async (path: string): Promise<unknown> => {
      const res = await this.link.pass(id, new Request('http://main/', { signal }), path);
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      return readCapped(res);
    };
    const [stacks, queue] = await Promise.all([get('/api/stacks'), get('/api/queue')]);
    const apps = z.object({ stacks: z.array(stackShape) }).parse(stacks).stacks.slice(0, LOOK_LIMITS.apps).map(appOf);
    const escalated = z.object({ queue: z.array(z.object({ status: text })) }).parse(queue).queue.filter((q) => q.status === 'escalated').length;
    // Removed while it answered: nothing of it is kept.
    if (!this.link.store.get(id)) return;
    this.sql
      .prepare('INSERT INTO machine_looks (machine, at, apps_json, escalated) VALUES (?, ?, ?, ?) ON CONFLICT(machine) DO UPDATE SET at = excluded.at, apps_json = excluded.apps_json, escalated = excluded.escalated')
      .run(id, new Date().toISOString(), JSON.stringify(apps), escalated);
  }

  /** Every connected machine, unless it told a moment ago. */
  async lookAll(): Promise<void> {
    this.sql.exec('DELETE FROM machine_looks WHERE machine NOT IN (SELECT id FROM machines)');
    const old = (id: string): boolean => Date.now() - Date.parse(this.kept(id).at ?? '1970-01-01') > LOOK_LIMITS.freshMs;
    await Promise.all(this.link.list().filter((m) => m.state === 'connected' && old(m.id)).map((m) => this.look(m.id)));
  }

  async all(): Promise<FleetResponse> {
    await this.lookAll();
    const { stacks, queue } = this.own();
    return {
      main: { at: new Date().toISOString(), apps: stacks.map(appOf), escalated: queue.filter((q) => q.status === 'escalated').length },
      machines: this.link.list().map((m) => ({ ...m, look: this.kept(m.id) })),
    };
  }
}

export function fleetRoutes(fleet: Fleet): Hono {
  const r = new Hono();
  r.get('/machines/apps', async (c) => c.json(await fleet.all()));
  return r;
}
