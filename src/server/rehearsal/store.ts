/** The `rehearsals` table (spec-phase-13 § a10). */
import type { DatabaseSync } from 'node:sqlite';

export interface RehearsalRow {
  id: string;
  stack: string;
  service: string;
  oldDigest: string | null;
  newDigest: string | null;
  network: string;
  result: string | null;
  reasons: string[];
  report: unknown;
  startedAt: string;
  finishedAt: string | null;
}

interface Raw {
  id: string;
  stack: string;
  service: string;
  old_digest: string | null;
  new_digest: string | null;
  network: string;
  result: string | null;
  reasons_json: string;
  report_json: string | null;
  started_at: string;
  finished_at: string | null;
}

const toRow = (r: Raw): RehearsalRow => ({
  id: r.id,
  stack: r.stack,
  service: r.service,
  oldDigest: r.old_digest,
  newDigest: r.new_digest,
  network: r.network,
  result: r.result,
  reasons: JSON.parse(r.reasons_json) as string[],
  report: r.report_json ? (JSON.parse(r.report_json) as unknown) : null,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export const PAGE_SIZE = 20;

export class RehearsalStore {
  constructor(private readonly db: DatabaseSync) {}

  start(r: { id: string; stack: string; service: string; oldDigest: string | null; newDigest: string | null; network: string }): void {
    this.db
      .prepare('INSERT INTO rehearsals (id, stack, service, old_digest, new_digest, network, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.stack, r.service, r.oldDigest, r.newDigest, r.network, new Date().toISOString());
  }

  setOld(id: string, oldDigest: string): void {
    this.db.prepare('UPDATE rehearsals SET old_digest = ? WHERE id = ?').run(oldDigest, id);
  }

  /**
   * The run's own digests, when it got that far, replace what start and setOld wrote (C01-ui final: the drawer shows
   * both as repo@digest, not the request's bare digest beside an inspect's image id).
   */
  finish(id: string, result: string, reasons: string[], report: unknown, digests: { oldDigest: string | null; newDigest: string | null } = { oldDigest: null, newDigest: null }): void {
    this.db
      .prepare('UPDATE rehearsals SET result = ?, reasons_json = ?, report_json = ?, finished_at = ?, old_digest = COALESCE(?, old_digest), new_digest = COALESCE(?, new_digest) WHERE id = ?')
      .run(result, JSON.stringify(reasons), JSON.stringify(report), new Date().toISOString(), digests.oldDigest, digests.newDigest, id);
  }

  list(stack: string, page = 0): RehearsalRow[] {
    const rows = this.db
      .prepare('SELECT * FROM rehearsals WHERE stack = ? ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(stack, PAGE_SIZE, Math.max(0, page) * PAGE_SIZE) as unknown as Raw[];
    return rows.map(toRow);
  }

  get(stack: string, id: string): RehearsalRow | null {
    const r = this.db.prepare('SELECT * FROM rehearsals WHERE stack = ? AND id = ?').get(stack, id) as unknown as Raw | undefined;
    return r ? toRow(r) : null;
  }

  /** Startup: a row without finished_at belonged to a run this process no longer has. */
  markUnfinished(): number {
    const reason = 'Quietus restarted during the run';
    const res = this.db
      .prepare("UPDATE rehearsals SET result = 'not rehearsed', reasons_json = ?, finished_at = ? WHERE finished_at IS NULL")
      .run(JSON.stringify([`not rehearsed: ${reason}`]), new Date().toISOString());
    return Number(res.changes);
  }
}
