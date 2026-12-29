/**
 * 0.3.0: what an agent that is looking for a move may do, one route each. It holds a rehearsal token; every route acts on
 * its own bench (session.ts): copies with no way out. It never touches the live app, and it only proposes: Quietus tries
 * the move itself and compares the data itself.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { WorkQueueWorker } from '../queue.js';
import type { MoveSessions } from './session.js';

const execBody = z.strictObject({ container: z.enum(['old', 'new']), command: z.array(z.string()).min(1).max(256) });

export function createAgentMoveRouter(deps: { worker: Pick<WorkQueueWorker, 'validateAgentToken'>; sessions: () => Pick<MoveSessions, 'get'> | undefined }): Hono<{ Variables: { rehearsalId: string } }> {
  const app = new Hono<{ Variables: { rehearsalId: string } }>();
  app.use('*', async (c, next) => {
    const auth = c.req.header('Authorization') ?? '';
    const scope = deps.worker.validateAgentToken(auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
    if (!scope) return c.json({ error: 'invalid-agent-token' }, 401);
    if (scope.mode !== 'rehearsal' || !deps.sessions()?.get(scope.rehearsalId)) return c.json({ error: 'no-move-session' }, 403);
    c.set('rehearsalId', scope.rehearsalId);
    await next();
  });
  const bench = (id: string) => {
    const b = deps.sessions()?.get(id);
    if (!b) throw new Error('the session ended');
    return b;
  };
  app.get('/context', (c) => c.json(bench(c.get('rehearsalId')).context()));
  app.get('/release-notes', async (c) => c.json(await bench(c.get('rehearsalId')).notes()));
  app.post('/exec', async (c) => {
    const body = execBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid-body', expected: { container: 'old or new', command: ['sh', '-c', '...'] } }, 400);
    return c.json(await bench(c.get('rehearsalId')).exec(body.data.container, body.data.command));
  });
  app.post('/try-move', async (c) => {
    const r = bench(c.get('rehearsalId')).submit(await c.req.json().catch(() => null));
    return c.json(r, 'error' in r ? 422 : 202);
  });
  app.get('/try-move/:n', (c) => {
    const r = bench(c.get('rehearsalId')).attempt(Number(c.req.param('n')));
    return r ? c.json(r) : c.json({ error: 'no-such-attempt' }, 404);
  });
  return app;
}
