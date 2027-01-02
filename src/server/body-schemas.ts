import path from 'node:path';
import { z } from 'zod';
import { addressesShape } from './link/wire.js';
import { MACHINE_LEVELS } from '../shared/machine-levels.js';
import type { OperatorApiScope, QuietusSettings, StackRecord } from '../shared/types.js';

/**
 * R09: the one place a request body's shape is decided. Every stack PATCH (UI, operator key, bulk policy), the
 * settings PATCH and config import check against these, and db.updateStack checks its merged row against the same
 * stack shape as the last line of defence. A refusal names the field and never repeats the value that was sent.
 */

const text = z.string();
const textOrNull = z.string().nullable();
const commandOrNull = z.string().max(4000).nullable();
/** A lookup by a key the caller chose: only the table's own entries count (never constructor, toString, __proto__). */
const own = <T>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const count = z.number().int().min(0).max(1_000_000);
const amount = z.number().finite().min(0);

/** A regex the monitor can compile: a bad one used to throw on every health tick. */
const regexOrNull = z
  .string()
  .max(2000)
  .refine((s) => {
    try {
      new RegExp(s);
      return true;
    } catch {
      return false;
    }
  })
  .nullable();

/** Stack fields a caller may set, each with the shape the database stores. */
const WRITABLE_STACK_SHAPE = {
  tier: z.enum(['unassigned', 'auto-all', 'auto-minor', 'agent-only', 'pinned']),
  tags: z.array(text),
  apiTier: z.enum(['L0', 'L1', 'L2', 'L3']),
  composeOverride: textOrNull,
  backupDriver: z.enum(['auto', 'postgres', 'mysql', 'sqlite', 'volume-tar', 'custom', 'none']),
  backupSchedule: z.enum(['off', 'every-12h', 'daily-03', 'weekly-sun-03']),
  customBackupCmd: commandOrNull,
  customRestoreCmd: commandOrNull,
  retentionCount: count,
  httpProbeUrl: z.string().max(2000).nullable(),
  logRegex: regexOrNull,
  startupGraceSec: amount,
  failureThreshold: z.number().int().min(1).max(1000),
  runbook: z.string().max(20_000),
} satisfies { [K in keyof StackRecord]?: z.ZodTypeAny };

export type WritableStackField = keyof typeof WRITABLE_STACK_SHAPE;

/** Stack fields only Quietus itself writes (the watcher, the updater, the scheduler). No request body may carry them. */
const SERVER_STACK_SHAPE = {
  lastScheduledBackupAt: textOrNull,
  pendingUpdate: z.object({ newTag: text }).passthrough().nullable(),
  pendingUpdates: z.array(z.object({ serviceName: text, newTag: text }).passthrough()),
  failedUpdates: z.array(z.object({ serviceName: text, tag: text }).passthrough()),
  briefings: z.array(z.object({ serviceName: text, newTag: text, verdict: text, why: text }).passthrough()),
  skippedUpdates: z.array(z.object({ update: z.object({ serviceName: text, newTag: text }).passthrough(), reason: text, reviewOn: text }).passthrough()),
} satisfies { [K in keyof StackRecord]?: z.ZodTypeAny };

const STORED_STACK_SHAPE: Record<string, z.ZodTypeAny> = { ...WRITABLE_STACK_SHAPE, ...SERVER_STACK_SHAPE };

/** Every field the admin session may set on a stack. */
export const ADMIN_STACK_FIELDS = Object.keys(WRITABLE_STACK_SHAPE) as WritableStackField[];

/** The fields an operator key may set, by scope: a key changes only what its scope names. */
export const OPERATOR_STACK_FIELDS: Record<OperatorApiScope, readonly WritableStackField[]> = {
  read: [],
  'tags-and-tiers': ['tier', 'tags'],
  'lifecycle-ops': ['tier', 'tags'],
  'full-access': ADMIN_STACK_FIELDS,
};

/** What an export carries beside the writable fields. An import reads `name` and never writes the rest. */
const IMPORT_IGNORED_STACK_FIELDS = ['name', 'composeFile', 'containers', 'updatedAt', 'confirmedForeignVolumes', 'hold', 'operatorStopped', 'labelFields', 'labelTags', 'labelWarnings', ...Object.keys(SERVER_STACK_SHAPE)];

export interface BodyRefusal {
  error: string;
  code: 'body-must-be-an-object' | 'field-not-allowed' | 'invalid-field';
  field?: string;
}

const notAllowed = (field: string, where = ''): BodyRefusal => ({ error: `Refused${where}: "${field}" is not a field this request may set`, code: 'field-not-allowed', field });
const invalid = (field: string, where = ''): BodyRefusal => ({ error: `Refused${where}: "${field}" has a value Quietus cannot store`, code: 'invalid-field', field });
export const invalidFieldRefusal = (field: string): BodyRefusal => invalid(field);
const NOT_OBJECT: BodyRefusal = { error: 'Refused: the request body must be a JSON object', code: 'body-must-be-an-object' };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The first key of `body` outside `allowed`, as a refusal; null when the body is an object with only allowed keys. */
export function refuseStackFields(body: unknown, allowed: readonly string[]): BodyRefusal | null {
  if (!isObject(body)) return NOT_OBJECT;
  const field = Object.keys(body).find((k) => !allowed.includes(k));
  return field === undefined ? null : notAllowed(field);
}

/** The first of `fields` whose value in `record` is not the shape the database stores, or null. */
export function invalidStackField(record: object, fields: readonly string[]): string | null {
  const r = record as Record<string, unknown>;
  return fields.find((f) => own(STORED_STACK_SHAPE, f)?.safeParse(r[f]).success === false) ?? null;
}

const webhookStatus = z.object({ ok: z.boolean(), at: text, message: text }).strict().nullable();
const texts = z.array(text);
/** R34: a stack name, and a stack name or an absolute path with nothing to resolve (`..`, `//`), so what is shown is what is matched. */
const stackName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const trustedWriter = z
  .object({
    writer: z.string().regex(stackName),
    target: z.string().refine((t) => stackName.test(t) || (t.startsWith('/') && t.length <= 4096 && path.posix.resolve(t) === t)),
  })
  .strict()
  .refine((w) => w.writer !== w.target);

/**
 * Every setting, typed against QuietusSettings: a setting added there without a shape here fails the typecheck. R18
 * round 1: trustProxyHeader is not one; it comes from QUIETUS_TRUST_PROXY_HEADER only (see parseSettingsPatch).
 */
const SETTINGS_SHAPE: { [K in keyof Omit<Required<QuietusSettings>, 'trustProxyHeader'>]: z.ZodTypeAny } = {
  theme: z.enum(['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight']),
  watcherKind: z.enum(['wud', 'diun', 'custom']),
  watcherWebhookSecret: text,
  webhookSecretInQuery: z.boolean(),
  wudApiUrl: text,
  operatorApiEnabled: z.boolean(),
  backupBackend: z.enum(['zstd', 'restic']),
  resticRepo: text,
  resticPasswordEnv: text,
  defaultRetentionCount: amount,
  restoreTimeoutMin: amount,
  restoreAllowedReaders: texts,
  trustedWriters: z.array(trustedWriter),
  backupMountMaxGb: amount,
  proveBackups: z.boolean(),
  floatingTags: texts,
  defaultStartupGraceSec: amount,
  defaultFailureThreshold: amount,
  maxBatchSize: amount,
  maxAttemptsPer24h: amount,
  maxTurnsPerAttempt: amount,
  agentMaxMinutes: amount,
  agentMaxAttempts: amount,
  agentOnFailedUpdate: z.boolean(),
  briefBigUpdates: z.boolean(),
  watchOnly: z.boolean(),
  sandboxDriver: z.enum(['sibling-container', 'sbx-microvm']),
  systemPrompt: text,
  discordWebhookUrl: text,
  genericWebhookUrl: text,
  discordWebhookStatus: webhookStatus,
  genericWebhookStatus: webhookStatus,
  ntfyUrl: text,
  ntfyToken: text,
  ntfyStatus: webhookStatus,
  gotifyUrl: text,
  gotifyToken: text,
  gotifyStatus: webhookStatus,
  appriseUrl: text,
  appriseStatus: webhookStatus,
  heartbeatUrl: text,
  weeklyDigest: z.boolean(),
  digestSentAt: text.nullable(),
  heartbeatStatus: webhookStatus,
  providerChain: z.array(
    z
      .object({
        id: text,
        provider: z.enum(['claude', 'codex', 'agy']),
        model: text,
        effort: z.enum(['low', 'medium', 'high']),
        enabled: z.boolean(),
        authMode: z.enum(['api-key', 'oauth-mount']),
        authPathOrEnv: text,
        sandboxImage: text,
      })
      .passthrough(),
  ),
  apiTiers: z.array(z.object({ tier: z.enum(['L0', 'L1', 'L2', 'L3']), label: text, description: text, allowedActions: texts, allowlistedCommands: texts }).passthrough()),
  pinnedImages: texts,
  labelRules: z.array(z.object({ id: text, labelKey: text, matchValue: text.optional(), badge: text }).passthrough()),
  sablierUrl: text,
  rehearsalDir: text,
  rehearsalCopyMaxMb: amount,
  rehearsalSettleMaxS: amount,
  rehearsalFastfailS: amount,
  moveScanDirs: texts,
  moveOutsideOk: texts,
  rehearsalAllowHosts: texts,
  rehearsalNetworkDefault: z.enum(['sealed', 'downloads', 'open']),
  rehearsalSecretNames: text,
  rehearsalSqliteHashCheck: z.boolean(),
  rehearsalRedisPrimaryStacks: texts,
  rehearsalRedisCache: z.enum(['note', 'advisory']),
  costlyRecipePolicy: z.enum(['wait', 'warn']),
  rehearsalMaxAgeH: amount,
  ladderStopPatterns: texts,
  rehearsalSubnetPool: text,
};

const SETTINGS: Record<string, z.ZodTypeAny> = SETTINGS_SHAPE;

/**
 * Checks a settings patch: every key a known setting with the right shape. A key this version does not know is
 * dropped, not refused, when `stored` already holds it with the same value: a setting an older version saved comes
 * back in every full save of the settings page, and must not block it. The same goes for a known key whose stored
 * value an older version wrote in a shape this one refuses: sent back unchanged, it is left as it is. With `dropped`
 * (a config import), every other unknown key is left out and its name collected there instead of refusing the lot.
 */
export function parseSettingsPatch(body: unknown, stored: object, dropped?: string[]): { ok: true; patch: Partial<QuietusSettings> } | { ok: false; refusal: BodyRefusal } {
  if (!isObject(body)) return { ok: false, refusal: NOT_OBJECT };
  const old = stored as Record<string, unknown>;
  const unchanged = (k: string, v: unknown): boolean => Object.hasOwn(old, k) && same(old[k], v);
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    const shape = own(SETTINGS, k);
    if (!shape) {
      if (unchanged(k, v)) continue;
      if (dropped) {
        dropped.push(k);
        continue;
      }
      if (k === 'trustProxyHeader') {
        return { ok: false, refusal: { ...notAllowed(k), error: 'Refused: the proxy header is set only by the QUIETUS_TRUST_PROXY_HEADER environment variable (read at every start), not in settings' } };
      }
      return { ok: false, refusal: notAllowed(k) };
    }
    if (!shape.safeParse(v).success) {
      if (unchanged(k, v)) continue;
      return { ok: false, refusal: invalid(k) };
    }
    patch[k] = v;
  }
  return { ok: true, patch: patch as Partial<QuietusSettings> };
}

export class BodyRefusedError extends Error {
  constructor(readonly refusal: BodyRefusal) {
    super(refusal.error);
  }
}

export interface ImportDoc {
  settings: Partial<QuietusSettings> | null;
  /** Each stack's name and the writable fields its entry carried. */
  stacks: Array<{ name: string; patch: Partial<Pick<StackRecord, WritableStackField>> }>;
  /** Names (never values) of the settings keys this version does not know and left out. */
  droppedSettings: string[];
}

/** What an export writes at the top of its document. Any other top-level key is refused. */
const IMPORT_TOP_KEYS = ['exportedAt', 'settings', 'stacks'];

/**
 * Checks a whole config import document before any of it is written (throws BodyRefusedError on the first problem).
 * A stack entry may carry what an export carries; the fields only Quietus writes (pendingUpdate, failedUpdates, hold,
 * ...) are read past and never imported. `storedStack` gives the row a name has now: a field whose value fails its
 * shape but is exactly what that row already stores (an older version wrote it) is left as it is, so an export
 * always imports back.
 */
export function parseImportDoc(body: unknown, storedSettings: object, storedStack: (name: string) => object | undefined = () => undefined): ImportDoc {
  if (!isObject(body)) throw new BodyRefusedError(NOT_OBJECT);
  const stray = Object.keys(body).find((k) => !IMPORT_TOP_KEYS.includes(k));
  if (stray !== undefined) throw new BodyRefusedError(notAllowed(stray));
  let settings: Partial<QuietusSettings> | null = null;
  const droppedSettings: string[] = [];
  if (body.settings !== undefined && body.settings !== null) {
    const parsed = parseSettingsPatch(body.settings, storedSettings, droppedSettings);
    if (!parsed.ok) throw new BodyRefusedError({ ...parsed.refusal, error: parsed.refusal.error.replace('Refused', 'Refused settings') });
    settings = parsed.patch;
  }
  const list = body.stacks ?? [];
  if (!Array.isArray(list)) throw new BodyRefusedError(invalid('stacks'));
  const stacks = list.map((s: unknown) => {
    if (!isObject(s) || typeof s.name !== 'string' || !s.name) throw new BodyRefusedError({ ...invalid('name'), error: 'Refused: every imported stack needs a name' });
    const where = ` stack ${JSON.stringify(s.name)}`;
    const unknown = Object.keys(s).find((k) => !Object.hasOwn(WRITABLE_STACK_SHAPE, k) && !IMPORT_IGNORED_STACK_FIELDS.includes(k));
    if (unknown !== undefined) throw new BodyRefusedError(notAllowed(unknown, where));
    const row = storedStack(s.name) as Record<string, unknown> | undefined;
    const kept = (f: string): boolean => row !== undefined && Object.hasOwn(row, f) && same(row[f], s[f]) && invalidStackField(s, [f]) !== null;
    const fields = ADMIN_STACK_FIELDS.filter((f) => Object.hasOwn(s, f) && !kept(f));
    const bad = invalidStackField(s, fields);
    if (bad) throw new BodyRefusedError(invalid(bad, where));
    return { name: s.name, patch: Object.fromEntries(fields.map((f) => [f, s[f]])) as ImportDoc['stacks'][number]['patch'] };
  });
  return { settings, stacks, droppedSettings };
}

const machineName = z.string().trim().min(1).max(40);
const machineLevel = z.enum(MACHINE_LEVELS);
export const machineAddBody = z.strictObject({ name: machineName, level: machineLevel.default('everything') });
export const machineChangeBody = z.strictObject({ name: machineName.optional(), level: machineLevel.optional() });
export const machineAddressesBody = z.strictObject({ addresses: addressesShape });
