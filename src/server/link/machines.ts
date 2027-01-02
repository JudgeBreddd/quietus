import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MachineLevel, MachineView } from '../../shared/machine-levels.js';
import { addressesShape, hashOf, type Hello, newSecret, type Refusal, sameHash } from './wire.js';

/** How long a key from "Add machine" can be used, by this machine's clock. */
export const KEY_HOURS = 24;

export type MachineRow = Omit<MachineView, 'state'>;

/**
 * The machines of a main Quietus. Of each key only the SHA-256 is kept.
 *
 * A machine's one-use secret is swapped for a lasting one at first contact. The helper makes the lasting one and saves
 * it before it connects, so a connection cut in the middle of joining loses nothing: it joins with the same pair again.
 */
export class MachineStore {
  constructor(private readonly sql: DatabaseSync) {
    sql.exec(`CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      level TEXT NOT NULL,
      created_at TEXT NOT NULL,
      once_hash TEXT NOT NULL,
      once_until INTEGER NOT NULL,
      lasting_hash TEXT,
      joined_at TEXT,
      last_seen_at TEXT,
      version TEXT
    )`);
  }

  list(): MachineRow[] {
    return (this.sql.prepare('SELECT * FROM machines ORDER BY name').all() as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      level: String(r.level) as MachineLevel,
      createdAt: String(r.created_at),
      keyUntil: new Date(Number(r.once_until)).toISOString(),
      joinedAt: r.joined_at ? String(r.joined_at) : null,
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      version: r.version ? String(r.version) : null,
    }));
  }

  get(id: string): MachineRow | undefined {
    return this.list().find((m) => m.id === id);
  }

  nameTaken(name: string, but?: string): boolean {
    return this.list().some((m) => m.id !== but && m.name.toLowerCase() === name.toLowerCase());
  }

  /** A new machine, and the secret for its key. The secret is not kept. */
  add(name: string, level: MachineLevel, now = Date.now()): { id: string; once: string } {
    const id = crypto.randomBytes(16).toString('hex');
    const once = newSecret();
    this.sql
      .prepare('INSERT INTO machines (id, name, level, created_at, once_hash, once_until) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, level, new Date(now).toISOString(), hashOf(once), now + KEY_HOURS * 3600_000);
    return { id, once };
  }

  /** A new one-use secret for a machine that is known. Its lasting key ends here. */
  renew(id: string, now = Date.now()): string {
    const once = newSecret();
    this.sql.prepare('UPDATE machines SET once_hash = ?, once_until = ?, lasting_hash = NULL, joined_at = NULL WHERE id = ?').run(hashOf(once), now + KEY_HOURS * 3600_000, id);
    return once;
  }

  /** May this helper come in? Nothing here waits, so of two that use one key at the same moment one is first. */
  join(h: Hello, now = Date.now()): MachineRow | Refusal {
    const row = this.sql.prepare('SELECT once_hash, once_until, lasting_hash FROM machines WHERE id = ?').get(h.machine) as { once_hash: string; once_until: number; lasting_hash: string | null } | undefined;
    if (!row) return 'unknown';
    const lasting = hashOf(h.lasting);
    const knowsKey = sameHash(row.once_hash, hashOf(h.once));
    if (row.lasting_hash) {
      if (!sameHash(row.lasting_hash, lasting)) return knowsKey ? 'used' : 'unknown';
    } else {
      if (!knowsKey) return 'unknown';
      if (now >= row.once_until) return 'expired';
      const at = new Date(now).toISOString();
      if (this.sql.prepare('UPDATE machines SET lasting_hash = ?, joined_at = ? WHERE id = ? AND lasting_hash IS NULL').run(lasting, at, h.machine).changes !== 1) return 'used';
    }
    this.sql.prepare('UPDATE machines SET version = ? WHERE id = ?').run(h.version, h.machine);
    this.seen(h.machine, now);
    return this.get(h.machine) ?? 'unknown';
  }

  seen(id: string, now = Date.now()): void {
    this.sql.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(new Date(now).toISOString(), id);
  }

  change(id: string, patch: { name?: string; level?: MachineLevel }): void {
    if (patch.name !== undefined) this.sql.prepare('UPDATE machines SET name = ? WHERE id = ?').run(patch.name, id);
    if (patch.level !== undefined) this.sql.prepare('UPDATE machines SET level = ? WHERE id = ?').run(patch.level, id);
  }

  remove(id: string): void {
    this.sql.prepare('DELETE FROM machines WHERE id = ?').run(id);
  }

  /** Where helpers find this Quietus, in the order they try. */
  addresses(): string[] {
    const row = this.sql.prepare("SELECT value_json FROM settings WHERE key = 'machineAddresses'").get() as { value_json: string } | undefined;
    return row ? addressesShape.parse(JSON.parse(row.value_json)) : [];
  }

  setAddresses(list: string[]): void {
    this.sql.prepare("INSERT INTO settings (key, value_json) VALUES ('machineAddresses', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json").run(JSON.stringify(list));
  }
}
