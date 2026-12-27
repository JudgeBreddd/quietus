/**
 * C04 data check (spec-phase-14 § Data check): what a restore is compared with. Postgres: the exact row count of
 * every table of the container's own database. A stack with no database: file count and total bytes of each writable
 * mount of a running container. Anything else, or a check that cannot run, is "not proven", never "equal".
 */
import type { StackRecord } from '../shared/types.js';
import { detectBackupDriver, writableMounts } from './backups.js';
import type { DockerApi } from './docker.js';

/** One number per thing counted: `<db>.<schema>.<table> rows`, `<service> <path> files` / `bytes`. */
export type DataSnapshot = Record<string, number>;
export type DataCheck = { data: DataSnapshot } | { notProven: string };

// query_to_xml runs one exact count(*) per table inside one statement (no function to create, nothing written).
const PG_COUNTS =
  "select n.nspname || '.' || c.relname, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text " +
  "from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' order by 1";
// ponytail: busybox and GNU both have find, stat -c %s and awk; a container without a shell is "not proven".
const MOUNT_COUNTS = `find "$1" -xdev -type f -exec stat -c %s {} + | awk '{n++; s+=$1} END {print n+0, s+0}'`;

export async function dataSnapshot(docker: Pick<DockerApi, 'execInContainer'>, stack: StackRecord): Promise<DataCheck> {
  const { driver, targetContainer: c } = detectBackupDriver(stack);
  const data: DataSnapshot = {};
  try {
    if (driver === 'postgres' && c) {
      const user = c.envHints.POSTGRES_USER || 'postgres';
      const db = c.envHints.POSTGRES_DB || user;
      const { stdout } = await docker.execInContainer(c.name, ['psql', '-U', user, '-d', db, '-XAt', '-F', '\t', '-c', PG_COUNTS], 300_000);
      for (const line of stdout.split('\n').filter(Boolean)) {
        const [table, n] = line.split('\t');
        if (!table || !/^\d+$/.test(n ?? '')) return { notProven: `psql gave a line that is not a table count: ${JSON.stringify(line.slice(0, 80))}` };
        data[`${db}.${table} rows`] = Number(n);
      }
      return Object.keys(data).length ? { data } : { notProven: `database ${db} has no tables to count` };
    }
    if (driver !== 'volume-tar' && driver !== 'none') return { notProven: `no data check for a ${driver} backup yet` };
    const mounts = writableMounts(stack).filter(({ c: x }) => x.state === 'running');
    if (!mounts.length) return { notProven: 'the stack has no database and no writable mount of a running container' };
    for (const { c: x, m } of mounts) {
      const { stdout } = await docker.execInContainer(x.name, ['sh', '-c', MOUNT_COUNTS, 'sh', m.destination], 300_000);
      const got = /^(\d+) (\d+)\s*$/.exec(stdout.trim());
      if (!got) return { notProven: `counting ${m.destination} of ${x.serviceName} gave ${JSON.stringify(stdout.trim().slice(0, 80))}` };
      data[`${x.serviceName} ${m.destination} files`] = Number(got[1]);
      data[`${x.serviceName} ${m.destination} bytes`] = Number(got[2]);
    }
    return { data };
  } catch (e) {
    return { notProven: `the data check could not run (${(e instanceof Error ? e.message : String(e)).slice(0, 200)})` };
  }
}

/**
 * Equal when every count is the same; the detail names up to five that differ (the tables, for Postgres). C04 review
 * P2-3: when only file counts differ (` files` / ` bytes`), equal is null, "not proven": an app that writes on boot
 * changes them after the restore, so a difference there proves nothing either way. Row counts that differ are false.
 */
export function compareData(before: DataSnapshot, after: DataSnapshot): { equal: boolean | null; detail: string } {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const diff = keys.filter((k) => before[k] !== after[k]);
  if (!diff.length) return { equal: true, detail: `${keys.length} counts equal` };
  const off = diff.map((k) => `${k} ${before[k] ?? 'none'} -> ${after[k] ?? 'none'}`);
  const detail = off.slice(0, 5).join('; ') + (off.length > 5 ? `; and ${off.length - 5} more` : '');
  return { equal: diff.every((k) => / (files|bytes)$/.test(k)) ? null : false, detail };
}
