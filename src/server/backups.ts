import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import readline from 'node:readline';
import { type BackupDriver, type BackupMount, type BackupRecord, type BackupSkipped, type BackupTarget, type ContainerRecord, FORGET_TRIES, type QuietusSettings, type StackRecord } from '../shared/types.js';
import type { QuietusDB } from './db.js';
import { isHiddenContainer, NestedMountError, nestedMountSh, type DockerApi } from './docker.js';
import { hostVisible, pathWithin, resolveHostPath } from './compose-args.js';
import { heldMessage } from '../shared/failed-update.js';
import { containerDbKind, dumpCommand, mysqlRestoreCommand, scanDump } from './rehearsal/mounts.js';
import { helperOwnerLabel } from './sandbox.js';

/** Shared with the protected guard (C05 round 3 P2-2); kept exported here for existing callers. */
export { hostVisible, pathWithin };

const execFileAsync = promisify(execFile);

export function detectBackupDriver(stack: StackRecord): { driver: BackupDriver; targetContainer: ContainerRecord | null } {
  if (stack.backupDriver !== 'auto') {
    const dbContainer = stack.containers.find((c) => /postgres|mysql|mariadb|db/i.test(c.image + ' ' + c.name)) ?? stack.containers[0] ?? null;
    return { driver: stack.backupDriver, targetContainer: dbContainer };
  }

  for (const c of stack.containers) {
    if (/postgres|pgvector|vectorchord/i.test(c.image)) {
      return { driver: 'postgres', targetContainer: c };
    }
  }
  for (const c of stack.containers) {
    if (/mysql|mariadb/i.test(c.image)) {
      return { driver: 'mysql', targetContainer: c };
    }
  }
  // R07: any writable folder mount makes a folder backup, which saves every such mount (not only one named data/config).
  const first = writableMounts(stack)[0];
  if (first) return { driver: 'volume-tar', targetContainer: first.c };
  return { driver: 'none', targetContainer: null };
}

/**
 * R07: the stack's writable bind and volume mounts (hidden helper containers left out), one per folder or volume,
 * ordered by service then destination, so the same stack gives the same list whatever order Docker listed it in.
 */
export function writableMounts(stack: StackRecord, dupes?: BackupSkipped[]): Array<{ c: ContainerRecord; m: ContainerRecord['mounts'][number] }> {
  const seen = new Map<string, string>();
  return stack.containers
    .filter((c) => !isHiddenContainer(c.name, c.labels))
    .flatMap((c) => c.mounts.filter((m) => (m.type === 'bind' || m.type === 'volume') && !m.readOnly && m.source).map((m) => ({ c, m })))
    .sort((a, b) => a.c.serviceName.localeCompare(b.c.serviceName) || a.m.destination.localeCompare(b.m.destination) || a.c.name.localeCompare(b.c.name))
    .filter(({ c, m }) => {
      const key = m.type === 'volume' ? `volume:${m.name ?? m.source}` : `bind:${normPath(m.source)}`;
      const first = seen.get(key);
      if (first !== undefined) {
        // P3-1: the second mount of one folder is saved once, through the first; the record names it.
        dupes?.push({ service: c.serviceName, destination: m.destination, source: m.source, bytes: null, reason: `same folder as ${first}` });
        return false;
      }
      seen.set(key, `${c.serviceName} ${m.destination}`);
      return true;
    });
}

/** The skipped list as one work-log line. */
function skippedLines(skipped: BackupSkipped[]): string {
  return skipped.length ? `Not saved: ${skipped.map((s) => `${s.destination} of ${s.service} (${s.bytes === null ? '' : `${fmtBytes(s.bytes)}, `}${s.reason})`).join(', ')}` : '';
}

/** A database engine as a skip reason names it: its kind, or its image when the kind has no name of its own. */
const engineName = (c: ContainerRecord) => {
  const kind = containerDbKind(c);
  return kind && kind !== 'other-db' ? kind : c.image;
};

const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60_000;
/** More restore points or snapshots than this for one stack raises the Overview's alert (the keep count is 3). */
export const PILE_UP_LIMIT = 5;
/** ponytail: a fixed 5 min per mount measure; a folder du cannot sum in that time is refused while a limit is set. */
const MEASURE_TIMEOUT_MS = 5 * 60_000;
const MANIFEST = 'manifest.json';
/** The Settings field's label, as the refusal names it. */
export const MOUNT_LIMIT_SETTING = 'Largest folder to back up (GB)';

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export class BackupManager {
  private scheduleTimer: NodeJS.Timeout | null = null;
  private scheduleRunning = false;
  /** The clock of the daily gone-check below; a test sets it. */
  now: () => number = Date.now;
  /** Backup id -> when its gave-up snapshot was last looked for (R07 round 4 P3-3: at most once a day per record). */
  private readonly goneCheckedAt = new Map<string, number>();
  private readonly sweptAt = new Map<string, number>(); // stack -> when forgetUnlisted last looked
  private readonly snapshotCounts = new Map<string, number>(); // stack -> its Restic snapshots at that look

  constructor(
    private readonly db: QuietusDB,
    private readonly docker: DockerApi,
    private readonly backupsDir: string,
  ) {}

  startScheduler(onChanged?: () => void): void {
    // Check every 15 minutes for any stack with a scheduled backup due
    this.scheduleTimer = setInterval(() => {
      void this.runDueScheduledBackups(onChanged);
    }, 15 * 60_000);
  }

  stopScheduler(): void {
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
  }

  async runDueScheduledBackups(onChanged?: () => void): Promise<number> {
    if (this.scheduleRunning) return 0;
    this.scheduleRunning = true;
    let ran = 0;
    try {
      const now = new Date(this.now());
      const nowMs = now.getTime();
      for (const stack of this.db.listStacks()) {
        if (!stack.backupSchedule || stack.backupSchedule === 'off') continue;
        if (stack.hold) continue; // a held stack is not backed up (or pruned) until an operator clears the hold
        if (stack.containers.length === 0) continue;
        const lastMs = stack.lastScheduledBackupAt ? Date.parse(stack.lastScheduledBackupAt) : 0;
        const hoursSince = lastMs > 0 ? (nowMs - lastMs) / 3600_000 : Infinity;

        let due = false;
        if (stack.backupSchedule === 'every-12h') {
          due = hoursSince >= 12;
        } else if (stack.backupSchedule === 'daily-03') {
          due = now.getHours() === 3 && hoursSince >= 20;
        } else if (stack.backupSchedule === 'weekly-sun-03') {
          due = now.getDay() === 0 && now.getHours() === 3 && hoursSince >= 24 * 6;
        }
        // A stack Sablier puts to sleep: asleep, it is skipped quietly (a dump needs it running); awake and a
        // whole period behind, it is backed up on this tick whatever the hour.
        const sleeper = stack.containers.filter((c) => c.labels['sablier.enable'] === 'true');
        if (sleeper.length) {
          if (sleeper.some((c) => c.state !== 'running')) continue;
          const periodHours = stack.backupSchedule === 'every-12h' ? 12 : stack.backupSchedule === 'daily-03' ? 24 : 24 * 7;
          due ||= hoursSince >= periodHours;
        }
        if (!due) continue;
        // U02: said once a day; the schedule itself is untouched, so the first due backup runs once acting is on.
        if (this.db.getSettings().watchOnly) {
          this.db.wouldHave(stack.name, `made the scheduled backup of ${stack.name}`, null, 20);
          continue;
        }

        try {
          const rec = await this.createBackup(stack, `scheduled-${stack.containers[0]?.currentTag ?? 'latest'}`);
          if (rec) {
            await this.pruneRetention(stack);
            this.db.updateStack(stack.name, { lastScheduledBackupAt: now.toISOString() });
            ran += 1;
          }
        } catch (err) {
          this.db.addWorkLog({
            queueId: null,
            stackName: stack.name,
            actor: 'quietus',
            provider: null,
            outcome: 'error',
            summary: `Scheduled backup failed for ${stack.name}`,
            details: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (ran > 0 && onChanged) onChanged();
    } finally {
      this.scheduleRunning = false;
    }
    return ran;
  }

  async createBackup(stack: StackRecord, fromTag: string): Promise<BackupRecord | null> {
    const settings = this.db.getSettings();
    const { driver, targetContainer } = detectBackupDriver(stack);
    if (driver === 'none') return null;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeTag = fromTag.replace(/[^a-zA-Z0-9._-]/g, '_');
    const dir = path.join(this.backupsDir, stack.name, `${stamp}-${safeTag}`);
    // Review P3-3: a dump holds every row and an archive every file, so only the user Quietus runs as reads them.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    let artifactPath = dir;
    let sizeBytes = 0;
    let finalLocation = dir;
    let target: BackupTarget | undefined = targetContainer && driver !== 'custom' ? { service: targetContainer.serviceName, container: targetContainer.name } : undefined;
    let mounts: BackupMount[] | undefined;
    const notes: string[] = [];
    const skipped: BackupSkipped[] = [];
    let foldersBytes = 0; // a database backup's folders, before compression (review P2-4)

    try {
      if (driver === 'custom' && stack.customBackupCmd) {
        await execFileAsync('sh', ['-c', stack.customBackupCmd], {
          env: { ...process.env, QUIETUS_STACK: stack.name, QUIETUS_BACKUP_DIR: dir, QUIETUS_FROM_TAG: fromTag },
          timeout: 300_000,
        });
      } else if ((driver === 'postgres' || driver === 'mysql') && targetContainer) {
        // R17: every dump streams through zstd into its file, then is read back; one that cannot be is not a backup.
        const dump = await this.dumpDatabase(driver, targetContainer, dir, restoreTimeoutMs(settings));
        // R33: the stack's other writable folders are saved beside the dump (the same measure, limit and skip tags as a
        // folder backup), so a rollback puts back what the new version wrote outside the database.
        const others = { ...stack, containers: stack.containers.filter((c) => c.name !== targetContainer.name) };
        // Review P1-1: every other database engine of the stack (the engine list the rehearsal uses) keeps its files too.
        const engines = others.containers.filter((c) => containerDbKind(c));
        const saved = await this.archiveMounts(others, dir, settings, skipped, notes, { dumped: targetContainer, engines });
        if (saved.length) mounts = saved;
        foldersBytes = saved.reduce((n, m) => n + (m.bytes ?? 0), 0);
        artifactPath = path.join(dir, MANIFEST);
        fs.writeFileSync(artifactPath, JSON.stringify({ stack: stack.name, fromTag, dump, mounts, skipped }, null, 2));
      } else if (driver === 'sqlite' || driver === 'volume-tar') {
        target = undefined;
        mounts = await this.archiveMounts(stack, dir, settings, skipped, notes);
        if (!mounts.length) {
          fs.rmSync(dir, { recursive: true, force: true });
          this.db.addWorkLog({
            queueId: null,
            stackName: stack.name,
            actor: 'quietus',
            provider: null,
            outcome: 'info',
            summary: `No backup taken before leaving ${fromTag}: no folder of ${stack.name} is to be saved`,
            details: [skippedLines(skipped), ...notes].filter(Boolean).join('\n') || null,
          });
          return null;
        }
        artifactPath = path.join(dir, MANIFEST);
        fs.writeFileSync(artifactPath, JSON.stringify({ stack: stack.name, fromTag, mounts, skipped }, null, 2));
      } else {
        throw new Error(`No target container available for ${driver} backup on stack ${stack.name}`);
      }

      // Review P3-3: the dump, the archives and the manifest are the owner's alone (the folder is already 0700).
      if (path.basename(artifactPath) === MANIFEST) for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o600);
      sizeBytes = path.basename(artifactPath) === MANIFEST ? computeSize(dir) : computeSize(artifactPath);
      const minExpectedBytes = /\.(tar\.zst|tar\.gz)$/.test(artifactPath) ? 32 : 1;
      if (sizeBytes < minExpectedBytes) {
        throw new Error(`Backup archive is empty (${sizeBytes} bytes) for stack ${stack.name}`);
      }

      finalLocation = artifactPath;
      if (settings.backupBackend === 'restic') {
        finalLocation = await this.pushToRestic(settings, stack.name, dir);
        // Staging directory is now stored in Restic; remove local staging copy
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }

    const record: BackupRecord = {
      id: crypto.randomUUID(),
      stackName: stack.name,
      driver,
      backend: settings.backupBackend,
      fromTag,
      location: finalLocation,
      sizeBytes,
      createdAt: new Date().toISOString(),
      // R17: the content was read back (dumps: dumpDatabase; folder archives: listed in archiveMounts). A custom command's output is not.
      verified: driver !== 'custom',
      ...(target ? { target } : {}),
      ...(mounts ? { mounts } : {}),
      ...(skipped.length ? { skipped } : {}),
    };

    this.db.addBackup(record);
    this.db.addWorkLog({
      queueId: null,
      stackName: stack.name,
      actor: 'quietus',
      provider: null,
      outcome: 'info',
      summary: `Created ${driver} backup (${settings.backupBackend}) before leaving ${fromTag}`,
      details:
        `Location: ${finalLocation} (${sizeBytes} bytes)` +
        (mounts ? `\nSaved: ${mounts.map((m) => `${m.service} ${m.destination}${m.empty ? ' (empty folder)' : ''}`).join(', ')}` : '') +
        (skipped.length ? `\n${skippedLines(skipped)}` : '') +
        notes.map((n) => `\n${n}`).join(''),
      ...(record.verified ? { tally: 'backup-verified' as const } : {}),
    });
    // Review P2-4: said once per stack, the first time its database backup holds folders, because every later backup
    // (scheduled ones too) is that much larger and nothing else would say why the backups folder grows.
    if (target && mounts?.length && this.db.firstTime(`r33FoldersNoted:${stack.name}`)) {
      this.db.addWorkLog({
        queueId: null,
        stackName: stack.name,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `Backups of ${stack.name} now also hold its folders: ${mounts.map((m) => `${m.destination} of ${m.service}`).join(', ')} (${fmtBytes(foldersBytes)} before compression)`,
        details:
          `Every backup of ${stack.name}, scheduled ones too, now holds these folders beside the database dump, so each one takes that much more room ` +
          `(less after compression) for as long as it is kept. To leave a folder out, tag the stack backup:skip=<the folder's path or the volume's name>; ` +
          `a rollback then leaves that folder as it is. This is said once per stack.`,
      });
    }
    return record;
  }

  /**
   * R07 P2-4: once per database, at boot, the work log says that folder backups now save every writable folder, what
   * the limit is and how to leave one out. Nothing is measured here; a stack over the limit learns it at its next backup.
   */
  noteEveryMountOnce(): void {
    if (!this.db.firstTime('r07EveryMountNoted')) return;
    // Round 3 P3-3: a fresh install (no backup yet) never had the old one-folder backup, so there is nothing to tell.
    if (this.db.listBackups().length === 0) return;
    const maxGb = Number(this.db.getSettings().backupMountMaxGb ?? 20);
    this.db.addWorkLog({
      queueId: null,
      stackName: 'Quietus', // not one stack: the whole install
      actor: 'quietus',
      provider: null,
      outcome: 'info',
      summary: 'Folder backups now save every writable folder and volume of a stack',
      details:
        `Before this version only one folder was saved. Now each one is measured first, and a folder larger than "${MOUNT_LIMIT_SETTING}" ` +
        `(${Number.isFinite(maxGb) && maxGb > 0 ? `now ${maxGb} GB` : 'now 0, no limit'}; Settings → Backups & Retention) refuses the backup, and with it the update. ` +
        `To leave a folder out, tag its stack backup:skip=<the folder's path or the volume's name>; a refusal names the folder.`,
    });
  }

  /** Free bytes where backups are written (R07: checked before anything is copied). Tests replace it. */
  freeBytes: (dir: string) => number = (dir) => {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  };

  /** U09: is there room for `need` bytes where backups are written? The folder may not exist before the first backup. */
  hasRoom(need: number): boolean {
    let dir = path.resolve(this.backupsDir);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return this.freeBytes(dir) >= need;
  }

  /**
   * R07: saves every writable folder mount of the stack, one zstd tar each, into `dir`. First every mount is measured
   * (read-only, with a time limit), then archived through the same reader (DockerClient.mountReader), so a mount the app
   * nests below another is neither counted nor copied with it. A mount over Settings' size limit, or one that could not
   * be measured while a limit is set, refuses the backup before anything is copied unless the stack is tagged
   * `backup:skip=<path or volume name>`; so does too little free space. Tagged mounts (not measured), mounts that are
   * not folders and a second mount of the same folder go into `skipped`; what the work log should say goes into `notes`.
   *
   * R33: with `database` (`dumped`: the container whose dump is the backup; `stack` is then the stack without it) nothing
   * about a folder refuses the backup: a folder that would (over the limit, not measurable, another filesystem inside it,
   * too little free space, a copy that fails) is left out, its partial archive removed, and listed in `skipped` with the
   * reason, so the update still runs on the dump and a rollback's alert names the folder as not restored.
   * Two kinds of folder are never archived, compared by resolved path (so a symlinked name for the same folder counts):
   * one the dumped container mounts too (the same folder, one inside it or above it: the dump holds it), and one that
   * belongs to another database engine of the stack (`engines`: a file copy of a running database is not a backup of
   * it, and a rollback that put such a copy back would damage it; a rollback leaves those folders as they are).
   */
  private async archiveMounts(
    stack: StackRecord,
    dir: string,
    settings: QuietusSettings,
    skipped: BackupSkipped[],
    notes: string[],
    database?: { dumped: ContainerRecord; engines: ContainerRecord[] },
  ): Promise<BackupMount[]> {
    const maxGb = Number(settings.backupMountMaxGb ?? 20);
    const limit = Number.isFinite(maxGb) && maxGb > 0 ? maxGb * GB : Infinity;
    const skipTags = [...new Set(stack.tags.flatMap((t) => /^backup:skip=(.+)$/.exec(t)?.slice(1) ?? []))];
    const usedTags = new Set<string>();
    // A tag names the folder's path in the container or on the host, or (P3-2) a named volume by its name.
    const tagged = (m: ContainerRecord['mounts'][number]) => {
      const hits = skipTags.filter((t) => normPath(t) === normPath(m.destination) || normPath(t) === normPath(m.source) || (m.type === 'volume' && t === m.name));
      for (const t of hits) usedTags.add(t);
      return hits.length > 0;
    };
    const toCopy: Array<{ c: ContainerRecord; m: ContainerRecord['mounts'][number]; bytes: number | null; empty: boolean | null }> = [];
    const over: string[] = [];
    const nestedFs: string[] = [];
    const dupes: BackupSkipped[] = [];
    // Review P2-5: both sides resolved through the one host-path resolver (the raw path where it does not resolve).
    const self = database ? await this.docker.selfView().catch(() => null) : null;
    const real = (p: string) => resolveHostPath(p, self).path;
    // Quietus's own backups folder is never saved into a backup (it grows with every backup, and restoring it would
    // undo the record of the restore). A stack that mounts it, Quietus itself included, skips it.
    const ownBackups = resolveHostPath(this.backupsDir, database ? self : await this.docker.selfView().catch(() => null)).path;
    /** The mount of `c` this folder is or lies inside, or (`above`) the one it holds; undefined when they share nothing. */
    const shares = (m: ContainerRecord['mounts'][number], c: ContainerRecord) => {
      const src = real(m.source);
      const own = c.mounts.find((d) => d.source && pathWithin(src, real(d.source)));
      const held = own ? undefined : c.mounts.find((d) => d.source && pathWithin(real(d.source), src));
      return own ? { mount: own, above: false } : held ? { mount: held, above: true } : undefined;
    };
    for (const { c, m } of writableMounts(stack, dupes)) {
      const where = { service: c.serviceName, destination: m.destination, source: m.source };
      const label = `${c.serviceName} ${m.destination} (${m.type === 'volume' ? `volume ${m.name ?? m.source}` : m.source})`;
      if (tagged(m)) {
        skipped.push({ ...where, bytes: null, reason: 'tagged skip, size not measured' });
        continue;
      }
      if (pathWithin(real(m.source), ownBackups)) {
        skipped.push({ ...where, bytes: null, reason: "Quietus's own backups folder" });
        continue;
      }
      const dumped = database && shares(m, database.dumped);
      if (dumped) {
        // Second review P3-2: a folder above the database's holds other files too, and those are in no dump.
        const reason = dumped.above
          ? `holds the database's folder (${dumped.mount.destination} of ${database.dumped.serviceName}), so it was not saved; left as it is by a rollback`
          : "the database's own files, saved as its dump";
        skipped.push({ ...where, bytes: null, reason });
        continue;
      }
      // Review P1-1: every mount of another database engine, and any folder one of them mounts too.
      const engine = database?.engines.find((e) => e.name === c.name || shares(m, e));
      if (engine) {
        const held = engine.name === c.name ? undefined : shares(m, engine);
        const reason = held?.above
          ? `holds a running database's folder (${held.mount.destination} of ${engine.serviceName}, ${engineName(engine)}), so it was not saved; left as it is by a rollback`
          : `a running database's files (${engineName(engine)}), which a file copy cannot save; left as they are by a rollback`;
        skipped.push({ ...where, bytes: null, reason });
        continue;
      }
      // What refuses a folder backup (`text`) leaves the folder out of a database stack's backup (`reason`).
      const refuse = (list: string[], text: string, bytes: number | null, reason: string) => void (database ? skipped.push({ ...where, bytes, reason }) : list.push(text));
      let size: Awaited<ReturnType<DockerApi['measureMount']>>;
      let why = `could not be measured within ${MEASURE_TIMEOUT_MS / 60_000} min`;
      try {
        size = await this.docker.measureMount(m, MEASURE_TIMEOUT_MS);
      } catch (err) {
        size = null;
        why = `could not be measured (${err instanceof Error ? err.message : String(err)})`;
      }
      if (!size) {
        // P2-1: with no limit an unmeasured folder is still copied; with one, it is refused for what went wrong.
        if (limit === Infinity) {
          notes.push(`${label}: its size ${why}; copied without a size, and the free-space check did not count it`);
          toCopy.push({ c, m, bytes: null, empty: null });
        } else {
          refuse(over, `${label}: its size ${why}, and with a limit set a folder that cannot be measured is not copied`, null, `its size ${why}`);
        }
        continue;
      }
      if (size.nested) {
        // R07 round 3 P1-1: never a silent partial archive (du -x and tar --one-file-system stop at the inner mount).
        refuse(nestedFs, nestedReason(c.serviceName, m, size.nested), null, `holds another filesystem at ${normPath(`${m.destination}${size.nested}`)}`);
        continue;
      }
      if (size.kind !== 'dir') {
        skipped.push({ ...where, bytes: size.bytes, reason: size.kind === 'file' ? 'a single file, not a folder' : 'not a folder' });
        continue;
      }
      if (size.bytes > limit) {
        refuse(over, `${label} holds ${fmtBytes(size.bytes)}, over the limit of ${maxGb} GB`, size.bytes, `holds ${fmtBytes(size.bytes)}, over the limit of ${maxGb} GB`);
        continue;
      }
      toCopy.push({ c, m, bytes: size.bytes, empty: size.empty });
    }
    skipped.push(...dupes);
    const unmatched = skipTags.filter((t) => !usedTags.has(t));
    if (unmatched.length) notes.push(`${unmatched.map((t) => `backup:skip=${t}`).join(', ')} matches no writable folder or volume of ${stack.name}, so it skips nothing`);
    if (nestedFs.length) throw new Error(`Backup of ${stack.name} refused before anything was copied: ${nestedFs.join('; ')}.`);
    if (over.length) {
      throw new Error(
        `Backup of ${stack.name} refused before anything was copied: ${over.join('; ')}. ` +
          `Two ways out: tag the stack backup:skip=<the folder's path or the volume's name; a tag holds 64 characters, so a path over 52 is tagged by its container path or its volume's name> (that folder is then not saved, and a rollback does not restore it), ` +
          `or raise "${MOUNT_LIMIT_SETTING}" in Settings → Backups & Retention (0 = no limit, which also copies a folder that cannot be measured).`,
      );
    }
    if (database && !toCopy.length) return []; // the dump alone, as before R33: no folder, so no free-space rule of theirs
    // ponytail: the free-space check counts this backup only. Parallel updates of other stacks, and a Restic repository
    // on another disk (its own growth after the push), are not counted; see the README's free-space note.
    const need = toCopy.reduce((n, x) => n + (x.bytes ?? 0), 0);
    const margin = Math.max(need * 0.1, 256 * 1024 * 1024);
    const free = this.freeBytes(dir);
    if (free < need + margin) {
      if (database) {
        // Review P2-2: the dump is already on disk (so this free space is what is left after it) and stays the backup.
        const reason = `${fmtBytes(free)} free where backups are written, less than the ${fmtBytes(need)} of the folders to save plus a margin of ${fmtBytes(margin)}`;
        skipped.push(...toCopy.map(({ c, m, bytes }) => ({ service: c.serviceName, destination: m.destination, source: m.source, bytes, reason })));
        return [];
      }
      throw new Error(
        `Backup of ${stack.name} refused before anything was copied: ${fmtBytes(free)} free where backups are written, ` +
          `but the folders to save hold ${fmtBytes(need)} and ${fmtBytes(margin)} is kept as a margin.`,
      );
    }
    const out: BackupMount[] = [];
    let left = need;
    /** Why this folder is not in a database stack's backup (review P2-2); a folder backup refuses with the Error instead. */
    class LeftOut extends Error {}
    for (const [i, { c, m, bytes, empty }] of toCopy.entries()) {
      const file = `${c.serviceName}__${m.destination.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'root'}.tar.zst`;
      const archive = path.join(dir, file);
      // Before the try: its cleanup removes `archive`, which here is another folder's finished one.
      const sameName = out.some((o) => o.file === file);
      try {
        if (sameName) throw new LeftOut(`would share the archive name ${file} with another folder`, { cause: new Error(`Two folders of ${stack.name} would share the archive name ${file}`) });
        // P3-1: the disk is shared; between archives the free space is checked again against what is left plus the margin.
        if (i > 0) {
          const nowFree = this.freeBytes(dir);
          if (nowFree < left + margin) {
            throw new LeftOut(`${fmtBytes(nowFree)} free where backups are written, less than the ${fmtBytes(left)} of the folders still to save plus a margin of ${fmtBytes(margin)}`, {
              cause: new Error(
                `Backup of ${stack.name} stopped after ${out.length} of ${toCopy.length} folders: ${fmtBytes(nowFree)} free where backups are written, ` +
                  `but the folders still to save hold ${fmtBytes(left)} and ${fmtBytes(margin)} is kept as a margin.`,
              ),
            });
          }
        }
        try {
          const live = (await this.docker.archiveMount(m, archive)) ?? [];
          if (live.length) notes.push(`SQLite databases in ${c.serviceName} ${m.destination} copied as plain files, not as a snapshot (locked, or too little free space): ${live.join(', ')}. If the app was writing, that copy may not open.`);
        } catch (err) {
          // R07 round 4 P2: a filesystem mounted below the folder after the measure; the archive script refused it.
          if (err instanceof NestedMountError) {
            throw new LeftOut(`holds another filesystem at ${normPath(`${m.destination}${err.nested}`)}`, {
              cause: new Error(`Backup of ${stack.name} stopped after ${out.length} of ${toCopy.length} folders: ${nestedReason(c.serviceName, m, err.nested)}.`),
            });
          }
          throw err;
        }
        // An archive without entries is a failed copy. One that holds only the folder's own entry is an empty folder,
        // and passes only when the measure of the mount itself found it empty (or it was not measured).
        const entries = (await execFileAsync('tar', ['--zstd', '-tf', archive], { maxBuffer: LISTING_MAX, timeout: 300_000 })).stdout.split('\n').filter(Boolean);
        if (!entries.length) throw new Error(`The archive of ${c.serviceName} ${m.destination} has no entries; the copy failed`);
        const inner = entries.some((e) => e.split('/').slice(1).filter(Boolean).length > 0);
        if (!inner && empty === false) throw new Error(`The archive of ${c.serviceName} ${m.destination} is empty, but the folder holds files; the copy failed`);
        out.push({ service: c.serviceName, container: c.name, destination: m.destination, source: m.source, file, bytes, ...(inner ? {} : { empty: true }) });
      } catch (err) {
        // A folder backup stops here with the error it always gave (the caller removes the whole backup folder).
        if (!database) throw err instanceof LeftOut ? err.cause : err;
        // Review P2-2: a database stack keeps its dump and the folders already saved; this one is named and its partial archive goes.
        if (!sameName) fs.rmSync(archive, { force: true });
        skipped.push({
          service: c.serviceName,
          destination: m.destination,
          source: m.source,
          bytes,
          reason: err instanceof LeftOut ? err.message : `could not be copied (${(err instanceof Error ? err.message : String(err)).trim()})`,
        });
      }
      left -= bytes ?? 0;
    }
    return out;
  }

  /**
   * Restores exactly this backup or throws; a failure is written to the work log as well (R05). `leaveStopped` names a
   * service not to start again afterwards (a rollback recreates it on the old image itself). `leaveRefused` (a rollback):
   * a folder of a database backup that the folder check refuses is left as it is instead of failing the restore; the
   * dump and the other folders are restored. Returns those folders, each with why (empty when all was restored; the
   * `void` in the type is for test doubles that override this and return nothing).
   */
  async restoreBackup(stack: StackRecord, backupId: string, opts: { leaveStopped?: string; leaveRefused?: boolean } = {}): Promise<string[] | void> {
    const backup = this.db.listBackups(stack.name).find((b) => b.id === backupId);
    if (!backup) throw new Error(`Backup ${backupId} not found for stack ${stack.name}`);
    try {
      return await this.restoreExactly(stack, backup, opts.leaveStopped ?? null, opts.leaveRefused ?? false);
    } catch (err) {
      this.db.addWorkLog({
        queueId: null,
        stackName: stack.name,
        actor: 'quietus',
        provider: null,
        outcome: 'error',
        summary: `Restore of backup ${backup.id.slice(0, 8)} (${backup.fromTag}) FAILED`,
        details: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * The one restore procedure (R05), the same for every driver: load the artifact, stop the stack's containers (from a
   * fresh list, not the stored scan), empty the target, load the backup, verify, then start what was stopped. A failure
   * after the stop or once the load began leaves everything stopped, names it and holds the stack, so nothing (an
   * update, the agent, a start button) runs on half-restored data, whoever called the restore.
   */
  private async restoreExactly(stack: StackRecord, backup: BackupRecord, leaveStopped: string | null, leaveRefused: boolean): Promise<string[]> {
    const hold = this.db.getStack(stack.name)?.hold;
    if (hold) throw new Error(`${heldMessage(stack.name, hold)} Clear the hold first, then restore.`);
    const custom = backup.driver === 'custom';
    const timeoutMs = restoreTimeoutMs(this.db.getSettings());
    if (custom && !stack.customRestoreCmd) throw new Error(`${stack.name} has no custom restore command for its custom backup`);
    let localArtifactPath = backup.location;
    let resticTempDir: string | null = null;
    let rootReaders: string[] = [];
    const leftAsIs: string[] = []; // leaveRefused: folders the check refused, each with why
    let policyNote = '';

    try {
      if (!custom && (backup.backend === 'restic' || backup.location.startsWith('restic://'))) {
        const snap = resticSnapshot(backup.location);
        if (!snap) {
          throw new Error(
            `Backup ${backup.id.slice(0, 8)} was stored before Quietus kept Restic snapshot IDs, so it cannot tell which snapshot it is. ` +
              `Restore it by hand with restic (tag quietus:${stack.name}).`,
          );
        }
        const env = { ...process.env, RESTIC_REPOSITORY: snap.repo };
        resticTempDir = path.join(this.backupsDir, `.restore-${crypto.randomUUID().slice(0, 8)}`);
        fs.mkdirSync(resticTempDir, { recursive: true });
        await execFileAsync('restic', ['restore', snap.id, '--target', resticTempDir], { env, timeout: 300_000 });
        // A database backup from before R17 is one dump file without a manifest.
        const found = findNamed(resticTempDir, MANIFEST) ?? (backup.mounts ? null : findFirstArtifact(resticTempDir));
        if (!found) throw new Error(`Restic restore for ${stack.name} produced no backup artifact`);
        localArtifactPath = found;
      }

      if (!custom && !fs.existsSync(localArtifactPath)) {
        throw new Error(`Backup artifact not found at ${localArtifactPath}`);
      }

      // 1. What runs now, read fresh: a container started since the last scan is stopped too. The full list (every
      // stack, running or not) is what the folder check compares neighbours against.
      // Hidden containers (dev space, sandboxes, rehearsals, helpers) count as neighbours but are never this stack's.
      const all = await this.docker.listContainers({ includeHidden: true });
      const fresh = all.filter((c) => c.stackName === stack.name && !isHiddenContainer(c.name, c.labels));
      const isDb = backup.driver === 'postgres' || backup.driver === 'mysql';
      const isFolder = backup.driver === 'volume-tar' || backup.driver === 'sqlite';
      const recorded = backup.target;
      const containerFor = (r: { service: string; container: string }) => fresh.find((c) => c.serviceName === r.service) ?? fresh.find((c) => c.name === r.container) ?? null;
      const noContainer = () => new Error(`No container of ${stack.name} to restore the ${backup.driver} backup into`);
      const target = isDb ? (recorded ? containerFor(recorded) : detectBackupDriver({ ...stack, containers: fresh }).targetContainer) : null;
      // R05: "Restored" is never written when nothing was restored.
      if (!custom && !isDb && !isFolder) throw new Error(`A ${backup.driver} backup of ${stack.name} cannot be restored`);
      // R07: a record lists every folder it saved; one from before R07 names its one folder in `target`.
      // R33: a database backup lists the folders it saved beside the dump the same way.
      const entries: Array<BackupTarget & { destination: string; file: string | null }> =
        (isFolder || isDb) && backup.mounts
          ? backup.mounts.map((m) => ({ ...m }))
          : isFolder && recorded?.destination
            ? [{ ...recorded, destination: recorded.destination, file: null }]
            : [];
      if (isFolder && !entries.length) {
        throw new Error(
          `Backup ${backup.id.slice(0, 8)} was taken before Quietus recorded which folder it came from, so it will not empty a folder for it. ` +
            `Restore it by hand from ${backup.location}.`,
        );
      }
      if (isDb && !target) throw noContainer();
      if (isDb && target!.state !== 'running') throw new Error(`${target!.name} is ${target!.state}, so the database cannot be loaded into it`);
      // Review P1-1, P2-5: a folder any database container of this stack mounts now (the one the dump goes into, and every
      // other engine by its image) is never emptied, whatever the backup saved when it was taken.
      const dbNames = new Set(isDb ? fresh.filter((c) => c.name === target!.name || containerDbKind(c)).map((c) => c.name) : []);
      // Every folder is checked before anything is stopped.
      const folders: Array<{ artifact: string; label: string; folder: ReturnType<BackupManager['restoreFolder']> }> = [];
      for (const e of entries) {
        try {
          const c = containerFor(e);
          if (!c) throw noContainer();
          const artifact = e.file === null ? localArtifactPath : path.join(path.dirname(localArtifactPath), e.file);
          if (!fs.existsSync(artifact)) throw new Error(`Backup artifact not found at ${artifact}`);
          const folder = this.restoreFolder(c, e, all, stack.name, backup.location, timeoutMs, dbNames);
          await folder.check();
          folders.push({ artifact, label: `${e.service} ${e.destination}`, folder });
        } catch (err) {
          // R33: a rollback of a database stack still loads the dump (all a backup held before R33); the folder stays as it is.
          if (!(isDb && leaveRefused)) throw err;
          leftAsIs.push(`${e.destination} of ${e.service} (${err instanceof Error ? err.message : String(err)})`);
        }
      }
      rootReaders = [...new Set(folders.flatMap((f) => f.folder.rootReaders))];

      // 2. Stop. The database itself stays up to take the dump; everything else that runs is stopped.
      // P2-2: the stack is held BEFORE the first stop, so a Quietus crash or kill from here on leaves it held (nothing
      // automatic starts or updates it, the boot sweep does not queue it); only a restore that loaded and verified
      // clears it. P2-3: each stopped container's restart policy is kept in the hold and set to `no` first, so a Docker
      // restart does not start it on half-restored data either.
      const stopped: string[] = [];
      const policies: Record<string, string> = {};
      const since = new Date().toISOString();
      const what = `restore of backup ${backup.id.slice(0, 8)} (${backup.fromTag})`;
      let reason = `${what} in progress since ${since}; if this hold is still here, Quietus stopped mid-restore: check the stack by hand before clearing it`;
      const writeHold = () => this.db.setStackHold(stack.name, { reason, since, restartPolicies: { ...policies } });
      const readers = () => (rootReaders.length ? ` Left running, read-only above the folder (they may have seen it half restored): ${rootReaders.join(', ')}.` : '');
      writeHold(); // a hold that cannot be written stops the restore here, before anything is touched
      let loadStarted = false;
      const loaded: string[] = []; // P3-5: folders restored and verified so far, named if a later one fails
      let dumpStarted = false; // review P3-1: a failure says which half of a database backup was applied
      try {
        // Every container of the stack is pinned before the first stop, running or not: one already stopped with
        // `restart: always` would otherwise be started by a Docker restart on half-restored data.
        for (const c of fresh) {
          if (isDb && c.name === target!.name) continue;
          await pinRestartPolicy(this.docker, c.name, policies, writeHold);
        }
        for (const c of fresh) {
          if (c.state !== 'running' && c.state !== 'restarting') continue;
          if (isDb && c.name === target!.name) continue;
          await this.docker.containerLifecycle(c.name, 'stop');
          stopped.push(c.name);
        }
        // 3-5. Empty, load and verify.
        loadStarted = true;
        if (custom) {
          await execFileAsync('sh', ['-c', stack.customRestoreCmd!], {
            env: { ...process.env, QUIETUS_STACK: stack.name, QUIETUS_BACKUP_PATH: backup.location },
            timeout: timeoutMs,
          });
        } else {
          for (const f of folders) {
            await f.folder.load(f.artifact);
            loaded.push(f.label);
          }
        }
        if (isDb) {
          dumpStarted = true;
          try {
            await this.loadDatabase(backup.driver, target!, localArtifactPath, timeoutMs);
          } catch (err) {
            // A failed or timed-out load: stop the database so a psql/mysql still running in it dies with it.
            const stopErr = await pinRestartPolicy(this.docker, target!.name, policies, writeHold)
              .then(() => this.docker.containerLifecycle(target!.name, 'stop'))
              .then(
                () => void stopped.push(target!.name),
                (e: unknown) => (e instanceof Error ? e.message : String(e)),
              );
            const why = err instanceof Error ? err.message : String(err);
            throw new Error(stopErr ? `${why}; stopping ${target!.name} failed: ${stopErr}` : why);
          }
        }
        // 6. Loaded and verified: give back the restart policies, clear the hold (a held stack's containers cannot be
        // started), then start what was stopped, except the service a rollback recreates itself.
        // The data is restored and verified either way; a policy that did not go back is said, not turned into a failure.
        const failedPolicies = await restoreRestartPolicies(this.docker, policies);
        if (failedPolicies.length) policyNote = `Restored and verified; restart policies not given back (set them by hand): ${failedPolicies.join('; ')}.`;
        this.db.setStackHold(stack.name, null);
        const byName = new Map(fresh.map((c) => [c.name, c]));
        for (const name of [...stopped]) {
          if (leaveStopped && byName.get(name)?.serviceName === leaveStopped) continue;
          await this.docker.containerLifecycle(name, 'start');
          stopped.splice(stopped.indexOf(name), 1);
        }
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).trim();
        const why = /[.!?]$/.test(msg) ? msg : `${msg}.`; // a raw tool error ends mid-line; the sentences after it need a break
        const left =
          (stopped.length ? ` Left stopped so nothing runs on partly restored data: ${stopped.join(', ')}.` : '') +
          (loaded.length && loaded.length < folders.length ? ` Already restored from this backup: ${loaded.join(', ')}; not: ${folders.filter((f) => !loaded.includes(f.label)).map((f) => f.label).join(', ')}.` : '') +
          // Review P3-1: the folders load first, then the dump; a failure says what happened to the other half.
          (isDb && loadStarted && !dumpStarted ? ' The dump was not loaded: the database is as it was before this restore.' : '') +
          (isDb && dumpStarted && loaded.length ? ` The folders were already put back from this backup: ${loaded.join(', ')}.` : '');
        if (stopped.length || loadStarted) {
          // P1-3: held here, not by each caller, so a UI or agent restore that fails is held like a rollback.
          reason = `${what} failed: ${why}${left}${readers()}${policyNote ? ` ${policyNote}` : ''}`;
          try {
            writeHold();
            // A start that failed after the hold was cleared: what is still stopped is pinned again.
            const notRunning = fresh.filter((c) => c.state !== 'running' && c.state !== 'restarting' && !(isDb && c.name === target!.name)).map((c) => c.name);
            for (const name of [...stopped, ...notRunning].filter((n) => !(n in policies))) await pinRestartPolicy(this.docker, name, policies, writeHold).catch(() => undefined);
          } catch (holdErr) {
            console.error(`[quietus] ${stack.name}: setting the hold after a failed restore failed: ${holdErr instanceof Error ? holdErr.message : String(holdErr)}`);
          }
          throw new Error(`${why}${left}${readers()}${policyNote ? ` ${policyNote}` : ''} ${stack.name} is on hold until an operator clears it.`);
        }
        // Nothing was stopped or loaded: the in-progress hold and any policy already set go back.
        const failedPolicies = await restoreRestartPolicies(this.docker, policies);
        if (failedPolicies.length) {
          reason = `${what} failed before anything was stopped (${msg}), but giving back restart policies failed: ${failedPolicies.join('; ')}`;
          writeHold();
          throw new Error(`${msg}; ${reason}. ${stack.name} is on hold until an operator clears it.`);
        }
        this.db.setStackHold(stack.name, null);
        throw new Error(msg);
      }
    } finally {
      if (resticTempDir && fs.existsSync(resticTempDir)) {
        fs.rmSync(resticTempDir, { recursive: true, force: true });
      }
    }

    this.db.addWorkLog({
      queueId: null,
      stackName: stack.name,
      actor: 'quietus',
      provider: null,
      outcome: 'rolled-back',
      summary: `Restored backup ${backup.id.slice(0, 8)} (${backup.fromTag})`,
      details:
        `Driver: ${backup.driver}, Location: ${backup.location}.` +
        (rootReaders.length ? ` Left running, read-only above the folder (they may have seen it half restored): ${rootReaders.join(', ')}.` : '') +
        (leftAsIs.length ? ` Left as they are, not restored: ${leftAsIs.join('; ')}.` : '') +
        (backup.skipped?.length ? ` Not restored, because this backup did not save them: ${backup.skipped.map((s) => `${s.destination} of ${s.service} (${s.reason})`).join(', ')}.` : '') +
        (policyNote ? ` ${policyNote}` : ''),
    });
    if (policyNote) {
      this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'error', summary: `Restore of ${stack.name}: restart policies not given back`, details: policyNote });
    }
    return leftAsIs;
  }

  /**
   * The Retry forget click on a restore point whose Restic forget Quietus gave up on (R07 round 3 P3-2). A snapshot
   * forgotten by hand since is looked for now: its record goes. Otherwise the count goes back to 0 and the prune runs.
   * null when the stack has no such backup; a held stack only has the count reset (it keeps every backup).
   */
  async retryForget(stack: StackRecord, id: string): Promise<number | null> {
    const b = this.db.listBackups(stack.name).find((x) => x.id === id);
    if (!b) return null;
    const snap = resticSnapshot(b.location);
    if (!this.db.getStack(stack.name)?.hold && snap && (b.forgetFailures ?? 0) >= FORGET_TRIES) {
      this.goneCheckedAt.set(b.id, this.now());
      if (await resticSnapshotGone(snap)) {
        this.db.deleteBackup(b.id);
        this.goneCheckedAt.delete(b.id);
        return 1 + (await this.pruneRetention(stack));
      }
    }
    this.db.resetForgetFailures(stack.name, id);
    return this.pruneRetention(stack);
  }

  /**
   * The stacks keeping more than PILE_UP_LIMIT restore points, or Restic snapshots (as counted at the last daily look),
   * for the Overview's alert: past it, old backups are not being removed and will fill the disk.
   */
  pileUp(): Array<{ stack: string; records: number; snapshots: number | null }> {
    const records = new Map<string, number>();
    for (const b of this.db.listBackups()) records.set(b.stackName, (records.get(b.stackName) ?? 0) + 1);
    const names = new Set([...records.keys(), ...this.snapshotCounts.keys()]);
    return [...names]
      .map((stack) => ({ stack, records: records.get(stack) ?? 0, snapshots: this.snapshotCounts.get(stack) ?? null }))
      .filter((p) => p.records > PILE_UP_LIMIT || (p.snapshots ?? 0) > PILE_UP_LIMIT)
      .sort((a, b) => a.stack.localeCompare(b.stack));
  }

  async pruneRetention(stack: StackRecord): Promise<number> {
    // R05: a held stack keeps every backup, whoever asks: the last clean one from before the failure is among them.
    // That covers Restic too: its snapshots are forgotten here, behind this check, never in the backup itself.
    if (this.db.getStack(stack.name)?.hold) return 0;
    const keep = retentionKeep(stack, this.db.getSettings());
    const all = this.db.listBackups(stack.name);
    if (all.length <= keep) return this.forgetUnlisted(stack);
    const toRemove = all.slice(keep);
    const forget = new Map<string, BackupRecord[]>(); // restic repository -> the records whose snapshots go
    const log = (outcome: 'info' | 'error', summary: string, details: string) =>
      this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome, summary, details });
    let removed = 0;
    for (const b of toRemove) {
      const snap = resticSnapshot(b.location);
      if (snap) {
        // The record goes only once its snapshot is forgotten (below), so a failed forget is retried at the next prune,
        // up to FORGET_TRIES times (P3-7); then the record stays, marked, and is not tried again.
        if ((b.forgetFailures ?? 0) >= FORGET_TRIES) {
          // Round 3 P3-2: a snapshot forgotten by hand since is gone; its record goes with it, quietly. Round 4 P3-3:
          // looked for at most once a day per record (and on a Retry forget click, retryForget), not on every prune.
          const last = this.goneCheckedAt.get(b.id);
          if (last === undefined || this.now() - last >= DAY_MS) {
            this.goneCheckedAt.set(b.id, this.now());
            if (await resticSnapshotGone(snap)) {
              this.db.deleteBackup(b.id);
              this.goneCheckedAt.delete(b.id);
              removed += 1;
            }
          }
          continue;
        }
        forget.set(snap.repo, [...(forget.get(snap.repo) ?? []), b]);
        continue;
      }
      this.db.deleteBackup(b.id);
      removed += 1;
      if (b.backend === 'restic' || b.location.startsWith('restic://')) {
        log('info', `Restore point ${b.id.slice(0, 8)} dropped; its Restic snapshot is not forgotten`, `It was stored before Quietus kept Restic snapshot IDs. Forget it by hand: restic snapshots --tag quietus:${stack.name}, then restic forget <id>.`);
      }
      if (b.backend === 'zstd' && b.location.startsWith(this.backupsDir) && fs.existsSync(b.location)) {
        const parentDir = path.dirname(b.location);
        if (parentDir !== this.backupsDir && parentDir.startsWith(path.join(this.backupsDir, stack.name))) {
          fs.rmSync(parentDir, { recursive: true, force: true });
        }
      }
    }
    // Exactly the snapshots of the records dropped, by ID: the per-stack keep decides, and a snapshot Quietus still lists
    // is never forgotten. `forget` alone is quick; the space comes back with a `prune` after it, whose failure only costs
    // space and is said in the work log.
    for (const [repo, recs] of forget) {
      const env = { ...process.env, RESTIC_REPOSITORY: repo };
      const ids = recs.map((b) => resticSnapshot(b.location)!.id);
      try {
        await execFileAsync('restic', ['forget', ...ids], { env, timeout: 300_000 });
      } catch (err) {
        // P3-7: an error row at the first failure and one when Quietus gives up, not one per prune.
        const counts = recs.map((b) => this.db.countForgetFailure(b.id));
        const gaveUp = recs.filter((_b, i) => counts[i]! >= FORGET_TRIES);
        const why = err instanceof Error ? err.message : String(err);
        if (counts.some((n) => n === 1)) {
          log(
            'error',
            `Restic forget of ${ids.length} snapshot(s) of ${stack.name} failed`,
            `The restore points stay listed; the next prune tries again, ${FORGET_TRIES} times in all, then Quietus stops trying. ${why}`,
          );
        }
        if (gaveUp.length) {
          const left = gaveUp.map((b) => resticSnapshot(b.location)!.id);
          log(
            'error',
            `Restic forget of ${left.length} snapshot(s) of ${stack.name} failed ${FORGET_TRIES} times; Quietus stopped trying`,
            `Their restore points stay listed, marked (forgetFailures). Forget the snapshots by hand: restic -r ${repo} forget ${left.join(' ')}. Last error: ${why}`,
          );
        }
        continue;
      }
      for (const b of recs) this.db.deleteBackup(b.id);
      removed += recs.length;
      await execFileAsync('restic', ['prune'], { env, timeout: 30 * 60_000 }).catch((err: unknown) =>
        log('error', `restic prune after forgetting ${ids.length} snapshot(s) of ${stack.name} failed; the space is not freed yet`, err instanceof Error ? err.message : String(err)),
      );
    }
    return removed + (await this.forgetUnlisted(stack));
  }

  /**
   * Forgets the Restic snapshots tagged quietus:<stack> that no restore point names: those of records dropped before
   * Quietus kept snapshot IDs, and of backups whose record was never written. Skipped while the stack still has such
   * an old tag-only record (its snapshot cannot be told apart) and for snapshots under an hour old (a backup may be
   * between its snapshot and its record). Returns 0: no restore point goes; the count is of records.
   */
  private async forgetUnlisted(stack: StackRecord): Promise<number> {
    if (this.db.getStack(stack.name)?.hold) return 0;
    const settings = this.db.getSettings();
    const records = this.db.listBackups(stack.name).filter((b) => b.backend === 'restic' || b.location.startsWith('restic://'));
    const last = this.sweptAt.get(stack.name);
    if (last !== undefined && this.now() - last < DAY_MS) return 0;
    this.sweptAt.set(stack.name, this.now());
    const repo = settings.resticRepo || path.join(this.backupsDir, 'restic');
    if (!process.env.RESTIC_PASSWORD && !process.env.RESTIC_PASSWORD_FILE) return 0;
    if (!records.length && !fs.existsSync(path.join(repo, 'config'))) return 0;
    const env = { ...process.env, RESTIC_REPOSITORY: repo };
    let snaps: { id: string; time: string }[];
    try {
      const { stdout } = await execFileAsync('restic', ['snapshots', '--json', '--no-lock', '--tag', `quietus:${stack.name}`], { env, timeout: 120_000 });
      snaps = JSON.parse(stdout) ?? [];
    } catch {
      return 0; // unreachable or locked: the next prune looks again
    }
    this.snapshotCounts.set(stack.name, snaps.length);
    // A record with a failed forget means the repository is in trouble: leave it to that retry. A tag-only record's
    // snapshot cannot be told apart from the rest: wait until it is pruned.
    if (records.some((b) => !resticSnapshot(b.location) || (b.forgetFailures ?? 0) > 0)) return 0;
    const listed = records.map((b) => resticSnapshot(b.location)!.id);
    const cutoff = this.now() - 60 * 60_000;
    const extra = snaps.filter((x) => !listed.some((id) => x.id.startsWith(id)) && Date.parse(x.time) < cutoff).map((x) => x.id);
    if (!extra.length) return 0;
    const log = (outcome: 'info' | 'error', summary: string, details: string) =>
      this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome, summary, details });
    try {
      await execFileAsync('restic', ['forget', ...extra], { env, timeout: 300_000 });
    } catch (err) {
      log('error', `Restic forget of ${extra.length} unlisted snapshot(s) of ${stack.name} failed`, err instanceof Error ? err.message : String(err));
      return 0;
    }
    this.snapshotCounts.set(stack.name, snaps.length - extra.length);
    log('info', `Forgot ${extra.length} Restic snapshot(s) of ${stack.name} that no restore point named`, `Snapshots: ${extra.map((i) => i.slice(0, 8)).join(', ')}.`);
    await execFileAsync('restic', ['prune'], { env, timeout: 30 * 60_000 }).catch((err: unknown) =>
      log('error', `restic prune after forgetting unlisted snapshots of ${stack.name} failed; the space is not freed yet`, err instanceof Error ? err.message : String(err)),
    );
    return 0;
  }

  /**
   * R17: dumps the database into `dir`, each file streamed through zstd (DockerClient.execToFile), and reads each one
   * back. MySQL: one `dump.sql.zst`. Postgres: `globals.sql.zst` (roles, tablespaces) and one custom-format archive per
   * database. A plain SQL file must end with the dump's closing line; an archive must go through pg_restore whole
   * (stronger than `--list`, which reads only the table of contents). Throws when a file is cut short or damaged.
   */
  private async dumpDatabase(driver: 'postgres' | 'mysql', target: ContainerRecord, dir: string, timeoutMs: number): Promise<DumpFiles> {
    const dump: DumpFiles = { sql: driver === 'mysql' ? 'dump.sql.zst' : 'globals.sql.zst', databases: [] };
    if (driver === 'mysql') {
      // The rehearsal's dump: a non-root user names its databases (MySQL 8.4's --all-databases dumps none as a user).
      await this.docker.execToFile(target.name, dumpCommand('mysql', '--add-drop-database --add-drop-table'), path.join(dir, dump.sql), timeoutMs);
    } else {
      const user = target.envHints.POSTGRES_USER || 'postgres';
      const { stdout } = await this.docker.execInContainer(target.name, ['psql', '-U', user, '-d', 'postgres', '-At', '-c', 'select datname from pg_database where datallowconn'], 60_000);
      const names = stdout.split('\n').filter(Boolean);
      if (!names.length) throw new Error(`${target.name} listed no database to dump`);
      await this.docker.execToFile(target.name, ['pg_dumpall', '--globals-only', '-U', user], path.join(dir, dump.sql), timeoutMs);
      for (const [i, name] of names.entries()) {
        // -Z0: zstd compresses the stream once, instead of pg_dump's gzip inside it.
        await this.docker.execToFile(target.name, ['pg_dump', '-Fc', '-Z0', '-U', user, '-d', name], path.join(dir, `db-${i}.pgdump.zst`), timeoutMs);
        dump.databases.push({ name, file: `db-${i}.pgdump.zst` });
      }
    }
    const notKept = (why: string) => new Error(`Backup of ${target.stackName} was not kept: ${why}`);
    const z = zstdOut(path.join(dir, dump.sql));
    const scan = await scanDump(readline.createInterface({ input: z.stdout, crlfDelay: Infinity }), driver);
    if ((await z.closed) !== 0) throw notKept(`${dump.sql} cannot be read back, so it is damaged or cut short`);
    if (!scan.complete) throw notKept(`${dump.sql} does not end with the dump's closing line, so it is cut short`);
    for (const d of dump.databases) {
      await runWithInput('docker', ['exec', '-i', target.name, 'pg_restore', '-f', '/dev/null'], path.join(dir, d.file), `Backup of ${target.stackName} was not kept: the dump of database ${d.name} cannot be read back`, { timeoutMs, zstd: true });
    }
    return dump;
  }

  /**
   * Loads a dump into the running database container; psql, pg_restore and the mysql client stop at the first error,
   * so exit 0 means it all applied. `artifact` is the backup's manifest, or one SQL file from before R17.
   */
  private async loadDatabase(driver: BackupDriver, target: ContainerRecord, artifact: string, timeoutMs: number): Promise<void> {
    const user = target.envHints.POSTGRES_USER || 'postgres';
    const psql = ['exec', '-i', target.name, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', 'postgres'];
    const failure = 'Database restore failed';
    const dump = path.basename(artifact) === MANIFEST ? (JSON.parse(fs.readFileSync(artifact, 'utf8')) as { dump: DumpFiles }).dump : null;
    const sqlFile = dump ? path.join(path.dirname(artifact), dump.sql) : artifact;
    const zstd = sqlFile.endsWith('.zst');
    if (driver !== 'postgres') {
      // The mysql client already stops at the first error when reading from stdin. Same credentials as the backup.
      await runWithInput('docker', ['exec', '-i', target.name, ...mysqlRestoreCommand()], sqlFile, failure, { timeoutMs, zstd, stillRunning: `the mysql client may still be running inside ${target.name}` });
    } else if (!dump) {
      await runWithInput('docker', psql, sqlFile, failure, { timeoutMs, zstd, keep: notOwnRoleLine(user), stillRunning: `psql may still be running inside ${target.name}` });
    } else {
      // Globals first: a role or tablespace that exists is not created again (its ALTER lines still apply).
      const { stdout } = await this.docker.execInContainer(target.name, ['psql', '-U', user, '-d', 'postgres', '-At', '-c', "select 'ROLE ' || rolname from pg_roles union all select 'TABLESPACE ' || spcname from pg_tablespace"], 60_000);
      const have = new Set(stdout.split('\n'));
      const keep = (line: string) => {
        const m = /^CREATE (ROLE|TABLESPACE) ("(?:[^"]|"")+"|[^\s;]+)/.exec(line);
        return !m || !have.has(`${m[1]} ${m[2]!.replace(/^"|"$/g, '').replace(/""/g, '"')}`);
      };
      await runWithInput('docker', psql, sqlFile, failure, { timeoutMs, zstd, keep, stillRunning: `psql may still be running inside ${target.name}` });
      for (const d of dump.databases) {
        // A database is dropped and created again from its archive; postgres and template1 cannot be dropped, so their objects are.
        const where = d.name === 'postgres' || d.name === 'template1' ? ['-d', d.name] : ['--create', '-d', 'postgres'];
        const cmd = ['exec', '-i', target.name, 'pg_restore', '--clean', '--if-exists', '--exit-on-error', '-U', user, ...where];
        await runWithInput('docker', cmd, path.join(path.dirname(artifact), d.file), `${failure} at database ${d.name}`, { timeoutMs, zstd: true, stillRunning: `pg_restore may still be running inside ${target.name}` });
      }
    }
  }

  /**
   * A folder restore into exactly the mount the backup recorded (R05). `check` runs the same rules for every folder
   * restore before anything is stopped; `load` is the one delete primitive: empty the folder (never crossing into another
   * file system), extract the archive and list what is there, compared with the archive's entries.
   * - Neighbours: refused when any other mount of any container (every stack, running or not) uses this folder, a folder
   *   inside it or a folder above it, or when the target mounts something else inside the destination.
   * - A named volume is reached through a short helper container that mounts that volume alone, by name.
   * - A bind is restored only when Quietus sees its folder at the same path (hostVisible); otherwise it is refused.
   */
  private restoreFolder(
    target: ContainerRecord,
    recorded: BackupTarget,
    all: ContainerRecord[],
    stackName: string,
    location: string,
    timeoutMs: number,
    dbNames: ReadonlySet<string> = new Set(),
  ): { check: () => Promise<void>; load: (artifact: string) => Promise<void>; rootReaders: string[] } {
    const dest = recorded.destination!;
    const mount = target.mounts.find((m) => m.destination === dest);
    const byHand = `restore this one by hand from ${location}`;
    let image: string | null = null;
    const rootReaders: string[] = [];
    return {
      rootReaders,
      check: async () => {
        if (!mount) throw new Error(`${target.name} no longer mounts anything at ${dest}, where the backup came from`);
        if (recorded.source && mount.source !== recorded.source) {
          throw new Error(`${target.name} now mounts ${mount.source} at ${dest}, but the backup came from ${recorded.source}; refusing to empty it`);
        }
        if (!path.posix.isAbsolute(dest) || normPath(dest) === '/') throw new Error(`Refusing to restore into ${dest}`);
        const src = mount.source;
        if (!src || !path.posix.isAbsolute(src) || normPath(src) === '/') throw new Error(`Refusing to empty ${src || '(no source)'}; ${byHand}`);
        const self = await this.docker.selfView();
        const isSelf = (c: ContainerRecord) => !!self?.id && (c.id.startsWith(self.id) || self.id.startsWith(c.id));
        // P2-5: both sides are compared resolved through the one host-path resolver (resolveHostPath), so another stack's
        // bind of /srv/link -> this folder is caught. A bind Quietus cannot resolve (a loop, EACCES) refuses only when its
        // raw path or where the walk stopped could overlap this folder (C05 round 3 P2-2, closes R05 P2-4).
        const canon = (p: string): string | null => {
          const r = resolveHostPath(p, self);
          return 'unresolvable' in r ? null : r.path;
        };
        const partial = (p: string): string => resolveHostPath(p, self).path;
        const overlaps = (p: string) => pathWithin(p, srcC) || pathWithin(srcC, p);
        const srcC = canon(src) ?? normPath(src);
        // Readers let through: a read-only mount of / itself or of the daemon's data root as Docker reports it (a monitor
        // such as cAdvisor mounts both), and only a container named in Settings (restoreAllowedReaders). Never a
        // hardcoded path; when Docker does not say, only / has the shape.
        const dockerRoot = await this.docker.dockerRootDir().catch(() => null);
        const readerShape = (source: string) => source === '/' || (!!dockerRoot && source === normPath(dockerRoot));
        const allowed = allowedReaders(this.db.getSettings());
        for (const c of all) {
          for (const m of c.mounts) {
            if (!m.source) continue;
            const ms = canon(m.source);
            if (ms === null) {
              if (m.type !== 'bind' || !(overlaps(m.source) || overlaps(partial(m.source)))) continue;
              throw new Error(`Refusing to empty ${src}: ${c.name} (stack ${c.stackName}) mounts ${m.source}, which passes through a symlink Quietus cannot resolve; ${byHand}`);
            }
            // Review P1-1, P2-5: a database container of this stack (`dbNames`) mounts this folder, one inside it or one
            // above it (resolved, so under any name): the files are a running database's, and emptying them is refused.
            if (dbNames.has(c.name) && c.stackName === stackName && overlaps(ms)) {
              throw new Error(`Refusing to empty ${src}: ${c.name}, a database container of this stack, mounts ${m.source} at ${m.destination}; those are the running database's files; ${byHand}`);
            }
            if (!isSelf(c) && c.stackName === stackName && ms === srcC) continue; // this same folder, in this stack
            const above = pathWithin(srcC, ms) && ms !== srcC;
            // Quietus's own mounts of the stacks and backups folders sit above every stack's folder; one at or inside it refuses.
            if (above && isSelf(c)) continue;
            // Any other reader above (a sync or backup agent, a read-only mount of the volumes folder) would push or
            // snapshot the half-emptied folder, so it refuses like a writer.
            const reader = above && m.readOnly && (readerShape(ms) || readerShape(normPath(m.source)));
            if (reader && allowed.has(c.name)) {
              rootReaders.push(`${c.name} (${m.source})`);
              continue;
            }
            if (pathWithin(ms, srcC) || above) {
              throw new Error(
                `Refusing to empty ${src}: ${c.name} (stack ${c.stackName}) also mounts ${m.source} at ${m.destination}${m.readOnly ? ' read-only' : ''}, ` +
                  `${ms === srcC ? 'the same folder' : pathWithin(ms, srcC) ? 'a folder inside it' : 'a folder above it'}; ${byHand}` +
                  (reader ? `; to allow it, add ${c.name} to ${ALLOWED_READERS_SETTING}` : ''),
              );
            }
          }
        }
        const nested = target.mounts.find((m) => m.destination !== dest && pathWithin(m.destination, dest));
        if (nested) throw new Error(`Refusing to empty ${dest} of ${target.name}: ${nested.destination} inside it is another mount (${nested.source}); ${byHand}`);
        if (mount.type === 'volume') {
          if (!mount.name) throw new Error(`Quietus does not know the name of the volume at ${dest} of ${target.name}; ${byHand}`);
          image = await this.docker.selfImage();
          if (!image) throw new Error(`Quietus is not running in a container, so it cannot reach volume ${mount.name}; ${byHand}`);
        } else if (mount.type === 'bind') {
          if (!hostVisible(src, self)) throw new Error(`Quietus cannot see ${src} at the same path on the host; ${byHand}`);
          if (!fs.existsSync(src)) throw new Error(`Refusing to restore into ${src}: it does not exist`);
          if (fs.lstatSync(src).isSymbolicLink() || fs.realpathSync(src) !== path.resolve(src)) {
            throw new Error(`Refusing to empty ${src}: it is or passes through a symlink`);
          }
          if (!fs.statSync(src).isDirectory()) throw new Error(`Refusing to restore into ${src}: not a folder`);
          if (fs.statSync(src).dev !== fs.statSync(path.dirname(src)).dev) throw new Error(`Refusing to empty ${src}: it is a mount point`);
          // R07 round 4 P3-1: with Quietus in a container its own mount namespace does not see a host mount made after
          // it started (rprivate), so the load runs in a fresh helper that mounts the folder from the host, as for a volume.
          if (self) {
            if (src.includes(',')) throw new Error(`Refusing to restore into ${src}: a comma in the path cannot be passed to the restore helper; ${byHand}`);
            image = await this.docker.selfImage();
            if (!image) throw new Error(`Quietus cannot name its own image, so it cannot start the restore helper for ${src}; ${byHand}`);
          }
        } else {
          throw new Error(`Refusing to restore into ${dest} of ${target.name}: a ${mount.type} mount; ${byHand}`);
        }
        // R07 round 3 P1-1c: any mount point below the folder, as the reader helper sees it (another file system the
        // host mounted there: a dataset, a subvolume, NFS, a tmpfs). Emptying would stop at it and leave the folder half
        // emptied, so it is refused here, before anything is stopped.
        const seen = await this.docker.measureMount(mount, MEASURE_TIMEOUT_MS, { nestedOnly: true });
        if (!seen) throw new Error(`Refusing to empty ${dest} of ${target.name}: could not check it for another file system mounted inside it; ${byHand}`);
        if (seen.nested) {
          throw new Error(`Refusing to empty ${dest} of ${target.name}: it holds another filesystem at ${normPath(`${dest}${seen.nested}`)}; Quietus cannot restore that; ${byHand}`);
        }
      },
      load: async (artifact) => {
        const fmt = artifact.endsWith('.tar.gz') ? '-z' : '--zstd';
        const expected = new Set(
          (await execFileAsync('tar', [fmt, '-tf', artifact], { maxBuffer: LISTING_MAX, timeout: timeoutMs })).stdout
            .split('\n')
            .map((e) => e.split('/').slice(1).filter(Boolean).join('/'))
            .filter(Boolean),
        );
        // The one delete primitive, the same script here and in the helper.
        // R07 round 3 P1-1c: a mount point below the folder (one made since the check) stops it before anything is deleted.
        const script = RESTORE_LOAD_SH;
        let out: string;
        if (image) {
          // A volume always, a bind when Quietus is in a container (check set `image` for both).
          const name = `quietus-restore-${crypto.randomUUID().slice(0, 8)}`;
          const at = mount!.type === 'volume' ? ['-v', `${mount!.name}:/r`] : ['--mount', `type=bind,source=${mount!.source},target=/r`];
          const args = [
            'run', '--rm', '-i', '--name', name, '--label', RESTORE_HELPER_LABEL, '--label', helperOwnerLabel(), '--memory', '512m', '--network', 'none', '--user', '0:0',
            ...at, '--entrypoint', 'sh', image, '-c', script, 'sh', '/r', fmt,
          ];
          // Killing `docker run` does not stop the container: a timeout removes the helper by name.
          const stop = () => execFileAsync('docker', ['rm', '-f', name], { timeout: 60_000 }).then(() => undefined, () => undefined);
          out = await runWithInput('docker', args, artifact, 'Folder restore failed', { timeoutMs, onTimeout: stop });
        } else {
          out = await runWithInput('sh', ['-c', script, 'sh', mount!.source, fmt], artifact, 'Folder restore failed', { timeoutMs });
        }
        const actual = out.split('\n').map((l) => l.replace(/^\.\//, '')).filter(Boolean);
        const got = new Set(actual);
        const missing = [...expected].filter((e) => !got.has(e));
        const extra = actual.filter((e) => !expected.has(e));
        if (missing.length || extra.length) {
          throw new Error(
            `The restored ${dest} of ${target.name} does not match the backup` +
              `${missing.length ? `; missing: ${missing.slice(0, 5).join(', ')}` : ''}${extra.length ? `; not in the backup: ${extra.slice(0, 5).join(', ')}` : ''}`,
          );
        }
      },
    };
  }

  private async pushToRestic(settings: QuietusSettings, stackName: string, dir: string): Promise<string> {
    if (!process.env.RESTIC_PASSWORD && !process.env.RESTIC_PASSWORD_FILE) {
      throw new Error(
        'Restic snapshots require RESTIC_PASSWORD in Quietus\'s .env, or switch Backup Format to "Plain zstd dumps" in Settings.',
      );
    }
    const repo = settings.resticRepo || path.join(this.backupsDir, 'restic');
    const env = { ...process.env, RESTIC_REPOSITORY: repo };
    try {
      await execFileAsync('restic', ['snapshots', '--json'], { env, timeout: 30_000 });
    } catch {
      await execFileAsync('restic', ['init'], { env, timeout: 30_000 });
    }
    const { stdout } = await execFileAsync('restic', ['backup', '--json', '--tag', `quietus:${stackName}`, dir], { env, timeout: 300_000 });
    // R05: the summary line names the snapshot; the restore uses exactly that one, never `latest`.
    const snapshotId = stdout
      .split('\n')
      .map((line) => {
        try {
          return JSON.parse(line) as { message_type?: string; snapshot_id?: string };
        } catch {
          return {};
        }
      })
      .find((m) => m.message_type === 'summary' && m.snapshot_id)?.snapshot_id;
    if (!snapshotId || !SNAPSHOT_ID.test(snapshotId)) throw new Error(`restic backup for ${stackName} did not report a snapshot ID`);
    return `restic://${repo}#${snapshotId}`;
  }
}

const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/;

/**
 * R07 round 3 P3-2: true only when Restic answers and lists no such snapshot (`restic snapshots --json <id>` prints `[]`,
 * or says no matching ID); any other failure (repository unreachable, locked, no password) is false, so the record stays.
 */
async function resticSnapshotGone(snap: { repo: string; id: string }): Promise<boolean> {
  try {
    const { stdout, stderr } = await execFileAsync('restic', ['snapshots', '--json', snap.id], { env: { ...process.env, RESTIC_REPOSITORY: snap.repo }, timeout: 120_000 });
    return /no matching ID/i.test(String(stderr)) || stdout.trim() === '[]';
  } catch (err) {
    return /no matching ID/i.test(String((err as { stderr?: unknown }).stderr ?? ''));
  }
}
// ponytail: listings are held in memory; a folder of millions of files would need a streamed compare.
const LISTING_MAX = 512 * 1024 * 1024;

/**
 * pg_dumpall --clean drops and recreates every role, including the one psql restores as, which Postgres refuses
 * ("current user cannot be dropped") and ON_ERROR_STOP turns into a failed restore (R05). Those two lines, and only for
 * that role, are left out; its ALTER ROLE line still applies.
 */
export function notOwnRoleLine(user: string): (line: string) => boolean {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = `(?:${esc(user)}|"${esc(user.replace(/"/g, '""'))}")`;
  const own = new RegExp(`^(?:DROP ROLE(?: IF EXISTS)?|CREATE ROLE) ${name};$`);
  return (line) => !own.test(line);
}

/** The label every restore helper carries; the boot sweep removes leftovers by it (R05). */
export const RESTORE_HELPER_LABEL = 'quietus.helper=restore';

/**
 * The one delete primitive of a folder restore, the same script in the helper and on the host: `sh -c SCRIPT sh <folder>
 * <-z|--zstd> [mountinfo]`, the archive on stdin. R07 round 3 P1-1c: a mount point below the folder (one made since the
 * check) stops it with exit 3 before anything is deleted. Only tests pass the mountinfo file.
 */
export const RESTORE_LOAD_SH =
  `set -e; cd -- "$1"; ${nestedMountSh(3)}; if [ -n "$n" ]; then echo "another filesystem is mounted at .$n; nothing was deleted" >&2; exit 3; fi; ` +
  'find . -xdev -mindepth 1 -delete; tar -x $2 -f - -p --numeric-owner --strip-components=1; find . -mindepth 1';

/** Restore time limit from the settings (minutes, default 120); a hung load is killed after it and the stack held (R05). */
export function restoreTimeoutMs(settings: Pick<QuietusSettings, 'restoreTimeoutMin'>): number {
  const min = Number(settings.restoreTimeoutMin);
  return (Number.isFinite(min) && min > 0 ? min : 120) * 60_000;
}

/** Where the restore refusal sends the operator to allow a read-only reader (the Settings field's place and label). */
export const ALLOWED_READERS_SETTING = 'Settings → Backups & Retention → Allowed read-only readers';

/** R05 P2-4: the container names a folder restore may leave running read-only above the folder (empty by default). */
export function allowedReaders(settings: Partial<Pick<QuietusSettings, 'restoreAllowedReaders'>>): Set<string> {
  const list = settings.restoreAllowedReaders;
  return new Set(Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && n.trim() !== '').map((n) => n.trim()) : []);
}

/** `/a/b/` and `/a/./b` alike: a posix path, resolved, without a trailing separator. */
function normPath(p: string): string {
  return path.posix.resolve('/', p);
}

/**
 * The refusal of a folder with another filesystem mounted below it (`nested` is the inner path, with its leading `/`),
 * the same at measure and at archive time. A tag holds 64 characters (52 after `backup:skip=`): only a name that fits is offered.
 */
function nestedReason(service: string, m: ContainerRecord['mounts'][number], nested: string): string {
  const tag = [m.destination, m.type === 'volume' ? m.name : undefined].find((x) => x && x.length <= 52);
  const way = tag ? `Tag the folder backup:skip=${tag} or move the inner one to its own mount` : 'Move the inner one to its own mount (its path is too long for a backup:skip= tag)';
  return `${service} ${m.destination} holds another filesystem at ${normPath(`${m.destination}${nested}`)}; Quietus cannot restore that. ${way}`;
}

/** R17: what a database backup's manifest lists: one SQL file (MySQL: the dump; Postgres: the globals) and Postgres's archive per database. */
interface DumpFiles {
  sql: string;
  databases: Array<{ name: string; file: string }>;
}

/** `zstd -dc file`: its stdout, and its exit code once it closed (1 when it could not start; null when killed). */
function zstdOut(file: string): { stdout: NodeJS.ReadableStream & { destroy(): void }; closed: Promise<number | null> } {
  const z = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>((resolve) => {
    z.on('close', resolve);
    z.on('error', () => resolve(1));
  });
  return { stdout: z.stdout, closed };
}

/**
 * Runs `cmd` with the file on stdin (through `keep`, line by line, when given) and returns stdout; non-zero exit throws
 * with stderr. After `timeoutMs` the child is killed, `onTimeout` runs (a helper container is removed by name) and it
 * throws, so a hung load never holds the stack lock forever.
 */
async function runWithInput(
  cmd: string,
  args: string[],
  filePath: string,
  failure: string,
  opts: { keep?: (line: string) => boolean; timeoutMs?: number; onTimeout?: () => Promise<void>; stillRunning?: string; zstd?: boolean } = {},
): Promise<string> {
  const { keep } = opts;
  // R17: a zstd file is fed as zstd writes it out, never unpacked to disk or memory first.
  const z = opts.zstd ? zstdOut(filePath) : null;
  const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill('SIGKILL');
      }, opts.timeoutMs)
    : null;
  let out = '';
  let errText = '';
  proc.stdout.on('data', (d: Buffer) => {
    if (out.length < LISTING_MAX) out += d.toString('utf8');
  });
  proc.stderr.on('data', (d: Buffer) => {
    errText += d.toString('utf8');
  });
  let exited = false;
  const closed = new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => {
      exited = true;
      proc.stdin.emit('drain');
      resolve(code);
    });
  });
  proc.stdin.on('error', () => undefined); // a process that exits early closes its stdin; its exit code reports why
  const write = async (data: string | Buffer) => {
    if (!proc.stdin.write(data) && !exited) await new Promise((r) => proc.stdin.once('drain', r));
  };
  const feed = (async () => {
    const input = z ? z.stdout : fs.createReadStream(filePath);
    const source = keep ? readline.createInterface({ input, crlfDelay: Infinity }) : input;
    for await (const piece of source as AsyncIterable<string | Buffer>) {
      if (exited) break;
      if (typeof piece !== 'string') await write(piece);
      else if (keep!(piece)) await write(`${piece}\n`);
    }
    input.destroy();
    // A file zstd could not read to its end was fed only in part: the reader is killed, never left to succeed on half.
    if (z && !exited && (await z.closed) !== 0) {
      proc.kill('SIGKILL');
      throw new Error(`${failure}: ${path.basename(filePath)} cannot be read back, so it is damaged or cut short`);
    }
    proc.stdin.end();
  })();
  let code: number | null;
  try {
    [code] = await Promise.all([closed, feed.catch((err: unknown) => (proc.kill(), Promise.reject(err)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut) {
    await opts.onTimeout?.();
    const min = Number((opts.timeoutMs! / 60_000).toPrecision(2));
    throw new Error(`${failure}: no result after ${min} min (the restore time limit in Settings), so it was stopped${opts.stillRunning ? `; ${opts.stillRunning}` : ''}`);
  }
  if (code !== 0) throw new Error(`${failure} (exit ${code}): ${errText.trim()}`);
  return out;
}

/**
 * R05 P2-3: keeps Docker from starting a held stack's stopped container by itself (`restart: always` or
 * `unless-stopped` after a daemon or host restart). The old policy goes into `policies` and is written (`record`, the
 * hold) BEFORE it is changed, so a crash in between never loses it; then the policy is set to `no`.
 */
export async function pinRestartPolicy(docker: DockerApi, name: string, policies: Record<string, string>, record: () => void): Promise<void> {
  if (!(name in policies)) {
    policies[name] = await docker.restartPolicy(name);
    record();
  }
  if (policies[name] !== 'no') await docker.setRestartPolicy(name, 'no');
}

/**
 * R05 P2-3: gives each container in `policies` its restart policy back; returns what failed, one line each. R07 round 3
 * P2-2: each entry given back is deleted from `policies`, so what is left is exactly what still holds a pinned `no`
 * (a later failure must not re-pin it reading that `no` as the original).
 */
export async function restoreRestartPolicies(docker: DockerApi, policies: Record<string, string> | undefined): Promise<string[]> {
  const failed: string[] = [];
  for (const [name, policy] of Object.entries(policies ?? {})) {
    const ok = policy === 'no' || (await docker.setRestartPolicy(name, policy).then(
      () => true,
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // A container removed since (compose down, a recreate) has no policy left to give back.
        if (/no such container/i.test(msg)) return true;
        failed.push(`${name} (${policy}): ${msg}`);
        return false;
      },
    ));
    if (ok) delete policies![name];
  }
  return failed;
}

/**
 * R05: clears a stack's hold, the one way both clear routes do it: the restart policies the hold recorded go back first,
 * then the hold. Returns the policies that could not be given back (the hold is cleared anyway; the caller says so).
 */
export async function clearHold(db: QuietusDB, docker: DockerApi, stackName: string): Promise<string[]> {
  const hold = db.getStack(stackName)?.hold;
  if (!hold) return [];
  const failed = await restoreRestartPolicies(docker, hold.restartPolicies);
  db.setStackHold(stackName, null);
  return failed;
}

/** The repository and snapshot ID of a Restic backup location (`restic://<repo>#<id>`); older records lack the ID. */
function resticSnapshot(location: string): { repo: string; id: string } | null {
  const m = /^restic:\/\/(.*)#([^#]*)$/.exec(location);
  return m && SNAPSHOT_ID.test(m[2]!) ? { repo: m[1]!, id: m[2]! } : null;
}

/**
 * How many restore points `stack` keeps: its own retentionCount (guarded on a protected stack), else the default.
 * One number for the plain backups and the Restic snapshots pruneRetention forgets by ID.
 */
export function retentionKeep(stack: Pick<StackRecord, 'retentionCount'>, settings: Pick<QuietusSettings, 'defaultRetentionCount'>): number {
  return Math.max(1, stack.retentionCount || settings.defaultRetentionCount);
}

function findFirstArtifact(dir: string): string | null {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && /\.(tar\.zst|tar\.gz|sql\.zst|sql)$/.test(entry.name)) return full;
    if (entry.isDirectory()) {
      const nested = findFirstArtifact(full);
      if (nested) return nested;
    }
  }
  return null;
}

/** The first file called `name` under `dir` (R07: the manifest of a backup Restic restored into a temp folder). */
function findNamed(dir: string, name: string): string | null {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const nested = findNamed(full, name);
      if (nested) return nested;
    }
  }
  return null;
}

function computeSize(p: string): number {
  try {
    const st = fs.statSync(p);
    if (st.isFile()) return st.size;
    if (st.isDirectory()) {
      return fs.readdirSync(p).reduce((sum, f) => sum + computeSize(path.join(p, f)), 0);
    }
  } catch {
    // ignore
  }
  return 0;
}
