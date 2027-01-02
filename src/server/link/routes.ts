import fs from 'node:fs';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { MachinesResponse } from '../../shared/api.js';
import type { HelperPlace } from '../../shared/machine-levels.js';
import { machineAddBody, machineAddressesBody, machineChangeBody } from '../body-schemas.js';
import { readCapped } from './fleet.js';
import type { LinkMain } from './main.js';

const NO_MACHINE = { error: 'machine-not-found' } as const;
const NAME_TAKEN = { error: 'name-taken', message: 'Another machine has this name.' } as const;
/** What a helper says is only shown, and only this much of it. */
const refusalShape = z.object({ error: z.string().max(60), message: z.string().max(1_000) });
const placeShape = z.object({ container: z.string().regex(/^[\w.-]{1,128}$/), dataFolder: z.string().max(1_000) }) satisfies z.ZodType<HelperPlace>;
const body = (c: Context): Promise<unknown> => c.req.json().catch(() => null);

/** Requests to the app of another machine. The helper checks the level and writes its own work log. */
export function passRoutes(link: LinkMain): Hono {
  const r = new Hono();
  r.all('/m/:machine/*', (c) => {
    const url = new URL(c.req.url);
    // The id is only ever looked up, and the rest is the helper's to read: neither becomes a path here.
    const parts = /^\/api\/m\/([0-9a-f]{32})(\/.+)$/.exec(url.pathname);
    return parts ? link.pass(parts[1]!, c.req.raw, `/api${parts[2]!}${url.search}`) : c.json(NO_MACHINE, 404);
  });
  return r;
}

/** The list of machines, and adding, changing and removing one. */
export function machineRoutes(link: LinkMain): Hono {
  const r = new Hono();
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string };
  const known = (id: string): boolean => link.store.get(id) !== undefined;

  r.get('/machines', (c) => {
    const answer: MachinesResponse = { machines: link.list(), addresses: link.store.addresses(), version };
    return c.json(answer);
  });

  r.put('/machines/addresses', async (c) => {
    const b = machineAddressesBody.safeParse(await body(c));
    if (!b.success) return c.json({ error: 'invalid-body', message: 'Write each address as a name or number with an optional port, such as 192.168.1.10:8088, without http://.' }, 400);
    await link.setAddresses([...new Set(b.data.addresses)]);
    return c.json({ addresses: link.store.addresses() });
  });

  r.post('/machines', async (c) => {
    const b = machineAddBody.safeParse(await body(c));
    if (!b.success) return c.json({ error: 'invalid-body', message: 'A machine needs a name of 1 to 40 characters.' }, 400);
    if (link.store.nameTaken(b.data.name)) return c.json(NAME_TAKEN, 409);
    if (!link.store.addresses().length) return c.json({ error: 'no-address', message: 'First save the address at which other machines reach this Quietus.' }, 409);
    return c.json(await link.add(b.data.name, b.data.level), 201);
  });

  r.patch('/machines/:id', async (c) => {
    const id = c.req.param('id');
    const b = machineChangeBody.safeParse(await body(c));
    if (!b.success) return c.json({ error: 'invalid-body' }, 400);
    if (!known(id)) return c.json(NO_MACHINE, 404);
    if (b.data.name !== undefined && link.store.nameTaken(b.data.name, id)) return c.json(NAME_TAKEN, 409);
    await link.change(id, { ...(b.data.name === undefined ? {} : { name: b.data.name }), ...(b.data.level === undefined ? {} : { level: b.data.level }) });
    return c.json({ machine: link.list().find((m) => m.id === id) });
  });

  r.post('/machines/:id/key', async (c) => {
    const id = c.req.param('id');
    return known(id) ? c.json({ id, key: await link.renew(id) }) : c.json(NO_MACHINE, 404);
  });

  /**
   * Remove machine: its helper removes its own container first, and only when it said that this started and its link stayed
   * away is the machine forgotten. Whatever goes wrong, it stays in the list.
   */
  r.post('/machines/:id/leave', async (c) => {
    const id = c.req.param('id');
    if (!known(id)) return c.json(NO_MACHINE, 404);
    const res = await link.pass(id, new Request('http://main/', { method: 'POST', signal: AbortSignal.timeout(60_000) }), '/api/helper/leave');
    const said = await readCapped(res, 64 * 1024).catch(() => null);
    if (!res.ok) {
      const why = refusalShape.safeParse(said);
      return c.json(why.success ? why.data : { error: 'helper-stays', message: 'The helper refused to remove itself and did not say why.' }, res.status >= 500 ? 502 : 409);
    }
    const place = placeShape.safeParse(said);
    if (!place.success) return c.json({ error: 'helper-unsure', message: 'The helper said yes in a way this version does not know, so it may still go. The machine stays in the list.' }, 502);
    if (!(await link.left(id))) return c.json({ error: 'helper-still-there', message: 'The helper started to remove itself, but it is still there. The machine stays in the list. If it is still there in a minute and a half, it works on, and you can try again.' }, 502);
    link.remove(id);
    return c.json(place.data);
  });

  /** Only forgets it, for a machine that is off or whose helper was removed by hand. */
  r.delete('/machines/:id', (c) => {
    const id = c.req.param('id');
    if (!known(id)) return c.json(NO_MACHINE, 404);
    link.remove(id);
    return c.json({ ok: true });
  });
  return r;
}
