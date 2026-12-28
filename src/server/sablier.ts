import type { ContainerRecord } from '../shared/types.js';

/** Sablier's session while an update runs: long enough for a big backup. If Quietus dies meanwhile, the app sleeps after it. */
export const UPDATE_SESSION = '2h';
/** The session given back to a group that was awake before its update. Its next visitor sets it again. */
export const AWAKE_SESSION = '1h';

export const usesSablier = (c: Pick<ContainerRecord, 'labels'>): boolean => c.labels?.['sablier.enable'] === 'true';
export const isUp = (c: Pick<ContainerRecord, 'state'>): boolean => c.state === 'running' || c.state === 'restarting';

/**
 * The Sablier containers that sleep and wake together: the ones with the same `sablier.group` label. Without that label
 * Sablier calls every group "default", which says nothing about what belongs together, so each one stands alone.
 */
export function sablierGroups(containers: readonly ContainerRecord[]): ContainerRecord[][] {
  const groups = new Map<string, ContainerRecord[]>();
  for (const c of containers.filter(usesSablier)) {
    const label = c.labels['sablier.group']?.trim();
    const key = JSON.stringify(label ? ['group', label] : ['alone', c.name]);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return [...groups.values()];
}

/** Why the address cannot be used, or null. Asked when it is saved, so a name Quietus cannot reach is said there. */
export async function sablierUrlRefusal(url: string): Promise<string | null> {
  if (!/^https?:\/\/[^/]/i.test(url) || !URL.canParse(url)) return 'The Sablier address must be a full URL, such as http://sablier:10000';
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? null : `Sablier did not answer as expected at this address (HTTP ${res.status} from /health)`;
  } catch (err) {
    return `Quietus cannot reach Sablier at this address: ${reason(err)}`;
  }
}

/**
 * Asks Sablier for one session over all these containers, so they share one timer. It starts the ones that sleep and
 * replaces the timer of the ones that do not. `wait`: answers once they are ready. No duration: Sablier's own default.
 */
export async function requestSession(url: string, names: readonly string[], opts: { duration?: string; wait?: boolean } = {}): Promise<void> {
  const q = new URLSearchParams(names.map((n) => ['names', n]));
  if (opts.duration) q.set('session_duration', opts.duration);
  if (opts.wait) q.set('timeout', '4m');
  const res = await fetch(`${url.replace(/\/+$/, '')}/api/strategies/${opts.wait ? 'blocking' : 'poke'}?${q}`, { signal: AbortSignal.timeout(opts.wait ? 250_000 : 30_000) }).catch((err: unknown) => {
    throw new Error(`Sablier could not be asked: ${reason(err)}`);
  });
  if (!res.ok) throw new Error(`Sablier answered HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
}

/** fetch says only "fetch failed"; the cause has the useful part. */
function reason(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : '';
  return cause || (err instanceof Error ? err.message : String(err));
}
