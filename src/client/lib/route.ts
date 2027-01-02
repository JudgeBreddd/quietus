/**
 * X08: where the UI is, kept in the URL hash (no router library): #/overview, #/queue, #/stacks, #/stacks/<name> and
 * #/stacks/<name>/<files|images>. A reload keeps the place, Back goes back, and a link opens a stack. The hash, not a
 * path, because the server serves one page and a hash never reaches it. What belongs to another machine has its id in
 * front (#/m/<id>/stacks/<name>), so the same app on two machines has two addresses; #/machines is the list of them all.
 */
import { useCallback, useSyncExternalStore } from 'react';

export type View = 'overview' | 'stacks' | 'queue' | 'agents' | 'settings' | 'docs' | 'machines';
export type StackTab = 'policy' | 'files' | 'images-logs';
export interface Route {
  /** The id of another machine; null is this Quietus itself. */
  machine: string | null;
  view: View;
  stack: string | null;
  tab: StackTab;
}

const VIEWS: readonly View[] = ['overview', 'stacks', 'queue', 'agents', 'settings', 'docs', 'machines'];
const SLUG: Record<StackTab, string> = { policy: 'policy', files: 'files', 'images-logs': 'images' };
const TAB_OF_SLUG: Record<string, StackTab> = { policy: 'policy', files: 'files', images: 'images-logs' };

export function parseHash(hash: string): Route {
  const parts = hash
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  let machine = parts[0] === 'm' && /^[0-9a-f]{32}$/.test(parts[1] ?? '') ? parts[1]! : null;
  if (machine) parts.splice(0, 2);
  const view = VIEWS.find((v) => v === parts[0]) ?? 'overview';
  if (view === 'machines') machine = null;
  if (view !== 'stacks') return { machine, view, stack: null, tab: 'policy' };
  return { machine, view, stack: parts[1] ?? null, tab: TAB_OF_SLUG[parts[2] ?? ''] ?? 'policy' };
}

export function toHash(r: Route): string {
  const at = r.machine ? `#/m/${r.machine}` : '#';
  if (r.view !== 'stacks' || !r.stack) return `${at}/${r.view}`;
  return `${at}/stacks/${encodeURIComponent(r.stack)}${r.tab === 'policy' ? '' : `/${SLUG[r.tab]}`}`;
}

/** The link to a stack's page. */
export const stackHash = (machine: { id: string } | null, stack: string): string => toHash({ machine: machine?.id ?? null, view: 'stacks', stack, tab: 'policy' });

/** Each entry the UI pushes carries its number in history.state, so a Back that is refused can be undone exactly. */
const entryNo = (): number | null => {
  const s = typeof history === 'undefined' ? null : (history.state as { i?: unknown } | null);
  return s && typeof s.i === 'number' ? s.i : null;
};

// A path link (/stacks/immich) reaches the page as a path; the UI routes by hash, so turn it into #/stacks/immich in place.
if (typeof location !== 'undefined' && location.pathname !== '/' && !location.hash) {
  history.replaceState({ i: entryNo() ?? 0 }, '', `/#${location.pathname}`);
} else if (typeof history !== 'undefined' && entryNo() === null) {
  history.replaceState({ i: 0 }, '');
}

// The place the UI has accepted. Every change of it goes through commit().
let committed = typeof location === 'undefined' ? '' : location.hash;
/** The entry number of the committed place. */
let lastAt = entryNo() ?? 0;
/** The hash a confirmed leave is about to arrive at: that hashchange is let through unasked. */
let confirmed: string | null = null;
const listeners = new Set<() => void>();
const commit = (hash: string) => {
  committed = hash;
  confirmed = null; // a history.go() that never fires must not leave it set
  for (const l of listeners) l();
};

/**
 * One screen may refuse to be left (a stack with unsaved edits). It is asked when the browser moves (Back, Forward, a typed
 * hash) to another view or stack; the answer is true to go. Buttons in the UI that leave ask for themselves first.
 */
let leaveGuard: (() => Promise<boolean>) | null = null;
export function setLeaveGuard(g: (() => Promise<boolean>) | null): void {
  leaveGuard = g;
}

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    const next = location.hash;
    if (next === committed) return;
    let at = entryNo();
    const a = parseHash(committed);
    const b = parseHash(next);
    const free = confirmed === next || !leaveGuard || (a.machine === b.machine && a.view === b.view && a.stack === b.stack);
    if (!free && at === null) {
      // A typed hash has no entry number. Number it now (one past the last), so the guard undoes it like any other step.
      at = lastAt + 1;
      history.replaceState({ i: at }, '');
    }
    if (free || !leaveGuard) {
      if (at !== null) lastAt = at;
      else history.replaceState({ i: ++lastAt }, ''); // a plain link or typed hash: number the entry so a later Back can be undone
      return commit(next);
    }
    const delta = at === null ? 0 : at - lastAt;
    if (delta === 0) {
      // No entry number to undo by: put the old place back as a new entry on top and ask.
      history.pushState({ i: lastAt + 1 }, '', committed || '#/overview');
      lastAt += 1;
      void leaveGuard().then((go) => {
        if (!go) return;
        history.pushState({ i: lastAt + 1 }, '', next);
        lastAt += 1;
        commit(next);
      });
      return;
    }
    // Undo the step the browser took (that hashchange equals the committed place and is ignored), then ask; on yes, take it again.
    history.go(-delta);
    void leaveGuard().then((go) => {
      if (!go) return;
      confirmed = next;
      history.go(delta);
    });
  });
}

export function navigate(to: Route, opts: { replace?: boolean } = {}): void {
  const hash = toHash(to);
  confirmed = null;
  if (hash === toHash(parseHash(committed))) return;
  if (opts.replace) history.replaceState({ i: lastAt }, '', hash);
  else {
    history.pushState({ i: lastAt + 1 }, '', hash);
    lastAt += 1;
  }
  commit(hash);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The current route and `go` to move: a push (Back returns), or `{ replace: true }` for a change that is not a step (a tab). */
export function useRoute(): { route: Route; go: (r: Partial<Route> & { view?: View }, opts?: { replace?: boolean }) => void } {
  const hash = useSyncExternalStore(subscribe, () => committed);
  const route = parseHash(hash);
  const go = useCallback((r: Partial<Route>, opts?: { replace?: boolean }) => {
    const cur = parseHash(committed);
    const moves = (r.view && r.view !== cur.view) || (r.machine !== undefined && r.machine !== cur.machine);
    navigate({ machine: r.machine === undefined ? cur.machine : r.machine, view: r.view ?? cur.view, stack: r.stack === undefined ? (moves ? null : cur.stack) : r.stack, tab: r.tab ?? 'policy' }, opts);
  }, []);
  return { route, go };
}
