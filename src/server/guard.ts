import path from 'node:path';
import type { QueueItem, StackRecord, TrustedWriter, WorkLogEntry } from '../shared/types.js';
import { ADMIN_STACK_FIELDS, invalidFieldRefusal, invalidStackField, refuseStackFields } from './body-schemas.js';
import { isInsideDir, overrideInsideOwnFolder, resolveHostPath, type HostPath } from './compose-args.js';
import type { QuietusDB } from './db.js';
import { changesLabelledField } from './label-config.js';

/** What a caller is about to do to a stack (C02). */
export type GuardAction =
  | 'update'
  | 'auto-update'
  | 'compose-up'
  | 'stop'
  | 'down'
  | 'restart'
  | 'purge'
  | 'restore'
  | 'file-write'
  | 'image-remove'
  | 'label-recreate'
  | 'exec'
  | 'tag-remove-protected'
  | 'backup-policy'
  | 'rehearse'
  | 'backup'
  | 'agent-job'
  | 'read';

/** Who is asking: the signed-in admin (UI), an operator API key, a sandboxed agent, or Quietus on its own. */
export type GuardActor = NonNullable<QueueItem['actor']>;

export type GuardResult = { ok: true } | { ok: false; status: 403 | 409; reason: string };

export const CONFIRM_REASON = 'type the stack name to confirm';

const ALWAYS_OK: ReadonlySet<GuardAction> = new Set(['read', 'backup', 'rehearse']);

export function isProtected(stack: Pick<StackRecord, 'tags'>): boolean {
  return stack.tags.includes('protected');
}

/**
 * The one rule for the `protected` tag (C02). Pure: the caller logs a refusal with `logRefusal`.
 * An unprotected stack is always ok; on a protected one only the admin changes anything, and most changes need the
 * stack's name typed (`confirmName`). Nobody execs into a protected stack; an operator may restart it.
 * 0.3.1: Quietus itself (its scheduler and the watchers) installs what `auto-minor` lets through: decideUpdateAction calls
 * only a small step an auto-update there. On every other tier a protected stack's updates wait for the admin.
 */
export function guardStack(stack: StackRecord, action: GuardAction, actor: GuardActor, confirmName?: string): GuardResult {
  if (!isProtected(stack) || ALWAYS_OK.has(action)) return { ok: true };
  if (action === 'exec') return { ok: false, status: 403, reason: `${stack.name} is protected: no exec, for anyone` };
  if (action === 'restart' && (actor === 'admin' || actor === 'operator')) return { ok: true };
  if (action === 'auto-update' && stack.tier === 'auto-minor' && (actor === 'scheduler' || actor === 'watcher')) return { ok: true };
  if (actor !== 'admin' || action === 'auto-update') {
    return { ok: false, status: 403, reason: `${stack.name} is protected: ${action} needs the admin in the Quietus UI` };
  }
  if (confirmName !== stack.name) return { ok: false, status: 409, reason: CONFIRM_REASON };
  return { ok: true };
}

/** Why no agent job is queued on a protected stack (C02 fix round, P2): the same words at enqueue and in the worker. */
export function protectedJobReason(name: string): string {
  return `${name} is protected: Quietus does not start an agent job on it (every action the agent could take is refused)`;
}

/** Writes one refusal to the work log: who asked, what for, and why not. */
export function logRefusal(
  db: { addWorkLog(input: Omit<WorkLogEntry, 'id' | 'createdAt' | 'actorDetail'>): WorkLogEntry },
  stack: StackRecord,
  action: GuardAction,
  actor: GuardActor,
  reason: string,
): void {
  db.addWorkLog({
    queueId: null,
    stackName: stack.name,
    actor: actor === 'agent' ? 'agent' : actor === 'admin' || actor === 'operator' ? 'user' : 'quietus',
    provider: null,
    outcome: 'declined',
    summary: `Refused ${action} on protected stack ${stack.name} (${actor})`,
    details: reason,
  });
}

/** guardStack plus the log line: null when allowed, else the status and JSON body to return. */
export function enforceGuard(
  db: Parameters<typeof logRefusal>[0],
  stack: StackRecord,
  action: GuardAction,
  actor: GuardActor,
  confirmName?: string,
): { status: 403 | 409; body: { error: string; code: 'protected' | 'confirm-name'; reason: string; stack: string; action: GuardAction } } | null {
  const g = guardStack(stack, action, actor, confirmName);
  if (g.ok) return null;
  logRefusal(db, stack, action, actor, g.reason);
  // stack and action let the UI's typed-name dialog say what is about to happen.
  return { status: g.status, body: { error: g.reason, code: g.status === 409 ? 'confirm-name' : 'protected', reason: g.reason, stack: stack.name, action } };
}

/**
 * True when the patch drops `protected` from a stack that has it. Any `tags` that is not a list holding
 * `protected` counts as dropping it (a string, null or an object would otherwise be stored as the tags).
 */
export function removesProtected(stack: Pick<StackRecord, 'tags'>, patch: object): boolean {
  if (!isProtected(stack) || !('tags' in patch)) return false;
  const tags = (patch as { tags?: unknown }).tags;
  return !(Array.isArray(tags) && tags.includes('protected'));
}

/** Stack fields that decide what Quietus runs or which file it treats as the stack's (C02 fix round, ROOT A). */
export const GUARDED_FIELDS = ['customBackupCmd', 'customRestoreCmd', 'backupDriver', 'composeOverride'] as const;

/** C02 round 3: the backup schedule and restore-point count; fewer restore points means the next prune deletes some. */
export const BACKUP_POLICY_FIELDS = ['retentionCount', 'backupSchedule'] as const;

/** X02: true when the list holds both `protected` and `blue-green`, which cancel each other out. */
export const conflictingTags = (tags: readonly unknown[]): boolean => tags.includes('protected') && tags.includes('blue-green');

/** Why `tags` is not a list of plain strings (trimmed, 1-64 characters, no control characters), else null. */
export function invalidTags(tags: unknown): string | null {
  if (!Array.isArray(tags)) return 'tags must be a list of strings';
  // The message says which one by its place in the list and never repeats what was sent.
  // eslint-disable-next-line no-control-regex
  const at = tags.findIndex((t) => typeof t !== 'string' || t === '' || t !== t.trim() || t.length > 64 || /[\u0000-\u001f\u007f]/.test(t));
  return at < 0 ? null : `tag ${at + 1} of ${tags.length} is not a plain tag (a string of 1 to 64 characters, no surrounding spaces or control characters)`;
}

/**
 * The guard action a stack patch needs on a protected stack, or null when it changes nothing guarded: dropping
 * `protected`, a GUARDED_FIELDS value, or (C02 round 3) a lower retention count or any backup schedule change.
 */
export function protectedChange(stack: StackRecord, patch: object): GuardAction | null {
  if (!isProtected(stack)) return null;
  if (removesProtected(stack, patch)) return 'tag-remove-protected';
  const p = patch as Record<string, unknown>;
  const changed = GUARDED_FIELDS.some((f) => f in p && (p[f] ?? null) !== (stack[f] ?? null));
  // R07 round 3 P1-2: the set of backup:skip= tags decides which folders a backup leaves out, as backupDriver does.
  if (changed || ('tags' in p && skipTagSet(p.tags) !== skipTagSet(stack.tags))) return 'file-write';
  // A raised retention count keeps more restore points, so only a lower (or non-numeric) one is guarded.
  const r = p.retentionCount;
  const fewer = 'retentionCount' in p && !(typeof r === 'number' && r >= stack.retentionCount);
  const schedule = 'backupSchedule' in p && p.backupSchedule !== stack.backupSchedule;
  return fewer || schedule ? 'backup-policy' : null;
}

/** The stack's backup:skip= tags as one comparable string (order and repeats do not count). */
export const skipTagSet = (tags: unknown): string =>
  JSON.stringify([...new Set((Array.isArray(tags) ? tags : []).filter((t) => typeof t === 'string' && t.startsWith('backup:skip=')))].sort());

type StackPatch = Parameters<QuietusDB['updateStack']>[1];

/**
 * The one way a caller-supplied stack patch reaches the database (C02 fix round, ROOT A): the UI and operator PATCH,
 * bulk policy. Bad tags or a compose override outside the stack's own folder are 400 for every stack; on a protected
 * stack, removing `protected` or changing a GUARDED_FIELDS value goes through the guard (admin plus the typed name;
 * operator and agent refused). db.updateStack refuses the same changes without `guardChecked`, so a new caller that
 * skips this fails closed.
 */
export function updateStackGuarded(
  db: QuietusDB,
  stacksDir: string,
  name: string,
  body: unknown,
  actor: GuardActor,
  confirmName?: string,
  /** R09: the fields this caller may set (an operator key passes its scope's list). */
  allowed: readonly string[] = ADMIN_STACK_FIELDS,
): { ok: true; stack: StackRecord } | { ok: false; status: 400 | 403 | 404 | 409; body: Record<string, unknown> } {
  // R09: a body is an object carrying only fields its caller may set; anything else is 400 naming the field, before
  // any guard question. pendingUpdate, failedUpdates and hold are in nobody's list.
  const notAllowed = refuseStackFields(body, actor === 'admin' ? [...allowed, 'confirmName'] : allowed);
  if (notAllowed) return { ok: false, status: 400, body: { ...notAllowed } };
  const patch = { ...(body as Record<string, unknown>) };
  delete patch.confirmName; // the typed name travels with the request, never into the stack record
  if ('tags' in patch) {
    const bad = invalidTags(patch.tags);
    if (bad) return { ok: false, status: 400, body: { ...invalidFieldRefusal('tags'), error: bad } };
  }
  const override = patch.composeOverride;
  if (override !== undefined && override !== null && (typeof override !== 'string' || !overrideInsideOwnFolder(stacksDir, name, override))) {
    return { ok: false, status: 400, body: { ...invalidFieldRefusal('composeOverride'), error: `The compose override must be a file inside ${path.join(stacksDir, name)}: a stack only acts on itself` } };
  }
  for (const f of ['customBackupCmd', 'customRestoreCmd', 'backupDriver'] as const) {
    if (f in patch && patch[f] !== null && typeof patch[f] !== 'string') return { ok: false, status: 400, body: { ...invalidFieldRefusal(f), error: `${f} must be a string` } };
  }
  const before = db.getStack(name);
  if (!before) return { ok: false, status: 404, body: { error: 'stack-not-found' } };
  // X02: `protected` turns the blue-green shortcut off, so a change that sets both is refused. A stack that already
  // has both (stored before this rule) can keep them: only a patch that introduces the pair is a 400, on a protected
  // stack too (adding tags is not a guarded change, so nothing else stops it).
  if (Array.isArray(patch.tags) && conflictingTags(patch.tags) && !conflictingTags(before.tags)) {
    return { ok: false, status: 400, body: { ...invalidFieldRefusal('tags'), error: 'protected turns blue-green off; remove one of the two tags' } };
  }
  // U07: a field a compose label sets changes in the compose file only, or the next sync would put it back.
  const labelled = changesLabelledField(before, patch);
  if (labelled) {
    return { ok: false, status: 409, body: { error: `${name}'s compose file sets this with the label ${labelled.label}. Change or remove the label there, then recreate the stack.`, code: 'set-by-label', field: labelled.field, label: labelled.label } };
  }
  // 0.3.1: the tier decides whether a protected stack updates by itself, so only the admin picks it.
  if (isProtected(before) && actor !== 'admin' && 'tier' in patch && patch.tier !== before.tier) {
    const reason = `${name} is protected: only the admin in the Quietus UI changes how it updates`;
    logRefusal(db, before, 'update', actor, reason);
    return { ok: false, status: 403, body: { error: reason, code: 'protected', reason, stack: name, action: 'update' } };
  }
  const action = protectedChange(before, patch);
  const refused = action ? enforceGuard(db, before, action, actor, confirmName) : null;
  if (refused) return { ok: false, status: refused.status, body: refused.body };
  // R09: each value has the shape the database stores (after the guard: a guarded change is refused as one, whatever its value).
  const badField = invalidStackField(patch, Object.keys(patch));
  if (badField) return { ok: false, status: 400, body: { ...invalidFieldRefusal(badField) } };
  const stack = db.updateStack(name, patch as StackPatch, { guardChecked: true });
  if (stack && !isProtected(before) && isProtected(stack)) protectedTagRecheck(db, stacksDir, stack);
  return stack ? { ok: true, stack } : { ok: false, status: 404, body: { error: 'stack-not-found' } };
}

/**
 * C05 round 5 P3(3): a stack just tagged protected. The running containers of every other stack are judged as if they
 * started now (their bind mounts and volumes, read-only kept); each one that would be refused gets a work-log note
 * under its own stack. Nothing is stopped: the tag guards the next start, and the operator decides about this one.
 * ponytail: local only (round 6 P3-1). Paths resolve as Quietus sees them, with no host check: this runs inside the
 * synchronous PATCH, and the host check is an async container run. In a container, a host link outside Quietus's
 * mounts (or above its same-path mount) is compared as text here, so a container reaching protected data only
 * through such a link gets no note; the next start of that stack runs the full check and is refused. README says so.
 */
export function protectedTagRecheck(db: Pick<QuietusDB, 'listStacks' | 'addWorkLog' | 'getSettings'>, stacksDir: string, tagged: StackRecord): string[] {
  const noted: string[] = [];
  const { trustedWriters } = db.getSettings();
  for (const s of db.listStacks()) {
    if (s.name === tagged.name) continue;
    for (const c of s.containers) {
      const binds = c.mounts.filter((m) => m.type === 'bind').map((m) => m.source);
      const volumes = c.mounts.filter((m) => m.type === 'volume').map((m) => ({ name: volumeName(m.source), project: '' }));
      const readOnly = new Set(c.mounts.filter((m) => m.readOnly).map((m) => (m.type === 'volume' ? volumeName(m.source) : m.source)));
      const { refusal } = protectedResourceRefusal(s.name, stacksDir, [tagged], volumes, binds, new Map(), readOnly, { trustedWriters });
      if (!refusal) continue;
      noted.push(c.name);
      db.addWorkLog({
        queueId: null,
        stackName: s.name,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `${c.name} (stack ${s.name}) is left running, but its next start would be refused now that ${tagged.name} is protected`,
        details: refusal.replace(/ Nothing was started\.$/, ''),
      });
    }
  }
  return noted;
}

/**
 * Boot check (ROOT B): a compose override stored before overrides had to stay in the stack's own folder. It is
 * ignored from now on (resolveStackComposePath) and kept as stored; each one gets a work-log line. Returns the stacks.
 */
export function reportForeignOverrides(db: Pick<QuietusDB, 'listStacks' | 'addWorkLog'>, stacksDir: string): string[] {
  const found: string[] = [];
  for (const s of db.listStacks()) {
    if (!s.composeOverride || overrideInsideOwnFolder(stacksDir, s.name, s.composeOverride)) continue;
    found.push(s.name);
    db.addWorkLog({
      queueId: null,
      stackName: s.name,
      actor: 'quietus',
      provider: null,
      outcome: 'error',
      summary: `Ignoring the compose override of ${s.name}: ${s.composeOverride} is outside its folder`,
      details: `A stack only acts on itself, so Quietus uses ${s.name}'s own compose file in ${path.join(stacksDir, s.name)}. The stored override was kept, not deleted; change or clear it in the stack's settings.`,
    });
  }
  return found;
}

const SHARED_HOST_PATHS = ['/etc', '/usr', '/lib', '/proc', '/sys', '/dev', '/run', '/var/run', '/var/lib/docker', '/tmp'];

/** A volume mount's name from its source (`/var/lib/docker/volumes/<name>/_data`). */
const volumeName = (source: string): string => path.basename(source.replace(/\/_data\/?$/, ''));

/** Names of the volumes a stack's containers mount (`/var/lib/docker/volumes/<name>/_data`). */
const mountedVolumes = (p: StackRecord): string[] =>
  p.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'volume').map((m) => volumeName(m.source)));

/**
 * What a protected stack's resolved compose config declares (its volumes, and the bind sources it mounts writable),
 * or why it was never read (protectedDeclared). `stale` is set when the config cannot be read now and this is the
 * last good set, persisted from an earlier read: it is used, with a warning.
 */
export type ProtectedDeclared =
  | { volumes: ReadonlySet<string>; binds: readonly string[]; stale?: { error: string; readAt: string } }
  | { error: string };

/**
 * The host paths that are a protected stack's data before symlinks resolve: its containers' writable bind sources and
 * its config's binds. The guard compares against these, and docker.ts / compose.ts send the ones Quietus cannot see
 * to the host check (resolveOnHost) first, so both use one list (C05 round 5 P2-2).
 */
export const protectedDataSources = (p: StackRecord, cfg?: ProtectedDeclared): string[] => [
  ...p.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'bind' && !m.readOnly).map((m) => m.source)),
  ...(cfg && !('error' in cfg) ? cfg.binds : []),
];

/**
 * Every protected-side path the guard compares against for a start (C05 round 6 P2): the stacks root, each other
 * protected stack's folder and its data. docker.ts / compose.ts send these with the starter's binds to the one host
 * check, so a host link above Quietus's same-path mount is resolved on both sides alike.
 */
export const protectedComparePaths = (stacksDir: string, others: readonly StackRecord[], declared?: ReadonlyMap<string, ProtectedDeclared>): string[] =>
  others.length ? [stacksDir, ...others.flatMap((p) => [path.join(stacksDir, p.name), ...protectedDataSources(p, declared?.get(p.name))])] : [];

/** A work-log line the guard asks its caller to write: `stackName` is the stack it is filed under. */
export interface GuardNote {
  stackName: string;
  outcome: 'info' | 'error';
  summary: string;
  details: string | null;
}

/** Files a guard note in the admin work log, as Quietus. */
export const fileGuardNote =
  (db: Pick<QuietusDB, 'addWorkLog'>) =>
  (n: GuardNote): void =>
    void db.addWorkLog({ queueId: null, stackName: n.stackName, actor: 'quietus', provider: null, outcome: n.outcome, summary: n.summary, details: n.details });

/**
 * Why a stack may not use these volumes or bind sources, or null (C02 fix round, P2). A protected stack's volume is
 * one of its compose project (Docker's own label), one its containers mount, or one its resolved compose config
 * declares (`declared`, by stack: external and hand-made ones too); never a guess from the name. A bind source is
 * refused when it is a protected stack's folder or one of its bind sources (its containers' mounts, and its
 * config's binds, so a down stack's outside folder still counts), or lies inside one; every path is compared after
 * symlinks resolve. A bind of a parent of the data (`/:/rootfs:ro`, a disk root) is allowed read-only only (P2-1
 * below); since round 5 that includes the stacks root. A protected stack whose config was never read refuses every start with a bind
 * or volume: fail closed, since its data is unknown (the compose error goes to its own work log, never into the
 * refusal another stack's caller sees). No confirm path: removing the tag is the admin's way to allow it.
 *
 * C05 P1-1: a mount the starting stack makes read-only only (`readOnly`: raw bind sources and volume names, from
 * configResources) cannot change the data, so it is allowed with an info note filed under the reader. The protected
 * stack's compose folder itself stays refused even read-only: it holds its .env. A protected stack's own read-only
 * mounts are not its data.
 *
 * C05 round 3:
 * - P2-1 (widened in round 4): a NON-protected stack may bind a strict parent of a protected stack's data or folder
 *   (a disk root, `/`, `/home`, any parent of the stacks root) only read-only, with the note; writable is refused,
 *   naming the protected stack, whether the data sits outside the stacks root or inside the stack's folder. No
 *   exception since round 5 (P1-1): a manager binding exactly the stacks root writable is refused unless it is tagged
 *   protected itself. A sibling's own folder is not a parent and is unaffected. A protected stack's own start keeps the rule above (a
 *   parent of another protected stack's data is allowed under its own confirm), and Quietus itself is not a managed
 *   stack. volumes_from mounts of a container in no compose project (no owner) reach this as binds, so the same
 *   rule judges them path by path.
 * - R34: `trustedWriters` are the pairs the owner set (Settings, Trusted writers). A mount the rules above refuse passes,
 *   with a note, when this stack is listed for that protected stack, or for a path that is the mount or holds it. A
 *   path pair covers binds only (a volume or volumes_from needs the stack's name). It never covers what could not be
 *   checked: an unresolvable path or a protected config never read stays refused.
 * - P1-1: `volumesFrom` lists the containers whose mounts the stack takes; one owned by a protected stack is refused
 *   unless taken read-only (`:ro`, then the note). Its mounts also reach this check as binds and volumes (docker.ts).
 * - P2-2: every path goes through `resolve` (resolveHostPath: the one resolver restores use too). A bind Quietus
 *   cannot resolve (a loop, EACCES) is refused while a protected stack exists; otherwise both its raw and resolved
 *   path are compared, and either one inside protected data refuses or notes.
 * - Round 5 P2-2: in a container, `resolve` answers paths Quietus cannot see from one read-only host check
 *   (hostResolver + DockerClient.resolveOnHost) on both sides, the starter's binds and the protected data. A path it
 *   could not resolve (helper failed, timed out, a loop) refuses a WRITABLE bind naming the path; a read-only one
 *   starts with a note.
 *
 * Every caller (C05 round 4): two direct calls, and every start reaches one of them. Since round 6 the host check
 * runs once per start that has a bind while another stack is protected (protectedComparePaths), none without a bind.
 * | Direct caller                                  | Reached from                                                         |
 * |------------------------------------------------|----------------------------------------------------------------------|
 * | compose.ts createValidatedStack (before files) | UI POST /stacks, operator POST /stacks                               |
 * | docker.ts refuseForeignVolumes, in startChecks | composeUp and composeCleanOrphans, so: UI hold/clear, lifecycle up / |
 * |   (before every `compose up`)                  | clean-orphans, file save + redeploy, label macro recreate, POST      |
 * |                                                | /stacks deploy; operator POST /stacks and /stacks/:name/up or      |
 * |                                                | clean-orphans; agent /action up; updater apply and rollback          |
 * Exempt (round 6 P3-5): the rehearsal runner's own `compose up` (rehearsal/runner.ts, the `up` helper) starts the
 * COPY, whose compose file buildCopyDefinition writes: every mount is replaced by a bind inside the rehearsal's scratch
 * folder or a fresh qreh-<id> volume (it throws on anything else), and the live data is copied in by helpers that bind
 * it read-only; the only host path left is the socket proxy's docker.sock, read-only. No stack's live path is mounted
 * writable, so there is nothing to check; the rehearsal of a protected stack is itself guarded (runner.ts, before copy).
 * Not guarded (round 5 P3): per-container start / restart (UI and operator) and compose restart restart containers
 * Docker already created with their mounts; nothing new is mounted, so there is nothing to check. Adding the
 * `protected` tag instead re-checks the running containers of other stacks (protectedTagRecheck): a note per
 * container that would now be refused, never a stop.
 * ponytail: paths are compared after symlinks resolve, at check time; a link swapped between this check and Docker's
 * mount (TOCTOU) is not caught. Closing it needs the mount made by Quietus from an opened fd, which Compose cannot do.
 * ponytail: `readOnly` means Compose's `:ro` or `read_only: true` as configResources reads it; `:ro,z` is read-only
 * too, but its z/Z still makes Docker relabel the host folder for SELinux (a metadata change, not the data), which this
 * guard does not stop.
 */
export function protectedResourceRefusal(
  stackName: string,
  stacksDir: string,
  protectedStacks: readonly StackRecord[],
  volumes: ReadonlyArray<{ name: string; project: string }>,
  binds: readonly string[],
  declared: ReadonlyMap<string, ProtectedDeclared> = new Map(),
  readOnly: ReadonlySet<string> = new Set(),
  opts: { resolve?: (p: string) => HostPath; volumesFrom?: ReadonlyArray<{ container: string; owner: string | null; readOnly: boolean }>; trustedWriters?: readonly TrustedWriter[] } = {},
): { refusal: string | null; notes: GuardNote[] } {
  const notes: GuardNote[] = [];
  const refuse = (refusal: string) => ({ refusal, notes });
  const resolve = opts.resolve ?? ((p: string) => resolveHostPath(p, null));
  const real = (p: string) => resolve(p).path;
  const from = opts.volumesFrom ?? [];
  const starterProtected = protectedStacks.some((p) => p.name === stackName);
  // C05 round 6 P2: the root and each protected folder resolve through `resolve` too (not realish alone), so a host
  // link above Quietus's same-path mount is followed on the protected side as on the starter's.
  const root = real(stacksDir);
  const mine = binds.map((raw) => {
    const r = resolve(raw);
    const norm = path.posix.resolve('/', raw);
    return { raw, unresolvable: 'unresolvable' in r ? r.unresolvable : null, paths: [...new Set([r.path, norm])] };
  });
  const reads = (what: string, owner: string) =>
    notes.push({
      stackName,
      outcome: 'info',
      summary: `${stackName} mounts ${what} read-only; it holds data of ${owner}, which is protected. Allowed: a read-only mount cannot change that data.`,
      details: null,
    });
  const trusted = (opts.trustedWriters ?? []).filter((w) => w.writer === stackName).map((w) => w.target);
  /** R34: true, with a note, when the owner listed this stack as a writer of `owner` or (a bind) of a path at or above `at`. */
  const mayWrite = (what: string, owner: string, at?: string): boolean => {
    const target = trusted.find((t) => t === owner || (at !== undefined && t.startsWith('/') && (at === t || isInsideDir(t, at))));
    if (target === undefined) return false;
    notes.push({
      stackName,
      outcome: 'info',
      summary: `${stackName} mounts ${what}, which holds data of ${owner}, and ${owner} is protected. Allowed: Settings lists ${stackName} as a trusted writer of ${target}.`,
      details: null,
    });
    return true;
  };
  for (const p of protectedStacks) {
    if (p.name === stackName) continue;
    const decl = declared.get(p.name);
    if (decl && 'error' in decl) {
      if (!volumes.length && !binds.length && !from.length) continue;
      notes.push({
        stackName: p.name,
        outcome: 'error',
        summary: `Quietus has never read ${p.name}'s compose config, so every start of another stack with a bind or volume is blocked until it is fixed`,
        details: decl.error,
      });
      return refuse(
        `${stackName} cannot be checked against ${p.name}: Quietus has never read ${p.name}'s compose config, and ${p.name} is protected. ` +
          `All other starts with a bind or volume are blocked until ${p.name}'s compose file is fixed or its protected tag is removed. Nothing was started.`,
      );
    }
    const cfg = decl ?? { volumes: new Set<string>(), binds: [] };
    if (cfg.stale && (volumes.length || binds.length || from.length)) {
      notes.push({
        stackName: p.name,
        outcome: 'error',
        summary: `${p.name}'s compose config cannot be read; other stacks are checked against the last good one (read ${cfg.stale.readAt})`,
        details: cfg.stale.error,
      });
    }
    for (const v of from.filter((f) => f.owner === p.name)) {
      if (!v.readOnly && mayWrite(`everything ${v.container} mounts (volumes_from)`, p.name)) continue;
      if (!v.readOnly) return refuse(`${stackName} would take the mounts of ${v.container} (volumes_from), which holds data of ${p.name}, and ${p.name} is protected. Nothing was started.`);
      reads(`the mounts of ${v.container} (volumes_from)`, p.name);
    }
    const theirs = new Set([...mountedVolumes(p), ...cfg.volumes]);
    for (const vol of volumes.filter((v) => v.project === p.name || theirs.has(v.name))) {
      if (!readOnly.has(vol.name) && mayWrite(`the volume ${vol.name}`, p.name)) continue;
      if (!readOnly.has(vol.name)) return refuse(`${stackName} would use the volume ${vol.name}, which belongs to ${p.name}, and ${p.name} is protected. Nothing was started.`);
      reads(`the volume ${vol.name}`, p.name);
    }
    const ownRaw = protectedDataSources(p, cfg);
    // C05 round 5 P2-2: protected data Quietus could not resolve (the host check failed) cannot be compared, so no
    // writable bind may start beside it (fail closed); read-only ones get a note.
    const lost = ownRaw.flatMap((d) => {
      const r = resolve(d);
      return 'unresolvable' in r ? [`${p.name}'s data ${d} could not be resolved: ${r.unresolvable}`] : [];
    })[0];
    const own = ownRaw.map(real);
    // ponytail: host system paths many stacks share (/etc/localtime, the Docker socket) are not the stack's data, and
    // neither is the stacks root or a parent of it (a protected manager's /opt/stacks, a monitor's /): those would
    // make every stack's folder look like its data.
    const data = own.filter((d) => !SHARED_HOST_PATHS.some((s) => d === s || isInsideDir(s, d)) && !(d === root || isInsideDir(d, root)));
    const folder = real(path.join(stacksDir, p.name));
    const under = (d: string, b: string) => d === b || isInsideDir(d, b);
    for (const b of mine) {
      const ro = readOnly.has(b.raw);
      const why = b.unresolvable ?? lost ?? null;
      if (why !== null) {
        // C05 round 5 P2-2: writable is refused (fail closed); read-only cannot change the data, so it starts with a note.
        if (!ro) {
          return refuse(
            `${stackName} would mount ${b.raw}, which passes through a path Quietus cannot resolve (${why}), so it cannot be checked against ${p.name}, which is protected. Nothing was started.`,
          );
        }
        notes.push({
          stackName,
          outcome: 'info',
          summary: `${stackName} mounts ${b.raw} read-only; Quietus could not resolve it (${why}), so it was not checked against ${p.name}, which is protected. Allowed: a read-only mount cannot change that data.`,
          details: null,
        });
        continue;
      }
      for (const at of b.paths) {
        const inside = data.some((d) => under(d, at));
        // P2-1, round 4: a strict parent of the data or of the protected folder, wherever it sits (`/`, `/home`, any
        // parent of the stacks root). Round 5 P1-1: the stacks root itself too; a manager that needs it writable is
        // tagged protected (the starter's own protection skips this rule).
        const parent = !starterProtected && [...data, folder].some((d) => isInsideDir(at, d));
        if (under(folder, at) || ((inside || parent) && !ro)) {
          if (mayWrite(at, p.name, at)) continue;
          return refuse(`${stackName} would mount ${at}, which holds data of ${p.name}, and ${p.name} is protected. Nothing was started.`);
        }
        if (inside || parent) {
          reads(at, p.name);
          break;
        }
      }
    }
  }
  return { refusal: null, notes };
}

/** Compose lifecycle op -> guard action; `pull` only fetches images and is not guarded. */
export const LIFECYCLE_ACTION: Readonly<Record<string, GuardAction | undefined>> = {
  up: 'compose-up',
  recreate: 'compose-up',
  stop: 'stop',
  down: 'down',
  restart: 'restart',
  'clean-orphans': 'down',
};
