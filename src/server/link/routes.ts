import { type Context, Hono } from 'hono';
import type { MachinesResponse } from '../../shared/api.js';
import { machineAddBody, machineAddressesBody, machineChangeBody } from '../body-schemas.js';
import type { LinkMain } from './main.js';

const NO_MACHINE = { error: 'machine-not-found' } as const;
const NAME_TAKEN = { error: 'name-taken', message: 'Another machine has this name.' } as const;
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
  const known = (id: string): boolean => link.store.get(id) !== undefined;

  r.get('/machines', (c) => {
    const answer: MachinesResponse = { machines: link.list(), addresses: link.store.addresses() };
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

  r.delete('/machines/:id', (c) => {
    const id = c.req.param('id');
    if (!known(id)) return c.json(NO_MACHINE, 404);
    link.remove(id);
    return c.json({ ok: true });
  });
  return r;
}
