import fs from 'node:fs';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import { compress } from 'hono/compress';

/**
 * X15: serve the built client from `dist`. Scripts and styles are compressed and cached for a year (Vite names them by
 * content hash); index.html is compressed and never cached, so a new deploy is picked up on the next load; a missing
 * file under /assets is a 404, not the HTML page (a stale tab then fails to fetch a script instead of parsing HTML).
 * Compression is on these routes only: the API and its event stream are untouched.
 */
export function mountClient(app: Hono, dist: string): void {
  const root = path.relative(process.cwd(), dist) || '.';
  app.use(
    '/assets/*',
    compress(),
    async (c, next) => {
      await next();
      // Only a file that was found: serveStatic falls through for a missing one, which then 404s below.
      if (c.res.status === 200) c.header('Cache-Control', 'public, max-age=31536000, immutable');
    },
    serveStatic({ root }),
  );
  app.all('/assets/*', (c) => c.text('Not found', 404));
  // The home-screen icons and web manifest (public/app). Their names have no hash, so a browser asks again after a day.
  app.use(
    '/app/*',
    async (c, next) => {
      await next();
      if (c.res.status === 200) c.header('Cache-Control', 'public, max-age=86400');
    },
    serveStatic({ root }),
  );
  app.all('/app/*', (c) => c.text('Not found', 404));
  // U08: the service worker that shows alerts. Asked for again each time, so an update of Quietus replaces it at once.
  app.get(
    '/sw.js',
    async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-cache');
    },
    serveStatic({ root }),
    (c) => c.text('Not found', 404),
  );
  app.get('*', compress(), (c) => {
    c.header('Cache-Control', 'no-cache');
    return c.html(fs.readFileSync(path.join(dist, 'index.html'), 'utf8'));
  });
}
