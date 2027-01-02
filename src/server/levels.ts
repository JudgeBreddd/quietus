import type { Context, Next } from 'hono';
import { matchedRoutes } from 'hono/route';
import { MACHINE_LEVEL_NAMES, MACHINE_LEVELS, type MachineLevel } from '../shared/machine-levels.js';

/**
 * What each route needs when the main Quietus asks it of a helper.
 *   watch       looks; changes nothing on an app, and shows no file that can hold a password
 *   everyday    keeps apps running and up to date: start, stop, update, back up, skip
 *   everything  files, commands, settings, restores, and whatever deletes
 *   never       not for the main one at any level: this machine's own logins, keys, webhooks and agents
 * A route that is not listed is refused, and test/levels.test.ts fails until it is.
 */
export const ROUTE_LEVELS: Readonly<Record<string, MachineLevel | 'never'>> = {
  'GET /api/health': 'watch',
  'GET /api/auth/me': 'never',
  'POST /api/auth/setup': 'never',
  'POST /api/auth/login': 'never',
  'POST /api/auth/logout': 'never',
  'POST /api/webhooks/watcher/:kind': 'never',

  'GET /api/overview': 'watch',
  'GET /api/stacks': 'watch',
  'GET /api/stats': 'watch',
  'GET /api/stacks/:name/logs': 'watch',
  'GET /api/stacks/:name/backups': 'watch',
  'GET /api/stacks/:name/release-notes': 'watch',
  'GET /api/stacks/:name/version-tag': 'watch',
  'GET /api/stacks/:name/why': 'watch',
  'GET /api/stacks/:name/files': 'watch',
  'GET /api/stacks/:name/images': 'watch',
  'GET /api/stacks/:name/rehearsals': 'watch',
  'GET /api/stacks/:name/rehearsals/:id': 'watch',
  'GET /api/stacks/:name/recipes': 'watch',
  'GET /api/stacks/:name/recipes/:id': 'watch',
  'GET /api/images': 'watch',
  'GET /api/volumes/orphans': 'watch',
  'GET /api/ports/free': 'watch',
  'GET /api/label-macros': 'watch',
  'GET /api/queue': 'watch',
  'GET /api/setup-check': 'watch',
  'GET /api/settings': 'watch',
  'GET /api/watchers/url-secret-refused': 'watch',
  'GET /api/watchers/detected': 'watch',
  'GET /api/events': 'watch',
  'GET /api/helper': 'watch',
  // They only look again at what Docker already says.
  'POST /api/stats/refresh': 'watch',
  'POST /api/stacks/sync': 'watch',

  'POST /api/stacks/:name/backup': 'everyday',
  'POST /api/stacks/:name/backups/:id/forget-retry': 'everyday',
  'POST /api/stacks/:name/briefing': 'everyday',
  'POST /api/stacks/:name/probe/detect': 'everyday',
  'POST /api/stacks/:name/update': 'everyday',
  'POST /api/stacks/:name/version-tag': 'everyday',
  'POST /api/stacks/:name/skip': 'everyday',
  'POST /api/stacks/:name/skip/end': 'everyday',
  'POST /api/stacks/:name/hold/clear': 'everyday',
  'POST /api/stacks/:name/lifecycle/:op': 'everyday',
  'POST /api/stacks/:name/containers/:containerName/:op': 'everyday',
  'POST /api/stacks/:name/rehearse': 'everyday',
  'POST /api/stacks/:name/rehearsals/:id/cancel': 'everyday',
  'POST /api/stacks/:name/rehearsals/:id/agent': 'everyday',
  'POST /api/stacks/:name/recipes/:id/rehearse': 'everyday',
  'POST /api/images/pin': 'everyday',
  'POST /api/updates/check-floating': 'everyday',
  'POST /api/watchers/wud/sync': 'everyday',
  'POST /api/queue/:id/cancel': 'everyday',
  'POST /api/queue/dismiss-escalated': 'everyday',
  'POST /api/queue/:id/dismiss': 'everyday',
  'POST /api/queue/:id/retry': 'everyday',

  // A compose file or .env can hold passwords, so reading one is not "only watch".
  'GET /api/stacks/:name/file': 'everything',
  'GET /api/stacks/:name/file/history': 'everything',
  'PUT /api/stacks/:name/file': 'everything',
  'POST /api/stacks/:name/file/restore': 'everything',
  'PATCH /api/stacks/:name': 'everything',
  'POST /api/stacks/bulk-policy': 'everything',
  'POST /api/stacks': 'everything',
  'POST /api/stacks/:name/purge': 'everything',
  'POST /api/stacks/:name/backups/:id/restore': 'everything',
  'POST /api/stacks/:name/containers/:containerName/exec': 'everything',
  // It calls any address from that machine.
  'POST /api/stacks/:name/probe/test': 'everything',
  'DELETE /api/stacks/:name/images/:ref': 'everything',
  // A recipe's steps run commands at the next update.
  'POST /api/stacks/:name/recipes': 'everything',
  'DELETE /api/stacks/:name/recipes/:id': 'everything',
  'POST /api/images/prune-dangling': 'everything',
  'DELETE /api/images/:ref': 'everything',
  'POST /api/volumes/orphans/remove': 'everything',
  'POST /api/label-macros': 'everything',
  'DELETE /api/label-macros/:id': 'everything',
  'POST /api/label-macros/run': 'everything',
  'GET /api/templates': 'everything',
  'POST /api/templates/generate': 'everything',
  'POST /api/templates': 'everything',
  'DELETE /api/templates/:id': 'everything',
  // A job's text is an instruction to an agent that may edit the app.
  'POST /api/queue': 'everything',
  'PATCH /api/settings': 'everything',
  'POST /api/notifications/test': 'everything',
  'GET /api/config/export': 'everything',
  'POST /api/config/import/preview': 'everything',
  'POST /api/config/import': 'everything',
  // It removes the helper's own container; the apps stay.
  'POST /api/helper/leave': 'everything',

  'GET /api/operator-keys': 'never',
  'POST /api/operator-keys': 'never',
  'POST /api/operator-keys/:id/revoke': 'never',
  'POST /api/push/state': 'never',
  'POST /api/push/save': 'never',
  'POST /api/push/off': 'never',
  'POST /api/push/test': 'never',
  'POST /api/push/look': 'never',

  'GET /api/v1/stacks': 'never',
  'GET /api/v1/stacks/:name': 'never',
  'GET /api/v1/stacks/:name/files': 'never',
  'POST /api/v1/stacks/:name/hold/clear': 'never',
  'POST /api/v1/stacks/:name/:op': 'never',
  'GET /api/v1/stacks/:name/file': 'never',
  'PUT /api/v1/stacks/:name/file': 'never',
  'PATCH /api/v1/stacks/:name': 'never',
  'POST /api/v1/stacks': 'never',

  'GET /api/agent/context/overview': 'never',
  'GET /api/agent/context/stack/:name': 'never',
  'GET /api/agent/context/logs/:name': 'never',
  'GET /api/agent/context/compose/:name': 'never',
  'GET /api/agent/context/runbook/:name': 'never',
  'GET /api/agent/context/release-notes/:name': 'never',
  'POST /api/agent/action': 'never',
  'POST /api/agent/worklog': 'never',
  'GET /api/agent-rehearsal/actions': 'never',
  'GET /api/agent-rehearsal/context': 'never',
  'GET /api/agent-rehearsal/release-notes': 'never',
  'GET /api/agent-rehearsal/read-config': 'never',
  'GET /api/agent-rehearsal/logs/:container': 'never',
  'POST /api/agent-rehearsal/exec': 'never',
  'POST /api/agent-rehearsal/restart': 'never',
  'POST /api/agent-rehearsal/set-image': 'never',
  'POST /api/agent-rehearsal/set-env': 'never',
  'POST /api/agent-rehearsal/edit-config': 'never',
  'POST /api/agent-rehearsal/reset': 'never',
  'POST /api/agent-rehearsal/submit-recipe': 'never',
  'GET /api/agent-move/context': 'never',
  'GET /api/agent-move/release-notes': 'never',
  'POST /api/agent-move/exec': 'never',
  'POST /api/agent-move/try-move': 'never',
  'GET /api/agent-move/try-move/:n': 'never',
};

/** Requests that came down the link, with the level they may use. Only link code adds one; no text in a request can. */
const fromLink = new WeakMap<Request, MachineLevel>();

/** Marks the very request object that is then handed to the app's `fetch`. */
export function markFromLink(req: Request, level: MachineLevel): Request {
  fromLink.set(req, level);
  return req;
}

/** The level of a request from the link; undefined for every other request. */
export const linkLevel = (c: Context): MachineLevel | undefined => fromLink.get(c.req.raw);

/** The strictest level among the routes that match: two patterns can fit one address, and only one of them answers. */
function needed(c: Context): MachineLevel | 'never' {
  // ALL is middleware here. An address only middleware fits has no route, so it is refused as unlisted too.
  const found = matchedRoutes(c).filter((r) => r.method !== 'ALL');
  const order = [...MACHINE_LEVELS, 'never'] as const;
  const ranks = found.map((r) => order.indexOf(ROUTE_LEVELS[`${r.method} ${r.path}`] ?? 'never'));
  return ranks.length ? order[Math.max(...ranks)]! : 'never';
}

/** The first thing every request to a helper meets: only the link, and only what its level allows. */
export function helperGate() {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const level = linkLevel(c);
    if (!level) {
      // Docker's health check, from inside the container.
      if (c.req.method === 'GET' && c.req.path === '/api/health') return next();
      return c.json({ error: 'helper', message: 'This Quietus is a helper. Use the main Quietus.' }, 403);
    }
    const need = needed(c);
    if (need === 'never') return c.json({ error: 'not-over-the-link', message: 'This cannot be done on another machine.' }, 403);
    if (MACHINE_LEVELS.indexOf(level) < MACHINE_LEVELS.indexOf(need)) {
      return c.json({ error: 'machine-level', needs: need, message: `This machine is set to "${MACHINE_LEVEL_NAMES[level]}". This needs "${MACHINE_LEVEL_NAMES[need]}".` }, 403);
    }
    return next();
  };
}
