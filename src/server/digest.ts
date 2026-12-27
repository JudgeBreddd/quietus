import { configuredChannels } from '../shared/alert-channels.js';
import type { QuietusDB, WeekCounts } from './db.js';
import { type NotifyDeps, sendDigest } from './notify.js';

const WEEK_MS = 7 * 24 * 3600_000;

const UNITS: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

/**
 * The total `docker image prune` prints ("Total reclaimed space: 1.2GB"), 0 when it prints none.
 * ponytail: images removed one by one print no total and are not counted; the sizes Docker lists for them count shared
 * layers more than once, so adding those up would claim too much.
 */
export function reclaimedBytes(output: string): number {
  const m = /Total reclaimed space:\s*([\d.]+)\s*([kKMGT]?B)/.exec(output);
  return m ? Math.round(Number(m[1]) * (UNITS[m[2]!.toUpperCase()] ?? 1)) : 0;
}

/** Decimal units, as Docker's own total. */
function size(bytes: number): string {
  const unit = (['TB', 'GB', 'MB', 'KB'] as const).find((u) => bytes >= UNITS[u]!);
  return unit ? `${Number((bytes / UNITS[unit]!).toFixed(1))} ${unit}` : `${bytes} B`;
}

export function digestText(c: WeekCounts, since: string, until: string): string {
  return [
    `From ${since.slice(0, 10)} to ${until.slice(0, 10)}`,
    `Updates applied: ${c.updates}`,
    `Rollbacks: ${c.rollbacks + c.failedRollbacks}${c.failedRollbacks ? ` (${c.failedRollbacks} failed)` : ''}`,
    `Agent jobs: ${c.agentJobs}`,
    `Backups verified: ${c.backups}`,
    `Space reclaimed: ${size(c.reclaimedBytes)}`,
  ].join('\n');
}

/**
 * U05: run every hour. The week starts at the first tick after the digest is switched on, and again when one is sent.
 * One that reached nobody is tried again a day later, covering the longer time; with no channel set nothing is tried.
 */
export async function digestTick(db: QuietusDB, now = new Date(), deps: Omit<NotifyDeps, 'db'> = {}): Promise<void> {
  const settings = db.getSettings();
  const last = settings.digestSentAt ?? null;
  if (!settings.weeklyDigest) {
    if (last) db.updateSettings({ digestSentAt: null });
    return;
  }
  const until = now.toISOString();
  if (!last) return void db.updateSettings({ digestSentAt: until });
  if (!configuredChannels(settings).length || now.getTime() - Date.parse(last) < WEEK_MS) return;
  if (now.getTime() - (failedAt.get(db) ?? -Infinity) < WEEK_MS / 7) return;
  const counts = db.weekCounts(last);
  if (await sendDigest(settings, 'Quietus: the past week', digestText(counts, last, until), counts, { ...deps, db })) db.updateSettings({ digestSentAt: until });
  else failedAt.set(db, now.getTime());
}

/** When a digest last reached nobody; forgotten on a restart, which only means one earlier try. */
const failedAt = new WeakMap<QuietusDB, number>();
