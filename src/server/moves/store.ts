/** 0.3.0: the `moves` table. A state is written before the act it names, so after a kill Quietus knows how far it may have got. */
import type { DatabaseSync } from 'node:sqlite';
import type { MoveReport } from './engine.js';
import type { Move } from './move.js';

export const MOVE_STATES = ['proven', 'stopped', 'switched', 'reopened', 'checked', 'closed', 'undone', 'check-failed', 'waits'] as const;
export type MoveState = (typeof MOVE_STATES)[number];

export interface MoveRow {
  id: string;
  stack: string;
  service: string;
  toImage: string;
  by: 'quietus' | 'agent';
  state: MoveState;
  move: Move;
  /** The try that proved it; after the real move, that one's own. */
  report: MoveReport;
  /** sha256 of the compose file and `.env` it was proven on. */
  proof: string;
  /** Folders this move made on the real disk, the undo folders apart. */
  made: string[];
  /** One per parent folder: `<parent>/.quietus-undo-<id>`. */
  undoDirs: string[];
  /** Old data folders the new version no longer uses. */
  retired: string[];
  /** Per database of the new version: the tables that held rows when it was opened (sign-ins and caches left out). */
  filled: { service: string; user: string; tables: string[] }[];
  /** Why it was undone, or what the check found. */
  note: string | null;
  /** After an undo: the old version runs again and nothing of the move is left. */
  back?: boolean;
  createdAt: string;
  reopenedAt: string | null;
  checkedAt: string | null;
}

export const MOVES_TABLE = `CREATE TABLE IF NOT EXISTS moves (
  id TEXT PRIMARY KEY,
  stack TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body_json TEXT NOT NULL
)`;

export class MoveStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(MOVES_TABLE);
    db.exec('CREATE TABLE IF NOT EXISTS long_waits (stack TEXT NOT NULL, service TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (stack, service, tag))');
  }

  save(r: MoveRow): MoveRow {
    this.db.prepare('INSERT INTO moves (id, stack, state, created_at, body_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, body_json = excluded.body_json').run(r.id, r.stack, r.state, r.createdAt, JSON.stringify(r));
    return r;
  }

  private rows(where: string, ...args: string[]): MoveRow[] {
    return (this.db.prepare(`SELECT body_json FROM moves ${where} ORDER BY created_at DESC, rowid DESC`).all(...args) as { body_json: string }[]).map((x) => JSON.parse(x.body_json) as MoveRow);
  }
  /** The newest row of this version, and how often it was moved for real and undone. */
  version(stack: string, service: string, image: string): { row: MoveRow | null; undone: number } {
    const all = this.list(stack).filter((r) => r.service === service && r.toImage.split('@')[0] === image);
    return { row: all[0] ?? null, undone: all.filter((r) => r.state === 'undone').length };
  }

  /** True the first time only: a long wait is said once per version. */
  sayOnce(stack: string, service: string, tag: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO long_waits (stack, service, tag) VALUES (?, ?, ?)').run(stack, service, tag).changes > 0;
  }

  get(id: string): MoveRow | null {
    return this.rows('WHERE id = ?', id)[0] ?? null;
  }
  list(stack: string): MoveRow[] {
    return this.rows('WHERE stack = ?', stack);
  }
  inState(...states: MoveState[]): MoveRow[] {
    return states.flatMap((s) => this.rows('WHERE state = ?', s));
  }
}
