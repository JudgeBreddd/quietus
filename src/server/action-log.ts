import type { Context, Next } from 'hono';
import type { QuietusDB } from './db.js';
import { requestScope, type RequestScope } from './request-scope.js';

const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * U05: the row a route gets when its own code wrote none. null: it changes nothing (a preview, a test, a refresh), or
 * it says itself what changed (settings). A route that is not listed still gets a row, with its method and path;
 * test/u05-action-log.test.ts asks for a line here when one is added.
 */
const ACTIONS: ReadonlyArray<[method: string, path: RegExp, text: string | null]> = [
  ['POST', /^\/stats\/refresh$/, null],
  ['POST', /^\/stacks\/[^/]+\/probe\/(test|detect)$/, null],
  ['POST', /^\/templates\/generate$/, null],
  ['POST', /^\/config\/import\/preview$/, null],
  ['POST', /^\/notifications\/test$/, null],
  ['POST', /^\/push\/(state|look|test)$/, null],
  ['PATCH', /^\/settings$/, null],
  ['POST', /^\/push\/save$/, 'Saved the alerts of a phone or browser'],
  ['POST', /^\/push\/off$/, 'Turned off the alerts of a phone or browser'],
  ['POST', /^\/stacks\/sync$/, 'Synced the Docker stacks'],
  ['POST', /^\/stacks\/bulk-policy$/, 'Applied a bulk policy'],
  ['POST', /^\/stacks$/, 'Created a stack'],
  ['PATCH', /^\/stacks\/[^/]+$/, 'Saved the stack settings'],
  ['POST', /^\/stacks\/[^/]+\/backup$/, 'Asked for a backup'],
  ['POST', /^\/stacks\/[^/]+\/backups\/[^/]+\/restore$/, 'Asked for a restore'],
  ['POST', /^\/stacks\/[^/]+\/backups\/[^/]+\/forget-retry$/, 'Tried again to delete an old backup'],
  ['POST', /^\/stacks\/[^/]+\/update$/, 'Asked for an update'],
  ['POST', /^\/stacks\/[^/]+\/version-tag$/, 'Asked to switch to a version tag'],
  ['POST', /^\/stacks\/[^/]+\/briefing$/, 'Asked for an update briefing'],
  ['POST', /^\/stacks\/[^/]+\/skip$/, 'Skipped an update'],
  ['POST', /^\/stacks\/[^/]+\/skip\/end$/, 'Offered a skipped update again'],
  ['POST', /^\/stacks\/[^/]+\/hold\/clear$/, 'Asked to clear a hold; there was none'],
  ['POST', /^\/stacks\/[^/]+\/lifecycle\/[^/]+$/, 'Ran a compose command'],
  ['POST', /^\/stacks\/[^/]+\/containers\/[^/]+\/exec$/, 'Ran a command in a container'],
  ['POST', /^\/stacks\/[^/]+\/containers\/[^/]+\/[^/]+$/, 'Ran a container command'],
  ['POST', /^\/stacks\/[^/]+\/purge$/, 'Purged the stack'],
  ['POST', /^\/stacks\/[^/]+\/file\/restore$/, 'Restored a file'],
  ['PUT', /^\/stacks\/[^/]+\/file$/, 'Edited a file'],
  ['DELETE', /^\/stacks\/[^/]+\/images\/.+$/, 'Removed an image'],
  ['POST', /^\/stacks\/[^/]+\/rehearse$/, 'Started a rehearsal'],
  ['POST', /^\/stacks\/[^/]+\/rehearsals\/[^/]+\/cancel$/, 'Cancelled a rehearsal'],
  ['POST', /^\/stacks\/[^/]+\/rehearsals\/[^/]+\/agent$/, 'Sent an agent at a failed rehearsal'],
  ['POST', /^\/stacks\/[^/]+\/recipes$/, 'Saved an update recipe'],
  ['DELETE', /^\/stacks\/[^/]+\/recipes\/[^/]+$/, 'Deleted an update recipe'],
  ['POST', /^\/stacks\/[^/]+\/recipes\/[^/]+\/rehearse$/, 'Started a rehearsal of a recipe'],
  // The operator API's own: up, down, restart, pull or clean-orphans.
  ['POST', /^\/stacks\/[^/]+\/(up|down|restart|pull|clean-orphans)$/, 'Ran compose $1'],
  ['POST', /^\/images\/pin$/, 'Changed the pinned images'],
  ['POST', /^\/images\/prune-dangling$/, 'Pruned dangling images'],
  ['DELETE', /^\/images\/.+$/, 'Removed an image'],
  ['POST', /^\/volumes\/orphans\/remove$/, 'Asked to remove unused volumes; none was removed'],
  ['POST', /^\/label-macros$/, 'Saved a label macro'],
  ['DELETE', /^\/label-macros\/[^/]+$/, 'Deleted a label macro'],
  ['POST', /^\/label-macros\/run$/, 'Ran a label macro'],
  ['POST', /^\/templates$/, 'Saved a template'],
  ['DELETE', /^\/templates\/[^/]+$/, 'Deleted a template'],
  ['POST', /^\/updates\/check-floating$/, 'Checked the floating tags for new images'],
  ['POST', /^\/watchers\/wud\/sync$/, 'Synced updates from WUD'],
  ['POST', /^\/operator-keys$/, 'Created an operator API key'],
  ['POST', /^\/operator-keys\/[^/]+\/revoke$/, 'Revoked an operator API key'],
  ['PUT', /^\/machines\/addresses$/, 'Changed the addresses other machines use'],
  ['POST', /^\/machines$/, 'Added a machine'],
  ['POST', /^\/machines\/[^/]+\/key$/, 'Made a new key for a machine'],
  ['PATCH', /^\/machines\/[^/]+$/, 'Changed a machine'],
  ['DELETE', /^\/machines\/[^/]+$/, 'Took a machine off the list'],
  ['POST', /^\/machines\/[^/]+\/leave$/, 'Removed a machine and its helper'],
  ['POST', /^\/helper\/leave$/, 'Started the removal of this helper, asked by the main Quietus'],
  ['POST', /^\/queue$/, 'Queued a job'],
  ['POST', /^\/queue\/[^/]+\/cancel$/, 'Cancelled a queued job'],
  ['POST', /^\/queue\/dismiss-escalated$/, 'Dismissed the escalated jobs'],
  ['POST', /^\/queue\/[^/]+\/dismiss$/, 'Dismissed an escalated job'],
  ['POST', /^\/queue\/[^/]+\/retry$/, 'Retried an escalated job'],
  ['POST', /^\/config\/import$/, 'Imported a configuration'],
];

/** What a request did, in words; null when it is not worth a row; undefined when the route is not listed. */
export function describeAction(method: string, path: string): string | null | undefined {
  for (const [m, re, text] of ACTIONS) {
    const hit = m === method ? re.exec(path) : null;
    if (hit) return text?.replace('$1', hit[1] ?? '') ?? null;
  }
  return undefined;
}

/**
 * The middleware of both APIs a person or a script calls. Everything a request sets off is logged as `who`, and each
 * request that changes something leaves at least one row:
 *
 * X05: an action that failed (400, or 500 and up) is one row with outcome error, the reason with any HTML tags
 * stripped. 401, 403, 404 and 409 are refusals and sessions, not failures. A route that already wrote its own non-info
 * row during the request (a failed restore, a rolled-back update) is not logged a second time.
 * U05: an action that worked and wrote no row of its own gets the line above.
 */
export function logActions(db: Pick<QuietusDB, 'addWorkLog' | 'getStack'>, base: string, who: (c: Context) => string) {
  return async (c: Context, next: Next): Promise<void> => {
    if (!MUTATING.includes(c.req.method)) return next();
    const scope: RequestScope = { wrote: false, logged: false, who: who(c) };
    await requestScope.run(scope, next);
    const status = c.res.status;
    const failed = status === 400 || status >= 500;
    if (failed ? scope.wrote : status >= 300 || scope.logged) return;
    const path = new URL(c.req.url).pathname.slice(base.length);
    const named = /^\/stacks\/([^/]+)/.exec(path)?.[1];
    let stackName = 'system';
    try {
      if (named && db.getStack(decodeURIComponent(named))) stackName = decodeURIComponent(named);
    } catch {
      // a bad % escape in the name: the stack is unknown, the row goes under system
    }
    const row = { queueId: null, stackName, actor: 'user' as const, provider: null };
    const line = `${c.req.method} ${path}`;
    // Still in the request's scope, so the row says who.
    if (!failed) {
      const text = describeAction(c.req.method, path);
      if (text !== null) requestScope.run(scope, () => db.addWorkLog({ ...row, outcome: 'info', summary: text ?? line, details: text ? line : null }));
      return;
    }
    const text = await c.res.clone().text().catch(() => '');
    let said: unknown = text;
    try {
      const body = JSON.parse(text) as { error?: unknown; message?: unknown; status?: { message?: unknown } } | null;
      said = body?.error ?? body?.message ?? body?.status?.message ?? '';
    } catch {
      // not JSON: the trimmed text stands
    }
    const reason = (typeof said === 'string' && said.trim() ? said : `Request failed (${status})`).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    requestScope.run(scope, () => db.addWorkLog({ ...row, outcome: 'error', summary: `${line} failed (${status})`, details: reason.slice(0, 1500) || null }));
  };
}
