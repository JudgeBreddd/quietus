/**
 * 0.3.0: who else reads this app's data. A script that opens the app's database file, or asks its database container,
 * breaks silently when the data moves. Read-only; it reports path and line number, never the line (it may hold a password).
 */
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { StackRecord } from '../../shared/types.js';

export interface OutsideHit {
  /** A file and its line, or a container. */
  where: string;
  /** What of the app it names. */
  names: string;
}

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.cache', '.stversions']);
/** Programs, units and settings; a note or a log that mentions the app does not read its data. */
const READS = /\.(sh|bash|py|js|mjs|cjs|ts|rb|pl|php|sql|service|timer|cron|ya?ml|toml|json|conf|cfg|ini|env)$|^(crontab.*|Makefile|\.env.*|[^.]+)$/i;
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 100_000;

export interface OutsideLook {
  hits: OutsideHit[];
  /** Folders or files that could not be read: the look is not complete, and says so. */
  unread: string[];
}

const under = (p: string, dir: string): boolean => {
  const rel = path.relative(dir, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** What to look for: each data folder and database container that the move changes, and the database files in them. */
export async function outsideLook(o: {
  stack: string;
  /** Host folders whose content moves. */
  folders: readonly string[];
  /** Names of the database files in them (`production.sqlite3`). */
  files: readonly string[];
  /** Containers that are replaced by another engine or version. */
  containers: readonly string[];
  stacks: readonly StackRecord[];
  scanDirs: readonly string[];
  /** The app's own stack folder: its compose file names all of this by right. */
  ownDir: string;
}): Promise<OutsideLook> {
  const out: OutsideLook = { hits: [], unread: [] };
  // A monitor or dashboard that sees the whole disk read-only finds the new folder as it found the old one. Whole disk:
  // the mount also covers the data of two other stacks; a read-only mount of one app's own folder still counts.
  const wholeDisk = (own: StackRecord, m: StackRecord['containers'][number]['mounts'][number]): boolean =>
    m.readOnly === true && o.stacks.filter((s) => s !== own && s.containers.some((c) => c.mounts.some((x) => x.source && x.source !== m.source && under(x.source, m.source)))).length >= 2;
  for (const s of o.stacks) {
    if (s.name === o.stack) continue;
    for (const c of s.containers) {
      for (const f of o.folders) if (c.mounts.some((m) => m.source && (under(m.source, f) || (under(f, m.source) && !wholeDisk(s, m))))) out.hits.push({ where: `container ${c.name} (${s.name})`, names: f });
    }
  }
  // A generic name (`app.db`) would hit half the disk: a file name counts only when it is telling, or with its folder.
  const generic = /^(app|data|database|db|main|sqlite|test)\.(db|db3|sqlite|sqlite3)$/i;
  const needles = [
    ...o.folders,
    ...o.files.flatMap((f) => (generic.test(f) ? o.folders.map((d) => `${path.basename(path.dirname(d))}/${path.basename(d)}/${f}`) : [f])),
    ...o.containers,
  ].filter((n) => n.length > 3);
  const word = (n: string): RegExp => new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
  const res = needles.map((n) => [n, word(n)] as const);
  let seen = 0;
  const visit = async (p: string): Promise<void> => {
    if (seen >= MAX_FILES) return;
    // The data itself, and the app's own compose file, are not outsiders.
    if (o.folders.some((f) => under(p, f)) || p === path.join(o.ownDir, 'docker-compose.yml') || p === path.join(o.ownDir, 'compose.yaml') || p === path.join(o.ownDir, '.env')) return;
    try {
      const st = await lstat(p);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        for (const e of await readdir(p)) if (!SKIP.has(e)) await visit(path.join(p, e));
        return;
      }
      if (!st.isFile() || st.size > MAX_BYTES || !READS.test(path.basename(p))) return;
      seen++;
      const text = await readFile(p, 'utf8');
      if (text.includes('\0')) return;
      for (const [n, re] of res) {
        if (!text.includes(n)) continue;
        const line = text.split('\n').findIndex((l) => re.test(l));
        if (line >= 0) {
          out.hits.push({ where: `${p}:${line + 1}`, names: n });
          return;
        }
      }
    } catch {
      out.unread.push(p);
    }
  };
  for (const d of o.scanDirs) await visit(path.resolve(d));
  if (seen >= MAX_FILES) out.unread.push(`more than ${MAX_FILES} files; the rest was not read`);
  return out;
}
