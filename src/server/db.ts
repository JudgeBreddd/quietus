import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ImportPreview } from '../shared/api.js';
import { type ImportDoc, invalidStackField, parseImportDoc } from './body-schemas.js';
import { changesLabelledField, labelConfig } from './label-config.js';
import { redactSecrets } from './redact.js';
import { DEFAULT_LADDER_STOP_PATTERNS } from './apply.js';
import { DEFAULT_FLOATING_TAGS, registryUpdateHeld } from './registry.js';
import { DEFAULT_SECRET_NAMES } from './rehearsal/networks.js';
import { DEFAULT_ALLOW_HOSTS } from './rehearsal/proxy.js';
import { DEFAULT_SUBNET_POOL } from './rehearsal/subnets.js';
import type { NormalizedWatcherEvent } from './watchers.js';
import { requestScope } from './request-scope.js';
import type {
  ApiAccessTier,
  BackupDriver,
  BackupProof, BackupRecord,
  BackupSchedule,
  BackupTarget,
  BackupMount,
  BackupSkipped,
  ComposeTemplate,
  ContainerRecord,
  LabelMacro,
  LabelRule,
  OperatorApiKeyRecord,
  OperatorApiScope,
  OverviewMetrics,
  FailedUpdate,
  PendingUpdate,
  ProviderEntry,
  QueueItem,
  QueueItemKind,
  QueueItemStatus,
  QuietusSettings,
  Briefing,
  SkippedUpdate,
  StackHold,
  StackRecord,
  UpdateTier,
  WorkLogEntry,
} from '../shared/types.js';
import { BACKUP_POLICY_FIELDS, GUARDED_FIELDS, type GuardActor, invalidTags, isProtected, logRefusal, protectedChange, protectedJobReason } from './guard.js';

import { DEFAULT_API_TIERS, upgradeApiTiers } from '../shared/api-tiers.js';
import { ALERT_CHANNELS, configuredChannels } from '../shared/alert-channels.js';

/** Settings whose value is, or may hold, a secret (a webhook URL carries its token; the status objects carry the URL's reply). An import preview never shows their values. */
export const SECRET_SETTINGS: ReadonlySet<string> = new Set<string>([
  'watcherWebhookSecret',
  'wudApiUrl',
  'resticRepo',
  'resticPasswordEnv',
  ...ALERT_CHANNELS.flatMap((ch) => [ch.url, ch.status, ...(ch.token ? [ch.token] : [])]),
  'heartbeatUrl',
  'heartbeatStatus',
]);
export { DEFAULT_API_TIERS };

export const DEFAULT_PROVIDER_CHAIN: ProviderEntry[] = [
  {
    id: 'primary-claude',
    provider: 'claude',
    model: 'sonnet',
    effort: 'medium',
    enabled: true,
    authMode: 'api-key',
    authPathOrEnv: 'ANTHROPIC_API_KEY',
    sandboxImage: 'ghcr.io/judgebreddd/quietus-agent:latest',
  },
  {
    id: 'fallback-codex',
    provider: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    enabled: true,
    authMode: 'api-key',
    authPathOrEnv: 'OPENAI_API_KEY',
    sandboxImage: 'ghcr.io/judgebreddd/quietus-agent:latest',
  },
  {
    id: 'fallback-agy',
    provider: 'agy',
    model: 'gemini-2.5-pro',
    effort: 'medium',
    enabled: false,
    authMode: 'api-key',
    authPathOrEnv: 'GEMINI_API_KEY',
    sandboxImage: 'ghcr.io/judgebreddd/quietus-agent:latest',
  },
];

/**
 * An oauth-mount provider whose login folder Quietus cannot see: the sandbox gets a copy Quietus makes through its own
 * mount of that host path, so without the mount every job fails before the agent starts. Null when the provider is fine.
 * ponytail: checks the host path inside Quietus as is, so a folder mounted at a different path is reported missing
 * (the README asks for the same path, as for the stacks folder).
 */
export function loginFolderMissing(p: ProviderEntry): string | null {
  if (!p.enabled || p.authMode !== 'oauth-mount' || !p.authPathOrEnv || fs.existsSync(p.authPathOrEnv)) return null;
  return `The ${p.provider} login folder ${p.authPathOrEnv} is not mounted into Quietus, so no agent run can use it. Add "- ${p.authPathOrEnv}:${p.authPathOrEnv}" under the quietus service's volumes and recreate the container, then turn the provider on.`;
}

export const DEFAULT_SYSTEM_PROMPT = [
  'You are Quietus, a calm, surgical Docker operations agent ("Silence is operational.").',
  'You run inside an isolated sandbox with NO docker.sock and NO host filesystem access.',
  'Use ONLY the Quietus Scoped API described in your starter instructions file to inspect logs, read compose/runbooks, run backups, apply updates, verify health, or roll back.',
  'Lazy-load context: fetch only the stack, logs, and runbook for the assigned queue item.',
  'For major updates: read release notes first, trigger a backup before touching the stack, update compose/.env, verify health, and roll back (restore backup + .bak compose) if broken.',
  'Always end by posting a short, plain-English work log entry explaining what you found, what you did, and your final decision (resolved or unfixable).',
].join('\n');

/**
 * C01-ui P3-1: the service_images tombstone's image id. Empty, not NULL: the column is NOT NULL in databases already
 * made, and CREATE TABLE IF NOT EXISTS cannot change that. No image id is empty.
 */
const FORGOTTEN = '';

const DEFAULT_LABEL_RULES: LabelRule[] = [
  { id: 'rule-sablier', labelKey: 'sablier.enable', matchValue: 'true', badge: 'sablier' },
  { id: 'rule-diun', labelKey: 'diun.enable', matchValue: 'true', badge: 'diun' },
  { id: 'rule-wud', labelKey: 'wud.watch', matchValue: 'true', badge: 'wud' },
  { id: 'rule-traefik', labelKey: 'traefik.enable', matchValue: 'true', badge: 'traefik' },
];

export function defaultSettings(): QuietusSettings {
  return {
    theme: 'sisyphus',
    watcherKind: 'wud',
    watcherWebhookSecret: crypto.randomBytes(16).toString('hex'),
    webhookSecretInQuery: false,
    wudApiUrl: '',
    operatorApiEnabled: false,
    backupBackend: 'zstd',
    resticRepo: '/backups/restic',
    resticPasswordEnv: 'RESTIC_PASSWORD',
    defaultRetentionCount: 3,
    restoreTimeoutMin: 120,
    restoreAllowedReaders: [],
    trustedWriters: [],
    backupMountMaxGb: 20,
    proveBackups: true,
    floatingTags: [...DEFAULT_FLOATING_TAGS],
    defaultStartupGraceSec: 180,
    defaultFailureThreshold: 2,
    maxBatchSize: 3,
    maxAttemptsPer24h: 1,
    maxTurnsPerAttempt: 20,
    agentMaxMinutes: 20,
    agentMaxAttempts: 3,
    agentOnFailedUpdate: false,
    briefBigUpdates: false,
    watchOnly: false,
    sandboxDriver: 'sibling-container',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    discordWebhookUrl: process.env.QUIETUS_DISCORD_WEBHOOK || '',
    genericWebhookUrl: process.env.QUIETUS_GENERIC_WEBHOOK || '',
    ntfyUrl: '',
    ntfyToken: '',
    gotifyUrl: '',
    gotifyToken: '',
    appriseUrl: '',
    heartbeatUrl: '',
    weeklyDigest: false,
    trustProxyHeader: '',
    providerChain: DEFAULT_PROVIDER_CHAIN,
    apiTiers: DEFAULT_API_TIERS,
    pinnedImages: [],
    labelRules: DEFAULT_LABEL_RULES,
    sablierUrl: '',
    rehearsalDir: '',
    rehearsalCopyMaxMb: 5000,
    rehearsalSettleMaxS: 300,
    rehearsalFastfailS: 30,
    moveScanDirs: [],
    moveOutsideOk: [],
    rehearsalAllowHosts: [...DEFAULT_ALLOW_HOSTS],
    rehearsalNetworkDefault: 'sealed',
    rehearsalSecretNames: DEFAULT_SECRET_NAMES,
    rehearsalSqliteHashCheck: true,
    rehearsalRedisPrimaryStacks: [],
    rehearsalRedisCache: 'note',
    costlyRecipePolicy: 'wait',
    rehearsalMaxAgeH: 24,
    ladderStopPatterns: [...DEFAULT_LADDER_STOP_PATTERNS],
    rehearsalSubnetPool: DEFAULT_SUBNET_POOL,
  };
}

/** A protected stack's last good declared set (protectedDeclared), as persisted in protected_declared. */
export interface LastGoodDeclared {
  volumes: string[];
  binds: string[];
  readAt: string;
}

/** C03: a registry pending update with no digest is read with the reason nothing applies it (computed, never stored). */
function readPending(p: PendingUpdate): PendingUpdate {
  const rest = { ...p };
  delete rest.heldReason;
  return p.watcher === 'registry' && !p.digest ? { ...rest, heldReason: registryUpdateHeld(p.newTag) } : rest;
}

/** U07: the stored label state as the record's optional fields (none when the stack has no quietus.* label). */
function readLabelState(json: unknown): Pick<StackRecord, 'labelFields' | 'labelTags' | 'labelWarnings'> {
  if (!json) return {};
  const v = JSON.parse(String(json)) as { fields: NonNullable<StackRecord['labelFields']>; tags?: string[]; warnings: string[] };
  return {
    ...(Object.keys(v.fields).length ? { labelFields: v.fields } : {}),
    ...(v.tags ? { labelTags: v.tags } : {}),
    ...(v.warnings.length ? { labelWarnings: v.warnings } : {}),
  };
}

/**
 * R11: the containers the operator stopped. A row from the first R11 shape (one time for the whole stack) reads as every
 * container of the stack marked at that time. Absent when none is, so `stack.operatorStopped` is the "stopped by you" test.
 */
function readOperatorStopped(r: Record<string, unknown>, containers: readonly ContainerRecord[]): { operatorStopped?: Record<string, string> } {
  const marks: Record<string, string> = r.operator_stopped_json
    ? (JSON.parse(String(r.operator_stopped_json)) as Record<string, string>)
    : r.operator_stopped_at
      ? Object.fromEntries(containers.map((c) => [c.name, String(r.operator_stopped_at)]))
      : {};
  return Object.keys(marks).length ? { operatorStopped: marks } : {};
}

/** R14: the stored pending updates, one per service. A row written before R14 holds one object, read as a list of one. */
function readPendingList(json: unknown): PendingUpdate[] {
  return json ? ([] as PendingUpdate[]).concat(JSON.parse(String(json)) as PendingUpdate | PendingUpdate[]).map(readPending) : [];
}

/** R14: this service's pending update, or null. A stack built without the list (not read from the database) has its one. */
export function pendingFor(stack: Pick<StackRecord, 'pendingUpdate' | 'pendingUpdates'> | null | undefined, serviceName: string): PendingUpdate | null {
  const list = stack?.pendingUpdates ?? (stack?.pendingUpdate ? [stack.pendingUpdate] : []);
  return list.find((p) => p.serviceName === serviceName) ?? null;
}

/** U05: a counted event on a work-log row: a verified backup, or the bytes a clean-up gave back. */
export type WorkLogTally = 'backup-verified' | `reclaimed:${number}`;

export interface WeekCounts {
  updates: number;
  rollbacks: number;
  failedRollbacks: number;
  agentJobs: number;
  backups: number;
  reclaimedBytes: number;
}

export class QuietusDB {
  readonly sqlite: DatabaseSync;
  /** R18: QUIETUS_TRUST_PROXY_HEADER as read at this boot. The only source; a stored value (old rows had one) is ignored. */
  private readonly trustProxyHeader: string;

  /** `newInstall`: settings a database with none yet starts with (U02: index.ts passes watchOnly). An existing one never changes. */
  constructor(dbPath: string, trustProxyHeader = '', private readonly newInstall: Partial<QuietusSettings> = {}) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.trustProxyHeader = trustProxyHeader.trim();
    this.migrate();
    this.ensureSettings();
    if (this.firstTime('v021ApiTiers')) this.updateSettings({ apiTiers: upgradeApiTiers(this.getSettings().apiTiers) });
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stacks (
        name TEXT PRIMARY KEY,
        tier TEXT NOT NULL DEFAULT 'unassigned',
        tags_json TEXT NOT NULL DEFAULT '[]',
        api_tier TEXT NOT NULL DEFAULT 'L1',
        compose_file TEXT,
        compose_override TEXT,
        backup_driver TEXT NOT NULL DEFAULT 'auto',
        custom_backup_cmd TEXT,
        custom_restore_cmd TEXT,
        retention_count INTEGER NOT NULL DEFAULT 3,
        http_probe_url TEXT,
        log_regex TEXT,
        startup_grace_sec INTEGER NOT NULL DEFAULT 180,
        failure_threshold INTEGER NOT NULL DEFAULT 2,
        runbook TEXT NOT NULL DEFAULT '',
        pending_update_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS containers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        stack_name TEXT NOT NULL,
        service_name TEXT NOT NULL,
        image TEXT NOT NULL,
        current_tag TEXT NOT NULL,
        state TEXT NOT NULL,
        health TEXT NOT NULL,
        exit_code INTEGER,
        started_at TEXT,
        compose_file TEXT,
        ports_json TEXT NOT NULL DEFAULT '[]',
        mounts_json TEXT NOT NULL DEFAULT '[]',
        env_hints_json TEXT NOT NULL DEFAULT '{}',
        labels_json TEXT NOT NULL DEFAULT '{}',
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS label_macros (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        action TEXT NOT NULL,
        entries_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        stack_name TEXT NOT NULL,
        driver TEXT NOT NULL,
        backend TEXT NOT NULL,
        from_tag TEXT NOT NULL,
        location TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS work_queue (
        id TEXT PRIMARY KEY,
        stack_name TEXT NOT NULL,
        container_name TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        provider_used TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS work_logs (
        id TEXT PRIMARY KEY,
        queue_id TEXT,
        stack_name TEXT NOT NULL,
        actor TEXT NOT NULL,
        provider TEXT,
        outcome TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS circuit_breakers (
        stack_name TEXT NOT NULL,
        attempted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS compose_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        compose_yaml TEXT NOT NULL,
        env_template TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS operator_api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        allow_env_access INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_containers_stack ON containers(stack_name);
      CREATE INDEX IF NOT EXISTS idx_backups_stack ON backups(stack_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_queue_status ON work_queue(status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_logs_created ON work_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cb_stack ON circuit_breakers(stack_name, attempted_at DESC);

      CREATE TABLE IF NOT EXISTS rehearsals (
        id TEXT PRIMARY KEY,
        stack TEXT NOT NULL,
        service TEXT NOT NULL,
        old_digest TEXT,
        new_digest TEXT,
        network TEXT NOT NULL,
        result TEXT,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        report_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rehearsals_stack ON rehearsals(stack, started_at DESC);

      CREATE TABLE IF NOT EXISTS recipes (
        id TEXT PRIMARY KEY,
        stack TEXT NOT NULL,
        version INTEGER NOT NULL,
        body_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- C01 round 4: the image id each service last ran, written on every sync while a container exists and never
      -- removed by a down, so the recipe gate (upGate) still knows it once the containers are gone.
      CREATE TABLE IF NOT EXISTS service_images (
        stack TEXT NOT NULL,
        service TEXT NOT NULL,
        image_id TEXT NOT NULL,
        image_ref TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (stack, service)
      );

      CREATE TABLE IF NOT EXISTS protected_declared (
        stack TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
    try {
      this.sqlite.exec('ALTER TABLE containers ADD COLUMN exit_code INTEGER');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec("ALTER TABLE containers ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}'");
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec("ALTER TABLE stacks ADD COLUMN backup_schedule TEXT NOT NULL DEFAULT 'off'");
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN last_scheduled_backup_at TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE containers ADD COLUMN diagnosis TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN failed_update_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN confirmed_volumes_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN hold_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      // R11 (first shape): when the operator stopped the whole stack. Read as every container marked; never written now.
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN operator_stopped_at TEXT');
    } catch {
      // Column already exists
    }
    try {
      // R11: the containers the operator stopped, { container name: ISO time } (UI, Operator API, docker stop/kill).
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN operator_stopped_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      // 0.2.3: the containers Sablier put to sleep, a JSON list of names (see markAsleep).
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN sablier_asleep_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN briefings_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN skipped_updates_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      // U07: which fields the stack's compose labels set, and what is wrong with them ({ fields, tags, warnings }).
      this.sqlite.exec('ALTER TABLE stacks ADD COLUMN label_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE backups ADD COLUMN target_json TEXT');
    } catch {
      // Column already exists
    }
    try {
      // R22 round 1: the image a service ran before its last successful update.
      this.sqlite.exec('ALTER TABLE service_images ADD COLUMN previous_image_id TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE work_queue ADD COLUMN actor TEXT');
    } catch {
      // Column already exists
    }
    try {
      // R15: when a deferred item may run.
      this.sqlite.exec('ALTER TABLE work_queue ADD COLUMN deferred_until TEXT');
    } catch {
      // Column already exists
    }
    try {
      // R15: the breaker counts per (stack, job kind). Rows from before have no kind and count against every kind.
      this.sqlite.exec('ALTER TABLE circuit_breakers ADD COLUMN kind TEXT');
    } catch {
      // Column already exists
    }
    try {
      this.sqlite.exec('ALTER TABLE backups ADD COLUMN forget_failures INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already exists
    }
    for (const col of ['actor_detail', 'tally']) {
      try {
        // U05: what set the row off, and what the weekly digest counts.
        this.sqlite.exec(`ALTER TABLE work_logs ADD COLUMN ${col} TEXT`);
      } catch {
        // Column already exists
      }
    }
    for (const col of ['mounts_json', 'skipped_json', 'proof_json']) {
      try {
        this.sqlite.exec(`ALTER TABLE backups ADD COLUMN ${col} TEXT`);
      } catch {
        // Column already exists
      }
    }
  }

  private ensureSettings(): void {
    const row = this.sqlite.prepare('SELECT value_json FROM settings WHERE key = ?').get('main') as
      | { value_json: string }
      | undefined;
    if (!row) {
      const defaults = { ...defaultSettings(), ...this.newInstall };
      this.sqlite
        .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)')
        .run('main', JSON.stringify(defaults));
      return;
    }
    // R18 round 1: an older version stored the header; say at boot that it is ignored now (the next settings save clears it).
    const stored = (JSON.parse(row.value_json) as { trustProxyHeader?: unknown }).trustProxyHeader;
    if (typeof stored === 'string' && stored.trim() && stored.trim() !== this.trustProxyHeader) {
      console.warn(
        `[quietus] The saved settings name "${stored.trim()}" as the trusted proxy header, which is ignored now: header trust comes only from QUIETUS_TRUST_PROXY_HEADER` +
          (this.trustProxyHeader ? ` (set to "${this.trustProxyHeader}").` : ', which is not set, so header trust is off. Set it in the container environment and restart to keep it.'),
      );
    }
  }

  getSettings(): QuietusSettings {
    const row = this.sqlite.prepare('SELECT value_json FROM settings WHERE key = ?').get('main') as
      | { value_json: string }
      | undefined;
    const stored = row ? (JSON.parse(row.value_json) as Partial<QuietusSettings>) : {};
    return { ...defaultSettings(), ...stored, trustProxyHeader: this.trustProxyHeader };
  }

  updateSettings(patch: Partial<QuietusSettings>): QuietusSettings {
    const prev = this.getSettings();
    const next: QuietusSettings = { ...prev, ...patch };
    // R26: a delivery status belongs to the URL it was measured on. A changed or removed URL starts with none, whatever
    // the patch carries (a full settings save sends the old status back).
    for (const ch of ALERT_CHANNELS) {
      if (prev[ch.url].trim() !== next[ch.url].trim() || (ch.token && prev[ch.token].trim() !== next[ch.token].trim())) next[ch.status] = null;
    }
    if (prev.heartbeatUrl.trim() !== next.heartbeatUrl.trim()) next.heartbeatStatus = null;
    // A rehearsal dir left behind may still hold a killed run's scratch: remembered so the boot sweep clears it.
    if (prev.rehearsalDir && prev.rehearsalDir !== next.rehearsalDir) this.setPreviousRehearsalDirs([...this.previousRehearsalDirs(), prev.rehearsalDir]);
    this.sqlite
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      // R18: never stored, so no save or import can turn header trust on; getSettings fills it from the environment.
      .run('main', JSON.stringify({ ...next, trustProxyHeader: '' }));
    return { ...next, trustProxyHeader: this.trustProxyHeader };
  }

  /** True the first time it is called with `key` on this database, false ever after (a marker row in the settings table). */
  firstTime(key: string): boolean {
    return this.sqlite.prepare("INSERT INTO settings (key, value_json) VALUES (?, 'true') ON CONFLICT(key) DO NOTHING").run(key).changes === 1;
  }

  /** R12: the containers Quietus stopped for a backup and has not started again, by stack. It outlives a crash. */
  backupStops(): Record<string, string[]> {
    const row = this.sqlite.prepare('SELECT value_json FROM settings WHERE key = ?').get('backupStops') as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as Record<string, string[]>) : {};
  }

  setBackupStops(stackName: string, names: string[]): void {
    const { [stackName]: _old, ...rest } = this.backupStops();
    this.sqlite
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('backupStops', JSON.stringify(names.length ? { ...rest, [stackName]: names } : rest));
  }

  /** Rehearsal dirs used before the current one (spec § a11 boot sweep), oldest first, no duplicates. */
  previousRehearsalDirs(): string[] {
    const row = this.sqlite.prepare('SELECT value_json FROM settings WHERE key = ?').get('rehearsalDirsPrevious') as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as string[]) : [];
  }

  setPreviousRehearsalDirs(dirs: string[]): void {
    this.sqlite
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('rehearsalDirsPrevious', JSON.stringify([...new Set(dirs)]));
  }

  hasAdminUser(): boolean {
    const row = this.sqlite.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
    return row.c > 0;
  }

  createAdminUser(username: string, passwordHash: string): void {
    this.sqlite
      .prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
      .run(username, passwordHash, new Date().toISOString());
  }

  /**
   * Atomically creates the first admin user only if no users exist yet.
   * Prevents a race condition when two concurrent first-boot setup requests arrive.
   */
  createAdminUserIfEmpty(username: string, passwordHash: string): boolean {
    const res = this.sqlite
      .prepare(
        'INSERT INTO users (username, password_hash, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)',
      )
      .run(username, passwordHash, new Date().toISOString());
    return Number(res.changes) > 0;
  }

  getUserByUsername(username: string): { username: string; password_hash: string } | undefined {
    return this.sqlite
      .prepare('SELECT username, password_hash FROM users WHERE username = ?')
      .get(username) as { username: string; password_hash: string } | undefined;
  }

  createSession(username: string, ttlHours = 168): string {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();
    this.sqlite.prepare('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)').run(token, username, expiresAt);
    return token;
  }

  getSession(token: string): { username: string } | undefined {
    const row = this.sqlite
      .prepare('SELECT username, expires_at FROM sessions WHERE token = ?')
      .get(token) as { username: string; expires_at: string } | undefined;
    if (!row) return undefined;
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return undefined;
    }
    return { username: row.username };
  }

  deleteSession(token: string): void {
    this.sqlite.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  upsertDiscoveredContainers(
    containers: ContainerRecord[],
    diskStacks: Array<{ name: string; composeFile: string }> = [],
    /** When the listing was taken (round 5 P2-1): a record the updater wrote after it is never overwritten by it. */
    listedAt: string = new Date().toISOString(),
  ): string[] {
    let newlyProtected: string[] = [];
    const now = new Date().toISOString();
    this.sqlite.exec('BEGIN');
    try {
      const seenIds = new Set<string>();
      const upsertStack = this.sqlite.prepare(`
        INSERT INTO stacks (name, compose_file, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          compose_file = COALESCE(excluded.compose_file, stacks.compose_file),
          updated_at = excluded.updated_at
      `);
      const upsertContainer = this.sqlite.prepare(`
        INSERT INTO containers (
          id, name, stack_name, service_name, image, current_tag, state, health, exit_code, diagnosis,
          started_at, compose_file, ports_json, mounts_json, env_hints_json, labels_json, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          stack_name = excluded.stack_name,
          service_name = excluded.service_name,
          image = excluded.image,
          current_tag = excluded.current_tag,
          state = excluded.state,
          health = excluded.health,
          exit_code = excluded.exit_code,
          diagnosis = excluded.diagnosis,
          started_at = excluded.started_at,
          compose_file = excluded.compose_file,
          ports_json = excluded.ports_json,
          mounts_json = excluded.mounts_json,
          env_hints_json = excluded.env_hints_json,
          labels_json = excluded.labels_json,
          last_seen_at = excluded.last_seen_at
      `);

      const upsertImage = this.sqlite.prepare(
        'INSERT INTO service_images (stack, service, image_id, image_ref, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(stack, service) DO UPDATE SET image_id = excluded.image_id, image_ref = excluded.image_ref, seen_at = excluded.seen_at WHERE excluded.seen_at > service_images.seen_at',
      );
      // Round 5 P2-1/P2-2: service_images is the image a service's data matches, so only a RUNNING container counts (an
      // exited one may be a failed update), and a service whose running containers disagree on the image keeps its record.
      const running = new Map<string, Map<string, string>>();
      for (const c of containers) {
        if (!c.imageId || c.state !== 'running') continue;
        const key = JSON.stringify([c.stackName, c.serviceName]);
        running.set(key, (running.get(key) ?? new Map<string, string>()).set(c.imageId, c.image));
      }
      for (const [key, ids] of running) {
        const [stackName, serviceName] = JSON.parse(key) as [string, string];
        const [one] = [...ids];
        if (ids.size === 1 && one) upsertImage.run(stackName, serviceName, one[0], one[1], listedAt);
      }
      for (const c of containers) {
        seenIds.add(c.id);
        upsertStack.run(c.stackName, c.composeFile, now);
        if (c.state === 'running') this.clearAsleep(c.stackName, [c.name]);
        const asleep = c.state === 'exited' && this.asleep(c.stackName).includes(c.name);
        upsertContainer.run(
          c.id,
          c.name,
          c.stackName,
          c.serviceName,
          c.image,
          c.currentTag,
          c.state,
          asleep ? 'sleeping' : c.health,
          c.exitCode,
          asleep ? null : (c.diagnosis ?? null),
          c.startedAt,
          c.composeFile,
          JSON.stringify(c.ports),
          JSON.stringify(c.mounts),
          JSON.stringify(c.envHints),
          JSON.stringify(c.labels ?? {}),
          now,
        );
      }

      for (const ds of diskStacks) {
        upsertStack.run(ds.name, ds.composeFile, now);
      }
      newlyProtected = this.applyLabels(containers);

      const existing = this.sqlite.prepare('SELECT id FROM containers').all() as Array<{ id: string }>;
      const del = this.sqlite.prepare('DELETE FROM containers WHERE id = ?');
      for (const row of existing) {
        if (!seenIds.has(row.id)) del.run(row.id);
      }
      // Prune 0-container ghost stacks left by ephemeral `docker run --rm` containers,
      // while keeping real Compose stacks that exist on disk under /stacks, and any held stack (R05: the hold stays).
      const diskSet = new Set(diskStacks.map((d) => d.name));
      // Round 5 P3-4: an empty stacks folder listing (a late or failed mount) prunes nothing, so it cannot delete the
      // recipes and image records of every stack that is down. ponytail: a host with truly no stack folders keeps its
      // ghost rows until one exists.
      const zeroStacks = !diskStacks.length ? [] : this.sqlite
        .prepare("SELECT name, tags_json FROM stacks WHERE tier = 'unassigned' AND hold_json IS NULL AND name NOT IN (SELECT DISTINCT stack_name FROM containers)")
        .all() as Array<{ name: string; tags_json: string }>;
      const delStack = this.sqlite.prepare('DELETE FROM stacks WHERE name = ?');
      for (const row of zeroStacks) {
        // C02 fix round: a protected row is never pruned; recreated later it would come back without the tag.
        const tags = JSON.parse(row.tags_json || '[]') as unknown;
        if (Array.isArray(tags) && tags.includes('protected')) continue;
        if (!diskSet.has(row.name)) {
          delStack.run(row.name);
          this.forgetStackImagesAndRecipes(row.name);
        }
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
    return newlyProtected;
  }

  /**
   * U07: writes what the listed containers' quietus.* labels say into their stacks, so a lost database has it back at
   * the first sync. A stack with no container listed (it is down) keeps what it had. Returns the stacks a label just
   * made protected.
   */
  private applyLabels(containers: ContainerRecord[]): string[] {
    const byStack = new Map<string, ContainerRecord[]>();
    for (const c of containers) byStack.set(c.stackName, [...(byStack.get(c.stackName) ?? []), c]);
    const stored = new Map((this.sqlite.prepare('SELECT name, label_json FROM stacks').all() as Array<{ name: string; label_json: string | null }>).map((r) => [r.name, r.label_json]));
    const save = this.sqlite.prepare('UPDATE stacks SET label_json = ? WHERE name = ?');
    const newlyProtected: string[] = [];
    for (const [name, list] of byStack) {
      const before = stored.get(name) ?? null;
      const labelled = list.some((c) => c.imageLabels?.length || Object.keys(c.labels ?? {}).some((k) => k.startsWith('quietus.')));
      if (!labelled && before === null) continue;
      const cur = this.getStack(name);
      if (!cur) continue;
      const { patch, fields, tags, warnings } = labelConfig(list, cur.tags);
      const json = Object.keys(fields).length || warnings.length ? JSON.stringify({ fields, tags, warnings }) : null;
      if (json !== before) save.run(json, name);
      const changed = Object.entries(patch).filter(([f, v]) => JSON.stringify(v) !== JSON.stringify(cur[f as keyof StackRecord]));
      if (!changed.length) continue;
      const next = this.updateStack(name, patch, { guardChecked: true });
      if (next && isProtected(next) && !isProtected(cur)) newlyProtected.push(name);
      this.addWorkLog({
        queueId: null,
        stackName: name,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `Compose labels changed ${name}: ${changed.map(([f, v]) => `${fields[f as keyof typeof fields]} = ${Array.isArray(v) ? v.join(', ') || 'none' : (v ?? 'none')}`).join('; ')}`,
        details: warnings.join('\n') || null,
      });
    }
    return newlyProtected;
  }

  /**
   * R22 round 1: the image a service ran before its last successful update (the update records it; a rollback puts the
   * old value back). A fact, not a guess from backup tags; kept from deletes and prunes so a rollback can start it.
   */
  setPreviousImage(stack: string, service: string, imageId: string | null): void {
    // A service with no row yet gets one with no current image (FORGOTTEN, serviceImage reads it as no record) and the
    // oldest seen_at, so any later guarded setServiceImage still lands; the previous image is never silently dropped.
    this.sqlite
      .prepare("INSERT INTO service_images (stack, service, image_id, image_ref, seen_at, previous_image_id) VALUES (?, ?, ?, '', '', ?) ON CONFLICT(stack, service) DO UPDATE SET previous_image_id = excluded.previous_image_id")
      .run(stack, service, FORGOTTEN, imageId);
  }

  previousImage(stack: string, service: string): string | null {
    const r = this.sqlite.prepare('SELECT previous_image_id FROM service_images WHERE stack = ? AND service = ?').get(stack, service) as { previous_image_id: string | null } | undefined;
    return r?.previous_image_id ?? null;
  }

  /** R22: every image a service runs or last ran (forgotten ones left out) and every previous image, with whose it is. */
  keptServiceImages(): Array<{ stack: string; service: string; imageId: string; previous: boolean }> {
    const rows = this.sqlite.prepare('SELECT stack, service, image_id, previous_image_id FROM service_images').all() as Array<{ stack: string; service: string; image_id: string; previous_image_id: string | null }>;
    return rows.flatMap((r) => [
      ...(r.image_id !== FORGOTTEN ? [{ stack: r.stack, service: r.service, imageId: r.image_id, previous: false }] : []),
      ...(r.previous_image_id ? [{ stack: r.stack, service: r.service, imageId: r.previous_image_id, previous: true }] : []),
    ]);
  }

  /** The image a service last ran (service_images), or null when no sync ever saw a container of it, or it was forgotten. */
  serviceImage(stack: string, service: string): { imageId: string; ref: string } | null {
    const r = this.sqlite.prepare('SELECT image_id, image_ref FROM service_images WHERE stack = ? AND service = ?').get(stack, service) as { image_id: string; image_ref: string } | undefined;
    return r && r.image_id !== FORGOTTEN ? { imageId: r.image_id, ref: r.image_ref } : null;
  }

  /**
   * Records the image a service runs now (the recipe gate reads it with a live container). With `seenAt` (when it was
   * seen, StackUpdater.fromImage) it never replaces a newer record, like the sync's listedAt guard.
   */
  setServiceImage(stack: string, service: string, imageId: string, ref: string, seenAt?: string): void {
    const guard = seenAt ? ' WHERE excluded.seen_at > service_images.seen_at' : '';
    this.sqlite
      .prepare('INSERT INTO service_images (stack, service, image_id, image_ref, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(stack, service) DO UPDATE SET image_id = excluded.image_id, image_ref = excluded.image_ref, seen_at = excluded.seen_at' + guard)
      .run(stack, service, imageId, ref, seenAt ?? new Date().toISOString());
  }

  /**
   * Round 5 P2-1: a rollback from an image Quietus never knew leaves no record (fromImage then says unknown). C01-ui
   * P3-1: a tombstone (image id FORGOTTEN, seen now), not a delete, so a guarded write from an inspect that started
   * before the forget (fromImage, outside the stack lock) cannot land after it; serviceImage reads it as no record.
   */
  forgetServiceImage(stack: string, service: string): void {
    this.setServiceImage(stack, service, FORGOTTEN, '');
  }

  /** C01 round 4 P3-2: a deleted (or newly created) stack of this name inherits no recipe and no last-run image (tombstones, as above). */
  forgetStackImagesAndRecipes(stack: string): void {
    this.sqlite.prepare('UPDATE service_images SET image_id = ?, image_ref = ?, seen_at = ?, previous_image_id = NULL WHERE stack = ?').run(FORGOTTEN, '', new Date().toISOString(), stack);
    this.sqlite.prepare('DELETE FROM recipes WHERE stack = ?').run(stack);
  }

  listStacks(): StackRecord[] {
    const stackRows = this.sqlite.prepare('SELECT * FROM stacks ORDER BY CASE tier WHEN \'unassigned\' THEN 0 ELSE 1 END, name ASC').all() as Array<Record<string, unknown>>;
    const containerRows = this.sqlite.prepare('SELECT * FROM containers ORDER BY name ASC').all() as Array<Record<string, unknown>>;
    const byStack = new Map<string, ContainerRecord[]>();

    for (const r of containerRows) {
      const c: ContainerRecord = {
        id: String(r.id),
        name: String(r.name),
        stackName: String(r.stack_name),
        serviceName: String(r.service_name),
        image: String(r.image),
        currentTag: String(r.current_tag),
        state: String(r.state),
        health: String(r.health),
        exitCode: typeof r.exit_code === 'number' ? r.exit_code : null,
        diagnosis: r.diagnosis ? String(r.diagnosis) : null,
        startedAt: r.started_at ? String(r.started_at) : null,
        composeFile: r.compose_file ? String(r.compose_file) : null,
        ports: JSON.parse(String(r.ports_json || '[]')) as string[],
        mounts: JSON.parse(String(r.mounts_json || '[]')) as ContainerRecord['mounts'],
        envHints: JSON.parse(String(r.env_hints_json || '{}')) as Record<string, string>,
        labels: JSON.parse(String(r.labels_json || '{}')) as Record<string, string>,
        lastSeenAt: String(r.last_seen_at),
      };
      const list = byStack.get(c.stackName) ?? [];
      list.push(c);
      byStack.set(c.stackName, list);
    }

    return stackRows.map((r) => {
      const pendingUpdates = readPendingList(r.pending_update_json);
      return {
        name: String(r.name),
        tier: String(r.tier) as UpdateTier,
        tags: JSON.parse(String(r.tags_json || '[]')) as string[],
        apiTier: String(r.api_tier) as ApiAccessTier,
        composeFile: r.compose_file ? String(r.compose_file) : null,
        composeOverride: r.compose_override ? String(r.compose_override) : null,
        backupDriver: String(r.backup_driver) as BackupDriver,
        backupSchedule: (String(r.backup_schedule || 'off') as BackupSchedule),
        lastScheduledBackupAt: r.last_scheduled_backup_at ? String(r.last_scheduled_backup_at) : null,
        customBackupCmd: r.custom_backup_cmd ? String(r.custom_backup_cmd) : null,
        customRestoreCmd: r.custom_restore_cmd ? String(r.custom_restore_cmd) : null,
        retentionCount: Number(r.retention_count ?? 3),
        httpProbeUrl: r.http_probe_url ? String(r.http_probe_url) : null,
        logRegex: r.log_regex ? String(r.log_regex) : null,
        startupGraceSec: Number(r.startup_grace_sec ?? 180),
        failureThreshold: Number(r.failure_threshold ?? 2),
        runbook: String(r.runbook ?? ''),
        pendingUpdate: pendingUpdates[0] ?? null,
        pendingUpdates,
        failedUpdates: r.failed_update_json ? ([] as FailedUpdate[]).concat(JSON.parse(String(r.failed_update_json)) as FailedUpdate | FailedUpdate[]) : [],
        briefings: r.briefings_json ? (JSON.parse(String(r.briefings_json)) as Briefing[]) : [],
        skippedUpdates: r.skipped_updates_json ? (JSON.parse(String(r.skipped_updates_json)) as SkippedUpdate[]) : [],
        confirmedForeignVolumes: r.confirmed_volumes_json ? (JSON.parse(String(r.confirmed_volumes_json)) as string[]) : [],
        hold: r.hold_json ? (JSON.parse(String(r.hold_json)) as StackHold) : null,
        ...readOperatorStopped(r, byStack.get(String(r.name)) ?? []),
        ...readLabelState(r.label_json),
        containers: byStack.get(String(r.name)) ?? [],
        updatedAt: String(r.updated_at),
      };
    });
  }

  /** R14: removes one service's pending update, leaving the other services' entries alone. */
  clearPendingUpdate(name: string, serviceName: string): void {
    const list = this.getStack(name)?.pendingUpdates ?? [];
    if (list.some((p) => p.serviceName === serviceName)) this.updateStack(name, { pendingUpdates: list.filter((p) => p.serviceName !== serviceName) });
  }

  /**
   * r01b: adds volumes of another Compose project an operator confirmed in the UI. Kept out of updateStack on purpose,
   * so no PATCH body (UI, Operator API or agent) can set it; only the create and Up confirm paths call this.
   * `replace` (create): the list becomes exactly `volumes`, so a re-created stack whose old row survived does not
   * inherit the old names.
   */
  confirmForeignVolumes(name: string, volumes: string[], mode: 'add' | 'replace' = 'add'): void {
    const stored = this.getStack(name)?.confirmedForeignVolumes ?? [];
    if (!volumes.length && (mode === 'add' || !stored.length)) return;
    const next = [...new Set([...(mode === 'add' ? stored : []), ...volumes])].sort();
    // A stack just created is not in the table until the next sync: insert it, the sync fills in the rest.
    this.sqlite
      .prepare(
        `INSERT INTO stacks (name, updated_at, confirmed_volumes_json) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET confirmed_volumes_json = excluded.confirmed_volumes_json, updated_at = excluded.updated_at`,
      )
      .run(name, new Date().toISOString(), JSON.stringify(next));
  }

  getStack(name: string): StackRecord | undefined {
    return this.listStacks().find((s) => s.name === name);
  }

  /**
   * R05: holds a stack after a failed rollback (null clears it). Kept out of updateStack on purpose, so no PATCH body
   * can set or clear it: the updater sets it, and only the operator's clear-hold routes (UI and Operator API) clear it.
   */
  setStackHold(name: string, hold: StackHold | null): void {
    this.sqlite
      .prepare(
        `INSERT INTO stacks (name, updated_at, hold_json) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET hold_json = excluded.hold_json, updated_at = excluded.updated_at`,
      )
      .run(name, new Date().toISOString(), hold ? JSON.stringify(hold) : null);
  }

  /**
   * R11: marks containers of a stack stopped by the operator (a container already marked keeps its time). Only an
   * existing row: a docker event for a container Quietus does not list adds nothing. Kept out of updateStack, so no
   * PATCH body can set it.
   */
  markOperatorStopped(stackName: string, containerNames: readonly string[], at = new Date().toISOString()): void {
    const marks = { ...this.getStack(stackName)?.operatorStopped };
    for (const n of containerNames) marks[n] ??= at;
    this.writeOperatorStopped(stackName, marks);
  }

  /**
   * 0.2.3: containers Sablier put to sleep. Docker's exit code alone does not say it: an app that is slow to stop is
   * killed (137) and some end with 1, which reads as a crash. Cleared when the container runs again.
   */
  asleep(stackName: string): string[] {
    const row = this.sqlite.prepare('SELECT sablier_asleep_json AS j FROM stacks WHERE name = ?').get(stackName) as { j: string | null } | undefined;
    return row?.j ? (JSON.parse(row.j) as string[]) : [];
  }

  markAsleep(stackName: string, names: readonly string[]): void {
    this.writeAsleep(stackName, [...new Set([...this.asleep(stackName), ...names])]);
  }

  clearAsleep(stackName: string, names: readonly string[]): void {
    const now = this.asleep(stackName);
    if (now.some((n) => names.includes(n))) this.writeAsleep(stackName, now.filter((n) => !names.includes(n)));
  }

  private writeAsleep(stackName: string, names: string[]): void {
    this.sqlite.prepare('UPDATE stacks SET sablier_asleep_json = ? WHERE name = ?').run(names.length ? JSON.stringify(names) : null, stackName);
  }

  /** R11: clears the operator's stop mark of these containers (they started again), or of every container. */
  clearOperatorStopped(stackName: string, containerNames?: readonly string[]): void {
    const marks = { ...this.getStack(stackName)?.operatorStopped };
    for (const n of containerNames ?? Object.keys(marks)) delete marks[n];
    this.writeOperatorStopped(stackName, marks);
  }

  private writeOperatorStopped(stackName: string, marks: Record<string, string>): void {
    const json = Object.keys(marks).length ? JSON.stringify(marks) : null;
    this.sqlite.prepare('UPDATE stacks SET operator_stopped_json = ?, operator_stopped_at = NULL WHERE name = ?').run(json, stackName);
  }

  /** C05 P2-5: a protected stack's last good declared volumes and writable binds (protectedDeclared), kept across restarts. */
  getLastGoodDeclared(stack: string): LastGoodDeclared | null {
    const row = this.sqlite.prepare('SELECT value_json FROM protected_declared WHERE stack = ?').get(stack) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as LastGoodDeclared) : null;
  }

  setLastGoodDeclared(stack: string, value: LastGoodDeclared): void {
    this.sqlite
      .prepare('INSERT INTO protected_declared (stack, value_json) VALUES (?, ?) ON CONFLICT(stack) DO UPDATE SET value_json = excluded.value_json')
      .run(stack, JSON.stringify(value));
  }

  updateStack(
    name: string,
    patch: Partial<
      Pick<
        StackRecord,
        | 'tier'
        | 'tags'
        | 'apiTier'
        | 'composeOverride'
        | 'backupDriver'
        | 'backupSchedule'
        | 'lastScheduledBackupAt'
        | 'customBackupCmd'
        | 'customRestoreCmd'
        | 'retentionCount'
        | 'httpProbeUrl'
        | 'logRegex'
        | 'startupGraceSec'
        | 'failureThreshold'
        | 'runbook'
        | 'pendingUpdate'
        | 'pendingUpdates'
        | 'failedUpdates'
        | 'skippedUpdates'
        | 'briefings'
      >
    >,
    opts: { guardChecked?: boolean } = {},
  ): StackRecord | undefined {
    // C02 fix round, ROOT A: the one place every stack write passes. Tags are a list of plain strings for every stack;
    // on a protected stack, dropping `protected` or changing a guarded field needs updateStackGuarded (guard.ts),
    // which sets guardChecked after the admin typed the name. Anything else throws, so a new caller fails closed.
    if ('tags' in patch) {
      const bad = invalidTags(patch.tags);
      if (bad) throw new Error(`Refusing to save ${name}: ${bad}`);
    }
    const current = this.getStack(name);
    if (!current) return undefined;
    const action = opts.guardChecked ? null : protectedChange(current, patch);
    if (action) throw new Error(`Refusing to change ${name}: it is protected, and ${action} goes through the guard (updateStackGuarded)`);
    // R14: `pendingUpdate` replaces (or adds) its own service's entry; null clears every entry.
    let pending = current.pendingUpdates ?? [];
    if (patch.pendingUpdates !== undefined) pending = patch.pendingUpdates;
    else if (patch.pendingUpdate === null) pending = [];
    else if (patch.pendingUpdate) {
      const one = patch.pendingUpdate;
      pending = pending.some((p) => p.serviceName === one.serviceName) ? pending.map((p) => (p.serviceName === one.serviceName ? one : p)) : [...pending, one];
    }
    const next = { ...current, ...patch, pendingUpdates: pending, pendingUpdate: pending[0] ?? null, updatedAt: new Date().toISOString() };
    // R09, the last line of defence: the merged row is checked against the stored shape, whoever the caller is. Only
    // the fields this patch sets can refuse it: a value an older version stored stays readable and saveable.
    const badField = invalidStackField(next, Object.keys(patch));
    if (badField) throw new Error(`Refusing to save ${name}: ${badField} has a value Quietus cannot store`);
    this.sqlite
      .prepare(`
        UPDATE stacks SET
          tier = ?, tags_json = ?, api_tier = ?, compose_override = ?,
          backup_driver = ?, backup_schedule = ?, last_scheduled_backup_at = ?,
          custom_backup_cmd = ?, custom_restore_cmd = ?,
          retention_count = ?, http_probe_url = ?, log_regex = ?,
          startup_grace_sec = ?, failure_threshold = ?, runbook = ?,
          pending_update_json = ?, failed_update_json = ?, skipped_updates_json = ?, briefings_json = ?, updated_at = ?
        WHERE name = ?
      `)
      .run(
        next.tier,
        JSON.stringify(next.tags),
        next.apiTier,
        next.composeOverride,
        next.backupDriver,
        next.backupSchedule,
        next.lastScheduledBackupAt,
        next.customBackupCmd,
        next.customRestoreCmd,
        next.retentionCount,
        next.httpProbeUrl,
        next.logRegex,
        next.startupGraceSec,
        next.failureThreshold,
        next.runbook,
        pending.length ? JSON.stringify(pending.map((p) => ({ ...p, heldReason: undefined }))) : null,
        next.failedUpdates?.length ? JSON.stringify(next.failedUpdates) : null,
        next.skippedUpdates?.length ? JSON.stringify(next.skippedUpdates) : null,
        next.briefings?.length ? JSON.stringify(next.briefings) : null,
        next.updatedAt,
        name,
      );
    return this.getStack(name);
  }

  addBackup(record: BackupRecord): void {
    this.sqlite
      .prepare(`
        INSERT INTO backups (id, stack_name, driver, backend, from_tag, location, size_bytes, created_at, verified, target_json, mounts_json, skipped_json, proof_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.stackName,
        record.driver,
        record.backend,
        record.fromTag,
        record.location,
        record.sizeBytes,
        record.createdAt,
        record.verified ? 1 : 0,
        record.target ? JSON.stringify(record.target) : null,
        record.mounts ? JSON.stringify(record.mounts) : null,
        record.skipped ? JSON.stringify(record.skipped) : null,
        record.proof ? JSON.stringify(record.proof) : null,
      );
  }

  listBackups(stackName?: string): BackupRecord[] {
    const rows = stackName
      ? (this.sqlite.prepare('SELECT * FROM backups WHERE stack_name = ? ORDER BY created_at DESC').all(stackName) as Array<Record<string, unknown>>)
      : (this.sqlite.prepare('SELECT * FROM backups ORDER BY created_at DESC LIMIT 200').all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      stackName: String(r.stack_name),
      driver: String(r.driver) as BackupDriver,
      backend: String(r.backend) as BackupRecord['backend'],
      fromTag: String(r.from_tag),
      location: String(r.location),
      sizeBytes: Number(r.size_bytes ?? 0),
      createdAt: String(r.created_at),
      verified: Boolean(r.verified),
      ...(r.target_json ? { target: JSON.parse(String(r.target_json)) as BackupTarget } : {}),
      ...(r.mounts_json ? { mounts: JSON.parse(String(r.mounts_json)) as BackupMount[] } : {}),
      ...(r.skipped_json ? { skipped: JSON.parse(String(r.skipped_json)) as BackupSkipped[] } : {}),
      ...(r.proof_json ? { proof: JSON.parse(String(r.proof_json)) as BackupProof } : {}),
      ...(Number(r.forget_failures ?? 0) > 0 ? { forgetFailures: Number(r.forget_failures) } : {}),
    }));
  }

  setBackupProof(id: string, proof: BackupProof): void {
    this.sqlite.prepare('UPDATE backups SET proof_json = ? WHERE id = ?').run(JSON.stringify(proof), id);
  }

  /** R07 P3-7: one more failed Restic forget for this record; returns the new count. */
  countForgetFailure(id: string): number {
    this.sqlite.prepare('UPDATE backups SET forget_failures = forget_failures + 1 WHERE id = ?').run(id);
    return Number((this.sqlite.prepare('SELECT forget_failures FROM backups WHERE id = ?').get(id) as { forget_failures?: number } | undefined)?.forget_failures ?? 0);
  }

  /** R07 round 3 P3-2: an operator retries a forget Quietus gave up on; false when the record is not this stack's. */
  resetForgetFailures(stackName: string, id: string): boolean {
    return this.sqlite.prepare('UPDATE backups SET forget_failures = 0 WHERE id = ? AND stack_name = ?').run(id, stackName).changes > 0;
  }

  deleteBackup(id: string): void {
    this.sqlite.prepare('DELETE FROM backups WHERE id = ?').run(id);
  }

  enqueue(input: {
    stackName: string;
    containerName?: string | null;
    kind: QueueItemKind;
    summary: string;
    payload?: Record<string, unknown>;
    /** Who asked for the job, for a refusal's work-log line (C02 round 3); Quietus's own checks by default. */
    actor?: GuardActor;
  }): QueueItem | null {
    const stack = this.getStack(input.stackName);
    // R05: a stack held after a failed rollback gets no agent work (it could start the stack on mixed data); its
    // failure went to an alert. null: nothing was queued.
    if (stack?.hold) return null;
    if (stack && isProtected(stack)) return this.refuseProtectedJob(stack, input);
    // U02: watch-only queues nothing Quietus decided by itself. A poll repeats a failing stack all day: said once a day.
    // An update is said once per version (its summary names it).
    if (input.kind !== 'manual-task' && input.actor !== 'admin' && this.getSettings().watchOnly) {
      const fix = input.kind === 'health-fix';
      this.wouldHave(input.stackName, fix ? `sent an agent to fix ${input.stackName}` : `sent an agent to do this: ${input.summary}`, fix ? input.summary : null, fix ? 24 : null);
      return null;
    }
    // Deduplicate active pending/running/deferred item for the same stack + kind, so a 15m watcher/health poll adds
    // no second row (and no second alert) while one waits.
    const existing = this.sqlite
      .prepare(`SELECT * FROM work_queue WHERE stack_name = ? AND kind = ? AND status IN ('pending', 'running', 'deferred') LIMIT 1`)
      .get(input.stackName, input.kind) as Record<string, unknown> | undefined;
    if (existing) return this.mapQueueRow(existing);

    // R15: over the 24h automatic attempt limit for this stack and kind, the job is kept as deferred with the time it
    // may run; the worker promotes it then. Manual tasks always bypass.
    const deferredUntil = input.kind === 'manual-task' ? null : this.breakerDeferral(input.stackName, input.kind);

    const item: QueueItem = {
      id: crypto.randomUUID(),
      stackName: input.stackName,
      containerName: input.containerName ?? null,
      kind: input.kind,
      status: deferredUntil ? 'deferred' : 'pending',
      summary: input.summary,
      payload: input.payload ?? {},
      attempts: 0,
      providerUsed: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      lastError: null,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(deferredUntil ? { deferredUntil } : {}),
    };
    this.sqlite
      .prepare(`
        INSERT INTO work_queue (
          id, stack_name, container_name, kind, status, summary, payload_json,
          attempts, provider_used, created_at, started_at, finished_at, last_error, actor, deferred_until
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        item.id,
        item.stackName,
        item.containerName,
        item.kind,
        item.status,
        item.summary,
        JSON.stringify(item.payload),
        item.attempts,
        item.providerUsed,
        item.createdAt,
        item.startedAt,
        item.finishedAt,
        item.lastError,
        item.actor ?? null,
        deferredUntil,
      );
    return item;
  }

  /**
   * The one way an update goes to the agent queue (WUD sync, watcher webhook, Quietus's own registry check): once per
   * (service, new tag), and per digest only for a floating tag (the tag stays the same), so one watcher sending a digest
   * and another not does not ask twice (review r2 P3-2). An earlier job for it in any status holds, so a cancel is not
   * undone by the next poll; except a stale cancel (review r2 P3-1): that update had gone, so its return is asked again.
   */
  queueAgentUpdate(stackName: string, serviceName: string, ev: NormalizedWatcherEvent): QueueItem | null {
    const floating = ev.newTag === ev.currentTag;
    const asked = this.sqlite
      .prepare(
        `SELECT 1 FROM work_queue WHERE stack_name = ? AND kind = 'major-update' AND json_extract(payload_json, '$.serviceName') = ?
           AND json_extract(payload_json, '$.newTag') = ? AND (? = 0 OR IFNULL(json_extract(payload_json, '$.digest'), '') = ?)
           AND IFNULL(json_extract(payload_json, '$.staleCancelled'), 0) = 0 LIMIT 1`,
      )
      .get(stackName, serviceName, ev.newTag, floating ? 1 : 0, ev.digest ?? '');
    if (asked) return null;
    return this.enqueue({
      actor: 'watcher',
      stackName,
      containerName: ev.containerName,
      kind: 'major-update',
      summary: `${ev.semverDiff.toUpperCase()} update ${ev.currentTag} -> ${ev.newTag} (${serviceName})`,
      payload: { ...ev, serviceName },
    });
  }

  /**
   * C02 fix round, P2: no agent job starts on a protected stack (every action it could take is refused, so it would
   * only spend a paid run). The job is stored as cancelled with the plain reason, logged once, and folded into the
   * same cancelled row for a day so a health poll does not add one every 15 minutes.
   */
  private refuseProtectedJob(stack: StackRecord, input: { stackName: string; containerName?: string | null; kind: QueueItemKind; summary: string; payload?: Record<string, unknown>; actor?: GuardActor }): QueueItem {
    const reason = protectedJobReason(stack.name);
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const recent = this.sqlite
      .prepare(`SELECT * FROM work_queue WHERE stack_name = ? AND kind = ? AND status = 'cancelled' AND last_error = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1`)
      .get(stack.name, input.kind, reason, since) as Record<string, unknown> | undefined;
    if (recent) return this.mapQueueRow(recent);
    const now = new Date().toISOString();
    const item: QueueItem = {
      id: crypto.randomUUID(),
      stackName: stack.name,
      containerName: input.containerName ?? null,
      kind: input.kind,
      status: 'cancelled',
      summary: input.summary,
      payload: input.payload ?? {},
      attempts: 0,
      providerUsed: null,
      createdAt: now,
      startedAt: null,
      finishedAt: now,
      lastError: reason,
    };
    this.sqlite
      .prepare(`
        INSERT INTO work_queue (
          id, stack_name, container_name, kind, status, summary, payload_json,
          attempts, provider_used, created_at, started_at, finished_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(item.id, item.stackName, item.containerName, item.kind, item.status, item.summary, JSON.stringify(item.payload), 0, null, now, null, now, reason);
    logRefusal(this, stack, 'agent-job', input.actor ?? 'scheduler', `${reason} Job: ${input.summary}`);
    return item;
  }

  listQueue(limit = 100): QueueItem[] {
    const rows = this.sqlite
      .prepare(`SELECT * FROM work_queue ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 WHEN 'deferred' THEN 2 WHEN 'escalated' THEN 3 ELSE 4 END, created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueueRow(r));
  }

  /** Every pending or running item for one stack, however long the queue is (R06: the agent overview). */
  listActiveQueueForStack(stackName: string): QueueItem[] {
    const rows = this.sqlite
      .prepare(`SELECT * FROM work_queue WHERE stack_name = ? AND status IN ('pending', 'running') ORDER BY created_at DESC`)
      .all(stackName) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueueRow(r));
  }

  getQueueItem(id: string): QueueItem | undefined {
    const row = this.sqlite.prepare(`SELECT * FROM work_queue WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapQueueRow(row) : undefined;
  }

  nextPendingQueueItem(): QueueItem | undefined {
    const row = this.sqlite
      .prepare(`SELECT * FROM work_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapQueueRow(row) : undefined;
  }

  updateQueueItem(
    id: string,
    patch: Partial<Pick<QueueItem, 'status' | 'attempts' | 'providerUsed' | 'startedAt' | 'finishedAt' | 'lastError' | 'payload' | 'deferredUntil'>>,
  ): void {
    const row = this.sqlite.prepare('SELECT * FROM work_queue WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return;
    const cur = this.mapQueueRow(row);
    const next = { ...cur, ...patch };
    // R15: the time only means something while the item is deferred.
    const deferredUntil = next.status === 'deferred' ? (next.deferredUntil ?? null) : null;
    this.sqlite
      .prepare(`
        UPDATE work_queue SET status = ?, attempts = ?, provider_used = ?, started_at = ?, finished_at = ?, last_error = ?,
          payload_json = ?, deferred_until = ?
        WHERE id = ?
      `)
      .run(next.status, next.attempts, next.providerUsed, next.startedAt, next.finishedAt, next.lastError, JSON.stringify(next.payload), deferredUntil, id);
  }

  /**
   * R15: deferred items whose breaker window has ended become pending (the worker calls this each tick, so no timer of
   * its own); the rest get their time moved if the window changed. Returns how many became pending.
   */
  promoteDeferredQueueItems(): number {
    const rows = this.sqlite.prepare(`SELECT * FROM work_queue WHERE status = 'deferred'`).all() as Array<Record<string, unknown>>;
    let promoted = 0;
    for (const q of rows.map((r) => this.mapQueueRow(r))) {
      const until = this.breakerDeferral(q.stackName, q.kind);
      if (!until && this.staleMajorUpdate(q)) {
        this.updateQueueItem(q.id, {
          status: 'cancelled',
          finishedAt: new Date().toISOString(),
          payload: { ...q.payload, staleCancelled: true },
          lastError: `The update ${String(q.payload.serviceName)} -> ${String(q.payload.newTag)} is no longer pending (applied, replaced or cleared while it waited); nothing to do.`,
        });
        promoted++;
      } else if (!until) {
        this.updateQueueItem(q.id, { status: 'pending' });
        promoted++;
      } else if (until !== q.deferredUntil) this.updateQueueItem(q.id, { deferredUntil: until });
    }
    return promoted;
  }

  /** 0.2.2: the owner skipped this update: a job that waits to install it goes. */
  cancelUpdateJobs(stackName: string, serviceName: string, newTag: string): void {
    const rows = this.sqlite
      .prepare(`SELECT * FROM work_queue WHERE stack_name = ? AND kind IN ('major-update', 'manual-task') AND status IN ('pending', 'deferred')`)
      .all(stackName) as Array<Record<string, unknown>>;
    for (const q of rows.map((r) => this.mapQueueRow(r))) {
      if (q.payload.serviceName !== serviceName || q.payload.newTag !== newTag) continue;
      this.updateQueueItem(q.id, { status: 'cancelled', finishedAt: new Date().toISOString(), payload: { ...q.payload, staleCancelled: true }, lastError: `You skipped the update of ${serviceName} to ${newTag}.` });
    }
  }

  /** Review r1: a major-update job for a (service, tag, digest) that is no longer that service's pending update. */
  private staleMajorUpdate(q: QueueItem): boolean {
    const { serviceName, newTag, digest } = q.payload;
    if (q.kind !== 'major-update' || typeof serviceName !== 'string' || typeof newTag !== 'string') return false;
    const p = pendingFor(this.getStack(q.stackName), serviceName);
    return !p || p.newTag !== newTag || (p.digest ?? '') !== (typeof digest === 'string' ? digest : '');
  }

  private mapQueueRow(r: Record<string, unknown>): QueueItem {
    return {
      id: String(r.id),
      stackName: String(r.stack_name),
      containerName: r.container_name ? String(r.container_name) : null,
      kind: String(r.kind) as QueueItemKind,
      status: String(r.status) as QueueItemStatus,
      summary: String(r.summary),
      payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
      attempts: Number(r.attempts ?? 0),
      providerUsed: r.provider_used ? String(r.provider_used) : null,
      createdAt: String(r.created_at),
      startedAt: r.started_at ? String(r.started_at) : null,
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      ...(r.actor ? { actor: String(r.actor) as NonNullable<QueueItem['actor']> } : {}),
      ...(r.deferred_until ? { deferredUntil: String(r.deferred_until) } : {}),
    };
  }

  /** `tally`: what the weekly digest counts and no other column says. */
  addWorkLog({ tally, ...input }: Omit<WorkLogEntry, 'id' | 'createdAt' | 'actorDetail'> & { tally?: WorkLogTally }): WorkLogEntry {
    // p17: the request that is running (if any) wrote a row of its own, so the action log adds none.
    const scope = requestScope.getStore();
    if (scope) {
      scope.logged = true;
      if (input.outcome !== 'info') scope.wrote = true;
    }
    const entry: WorkLogEntry = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      ...input,
      // U05: what set it off. Outside a request only Quietus's own timers act.
      actorDetail: scope?.who ?? (input.actor === 'quietus' ? 'scheduler' : null),
      // C05 round 2: the one choke point for every work log writer: the name-pattern pass (NAME=value) on every line.
      summary: redactSecrets(input.summary),
      details: input.details === null ? null : redactSecrets(input.details),
    };
    this.sqlite
      .prepare(`
        INSERT INTO work_logs (id, queue_id, stack_name, actor, provider, outcome, summary, details, created_at, actor_detail, tally)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.queueId,
        entry.stackName,
        entry.actor,
        entry.provider,
        entry.outcome,
        entry.summary,
        entry.details,
        entry.createdAt,
        entry.actorDetail,
        tally ?? null,
      );
    return entry;
  }

  /** U02: the work-log row for something watch-only did not do. The same line for the same stack is not repeated within `quietHours` (null: ever). */
  wouldHave(stackName: string, what: string, details: string | null, quietHours: number | null): void {
    const summary = redactSecrets(`Watch-only: would have ${what}`);
    const since = quietHours === null ? '' : new Date(Date.now() - quietHours * 3600_000).toISOString();
    if (this.sqlite.prepare('SELECT 1 FROM work_logs WHERE stack_name = ? AND summary = ? AND created_at > ? LIMIT 1').get(stackName, summary, since)) return;
    this.addWorkLog({ queueId: null, stackName, actor: 'quietus', provider: null, outcome: 'info', summary, details });
  }

  /** 0.2.2: how the last update of each stack ended (updated, rolled back or the rollback failed). */
  lastUpdates(): Map<string, Pick<WorkLogEntry, 'outcome' | 'summary' | 'createdAt'>> {
    const rows = this.sqlite
      .prepare("SELECT stack_name, outcome, summary, MAX(created_at) AS created_at FROM work_logs WHERE outcome IN ('updated', 'rolled-back', 'rollback-failed') GROUP BY stack_name")
      .all() as Array<{ stack_name: string; outcome: WorkLogEntry['outcome']; summary: string; created_at: string }>;
    return new Map(rows.map((r) => [r.stack_name, { outcome: r.outcome, summary: r.summary, createdAt: r.created_at }]));
  }

  listWorkLogs(limit = 100): WorkLogEntry[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM work_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      queueId: r.queue_id ? String(r.queue_id) : null,
      stackName: String(r.stack_name),
      actor: String(r.actor) as WorkLogEntry['actor'],
      provider: r.provider ? String(r.provider) : null,
      outcome: String(r.outcome) as WorkLogEntry['outcome'],
      summary: String(r.summary),
      details: r.details ? String(r.details) : null,
      createdAt: String(r.created_at),
      actorDetail: r.actor_detail ? String(r.actor_detail) : null,
    }));
  }

  /** U05: what the weekly digest reports. An agent's own closing row is left out: the updater wrote one for the same update. */
  weekCounts(since: string): WeekCounts {
    const rows = this.sqlite.prepare("SELECT outcome, tally FROM work_logs WHERE created_at > ? AND actor != 'agent'").all(since) as Array<{ outcome: string; tally: string | null }>;
    const of = (outcome: WorkLogEntry['outcome']) => rows.filter((r) => r.outcome === outcome).length;
    const jobs = this.sqlite.prepare('SELECT COUNT(*) AS n FROM work_queue WHERE finished_at > ? AND provider_used IS NOT NULL').get(since) as { n: number };
    return {
      updates: of('updated'),
      rollbacks: of('rolled-back'),
      failedRollbacks: of('rollback-failed'),
      agentJobs: Number(jobs.n),
      backups: rows.filter((r) => r.tally === 'backup-verified').length,
      reclaimedBytes: rows.reduce((n, r) => n + (r.tally?.startsWith('reclaimed:') ? Number(r.tally.slice(10)) : 0), 0),
    };
  }

  recordCircuitBreakerAttempt(stackName: string, kind: QueueItemKind): void {
    this.sqlite
      .prepare('INSERT INTO circuit_breakers (stack_name, attempted_at, kind) VALUES (?, ?, ?)')
      .run(stackName, new Date().toISOString(), kind);
  }

  /** R15: attempts in the window for this stack and job kind, oldest first. A row from before R15 (no kind) counts for every kind. */
  private breakerAttempts(stackName: string, kind: QueueItemKind, windowHours: number): string[] {
    const cutoff = new Date(Date.now() - windowHours * 3600_000).toISOString();
    const rows = this.sqlite
      .prepare('SELECT attempted_at FROM circuit_breakers WHERE stack_name = ? AND (kind = ? OR kind IS NULL) AND attempted_at >= ? ORDER BY attempted_at ASC')
      .all(stackName, kind, cutoff) as Array<{ attempted_at: string }>;
    return rows.map((r) => r.attempted_at);
  }

  recentCircuitBreakerCount(stackName: string, kind: QueueItemKind, windowHours = 24): number {
    return this.breakerAttempts(stackName, kind, windowHours).length;
  }

  /** R15: null when the breaker lets a (stack, kind) job run now; otherwise when it may (enough attempts leave the 24h window). */
  breakerDeferral(stackName: string, kind: QueueItemKind): string | null {
    const max = this.getSettings().maxAttemptsPer24h;
    const at = this.breakerAttempts(stackName, kind, 24);
    if (at.length < max) return null;
    // Below the limit once the (length - max + 1) oldest attempts are 24h old. max 0 never frees: a day from now, checked again.
    const freeing = at[at.length - max];
    return new Date((freeing ? Date.parse(freeing) : Date.now()) + 24 * 3600_000).toISOString();
  }

  getOverviewMetrics(): OverviewMetrics {
    const stacks = this.listStacks();
    const containers = stacks.flatMap((s) => s.containers);
    const unhealthy = containers.filter(
      (c) => c.health === 'unhealthy' || (c.state !== 'running' && c.state !== 'exited'),
    );
    const backups = this.listBackups();
    const logs = this.listWorkLogs(500);
    const settings = this.getSettings();

    const days: OverviewMetrics['dailySeries'] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400_000);
      const day = d.toISOString().slice(0, 10);
      const dayLogs = logs.filter((l) => l.createdAt.startsWith(day));
      const autoUpdates = dayLogs.filter((l) => l.outcome === 'updated').length;
      const agentFixes = dayLogs.filter((l) => l.outcome === 'fixed').length;
      const escalations = dayLogs.filter((l) => l.outcome === 'escalated' || l.outcome === 'rollback-failed').length;
      const healthyPct =
        containers.length === 0
          ? 100
          : Math.max(0, Math.min(100, Math.round(((containers.length - (i === 0 ? unhealthy.length : escalations)) / containers.length) * 100)));
      days.push({ day: day.slice(5), healthyPct, autoUpdates, agentFixes, escalations });
    }

    return {
      totalContainers: containers.length,
      unassignedStacks: stacks.filter((s) => s.tier === 'unassigned').length,
      pendingUpdates: stacks.filter((s) => s.pendingUpdate !== null).length,
      // an enabled provider whose env var is set (api-key) or whose login path exists (oauth-mount)
      providerReady: settings.providerChain.some((p) => p.enabled && !!p.authPathOrEnv && (p.authMode === 'api-key' ? !!process.env[p.authPathOrEnv] : !loginFolderMissing(p))),
      notifyFailing: configuredChannels(settings).filter((ch) => settings[ch.status]?.ok === false).map((ch) => ch.said),
      backupTotalBytes: backups.reduce((acc, b) => acc + b.sizeBytes, 0),
      backupCount: backups.length,
      backupPileUp: [], // filled in by BackupManager.pileUp (it knows the Restic snapshot counts)
      dailySeries: days,
    };
  }

  exportConfig(): { exportedAt: string; settings: QuietusSettings; stacks: StackRecord[] } {
    return {
      exportedAt: new Date().toISOString(),
      settings: this.getSettings(),
      stacks: this.listStacks(),
    };
  }

  /**
   * C02 fix round: tags are checked for every stack before anything is written (throws on a bad one). A protected
   * stack keeps `protected` and its guarded fields (GUARDED_FIELDS): an import is a bulk write with no typed name.
   * Returns the protected stacks whose import was trimmed, each with a refusal in the work log.
   */
  importConfig(data: { settings?: Partial<QuietusSettings>; stacks?: Array<Partial<StackRecord> & { name: string }> }): { keptProtected: string[]; droppedSettings: string[] } {
    // R09: the whole document is checked before any of it is written (BodyRefusedError names the stack and field),
    // and only the fields a caller may set are imported: a document never plants a pending update.
    const doc = parseImportDoc(data, this.getSettings(), (name) => this.getStack(name));
    for (const s of doc.stacks) {
      const bad = 'tags' in s.patch ? invalidTags(s.patch.tags) : null;
      if (bad) throw new Error(`stack ${s.name}: ${bad}`);
    }
    // One transaction: a write that still fails half way (a full disk) leaves nothing of the document behind.
    this.sqlite.exec('BEGIN');
    try {
      const kept = this.writeImport(doc);
      this.sqlite.exec('COMMIT');
      return { ...kept, droppedSettings: doc.droppedSettings };
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  private writeImport(doc: ImportDoc): { keptProtected: string[] } {
    if (doc.settings) this.updateSettings(doc.settings);
    const keptProtected: string[] = [];
    for (const s of doc.stacks) {
      const cur = this.getStack(s.name);
      if (!cur) {
        this.sqlite.prepare('INSERT OR IGNORE INTO stacks (name, updated_at) VALUES (?, ?)').run(s.name, new Date().toISOString());
      }
      const { patch, kept } = this.importPatch(cur, s.patch);
      if (cur && kept) {
        logRefusal(this, cur, 'tag-remove-protected', 'admin', 'config import never removes protected or changes its backup, restore, retention, compose or backup:skip= settings; kept');
        keptProtected.push(cur.name);
      }
      this.updateStack(s.name, patch);
    }
    return { keptProtected };
  }

  /** What an import really writes for one stack: a protected stack keeps `protected` and its guarded fields (`kept`). */
  private importPatch(cur: StackRecord | undefined, given: Partial<StackRecord>): { patch: Partial<StackRecord>; kept: boolean } {
    const patch: Partial<StackRecord> = { ...given };
    // U07: a field a compose label sets is not imported (the next sync would undo it); `protected` still arrives.
    for (let hit = cur && changesLabelledField(cur, patch); cur && hit; hit = changesLabelledField(cur, patch)) {
      const protect = hit.field === 'tags' && patch.tags?.includes('protected') && !isProtected(cur);
      delete patch[hit.field];
      if (protect) patch.tags = [...cur.tags.filter((t) => t !== 'blue-green'), 'protected'];
      if (protect) break;
    }
    if (!cur || !protectedChange(cur, patch)) return { patch, kept: false };
    if (!Array.isArray(patch.tags) || !patch.tags.includes('protected')) patch.tags = [...(patch.tags ?? cur.tags).filter((t) => t !== 'protected'), 'protected'];
    // R07 round 3 P1-2: the backup:skip= tags stay as they are, like protected.
    const skip = (t: string) => t.startsWith('backup:skip=');
    patch.tags = [...(patch.tags ?? []).filter((t) => !skip(t)), ...cur.tags.filter(skip)];
    for (const f of [...GUARDED_FIELDS, ...BACKUP_POLICY_FIELDS]) if (f in patch) Object.assign(patch, { [f]: cur[f] });
    return { patch, kept: true };
  }

  /**
   * X13: a dry run of importConfig. Same checks, same trimming of protected stacks, nothing written. A setting that holds a
   * secret (its name says secret, url, token, key or password) is listed as changed, never with its values.
   */
  previewImport(data: Parameters<QuietusDB['importConfig']>[0]): ImportPreview {
    const doc = parseImportDoc(data, this.getSettings(), (name) => this.getStack(name));
    for (const s of doc.stacks) {
      const bad = 'tags' in s.patch ? invalidTags(s.patch.tags) : null;
      if (bad) throw new Error(`stack ${s.name}: ${bad}`);
    }
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const at = (o: object, k: string): unknown => (o as Record<string, unknown>)[k];
    const now = this.getSettings();
    const settings: ImportPreview['settings'] = [];
    for (const [key, to] of Object.entries(doc.settings ?? {})) {
      const from = at(now, key);
      if (same(from, to)) continue;
      settings.push(SECRET_SETTINGS.has(key) ? { key, secret: true } : { key, from, to });
    }
    const stacks: ImportPreview['stacks'] = [];
    const keptProtected: string[] = [];
    for (const s of doc.stacks) {
      const cur = this.getStack(s.name);
      const { patch, kept } = this.importPatch(cur, s.patch);
      if (cur && kept) keptProtected.push(cur.name);
      const fields = Object.entries(patch)
        .filter(([f, to]) => !cur || !same(at(cur, f), to))
        .map(([field, to]) => ({ field, from: cur ? at(cur, field) : undefined, to }));
      if (!cur || fields.length) stacks.push({ name: s.name, isNew: !cur, fields });
    }
    return { settings, stacks, droppedSettings: doc.droppedSettings, keptProtected };
  }

  listTemplates(): ComposeTemplate[] {
    const rows = this.sqlite.prepare('SELECT * FROM compose_templates ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      composeYaml: String(r.compose_yaml),
      envTemplate: String(r.env_template ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  saveTemplate(input: { id?: string; name: string; description: string; composeYaml: string; envTemplate?: string }): ComposeTemplate {
    const now = new Date().toISOString();
    const id = input.id || crypto.randomUUID();
    this.sqlite
      .prepare(`
        INSERT INTO compose_templates (id, name, description, compose_yaml, env_template, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          compose_yaml = excluded.compose_yaml,
          env_template = excluded.env_template,
          updated_at = excluded.updated_at
      `)
      .run(id, input.name, input.description, input.composeYaml, input.envTemplate ?? '', now, now);
    return this.listTemplates().find((t) => t.id === id)!;
  }

  deleteTemplate(id: string): void {
    this.sqlite.prepare('DELETE FROM compose_templates WHERE id = ?').run(id);
  }

  createOperatorApiKey(input: { name: string; scope: OperatorApiScope; allowEnvAccess: boolean }): { record: OperatorApiKeyRecord; rawKey: string } {
    const rawKey = `qts_${crypto.randomBytes(24).toString('hex')}`;
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const record: OperatorApiKeyRecord = {
      id: crypto.randomUUID(),
      name: input.name,
      prefix: rawKey.slice(0, 12),
      scope: input.scope,
      allowEnvAccess: input.allowEnvAccess,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.sqlite
      .prepare(`
        INSERT INTO operator_api_keys (id, name, prefix, key_hash, scope, allow_env_access, created_at, last_used_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
      `)
      .run(record.id, record.name, record.prefix, hash, record.scope, record.allowEnvAccess ? 1 : 0, record.createdAt);
    return { record, rawKey };
  }

  listOperatorApiKeys(): OperatorApiKeyRecord[] {
    const rows = this.sqlite.prepare('SELECT * FROM operator_api_keys ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      prefix: String(r.prefix),
      scope: String(r.scope) as OperatorApiScope,
      allowEnvAccess: Boolean(r.allow_env_access),
      createdAt: String(r.created_at),
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }

  revokeOperatorApiKey(id: string): void {
    this.sqlite.prepare('UPDATE operator_api_keys SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  verifyOperatorApiKey(rawKey: string): OperatorApiKeyRecord | null {
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const row = this.sqlite
      .prepare('SELECT * FROM operator_api_keys WHERE key_hash = ? AND revoked_at IS NULL')
      .get(hash) as Record<string, unknown> | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    this.sqlite.prepare('UPDATE operator_api_keys SET last_used_at = ? WHERE id = ?').run(now, String(row.id));
    return {
      id: String(row.id),
      name: String(row.name),
      prefix: String(row.prefix),
      scope: String(row.scope) as OperatorApiScope,
      allowEnvAccess: Boolean(row.allow_env_access),
      createdAt: String(row.created_at),
      lastUsedAt: now,
      revokedAt: null,
    };
  }

  listLabelMacros(): LabelMacro[] {
    const rows = this.sqlite.prepare('SELECT * FROM label_macros ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      action: String(r.action) === 'remove' ? 'remove' : 'set',
      entries: JSON.parse(String(r.entries_json || '[]')) as string[],
      createdAt: String(r.created_at),
    }));
  }

  saveLabelMacro(input: { id?: string; name: string; action: 'set' | 'remove'; entries: string[] }): LabelMacro {
    const id = input.id || crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO label_macros (id, name, action, entries_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, action = excluded.action, entries_json = excluded.entries_json`,
      )
      .run(id, input.name.trim(), input.action, JSON.stringify(input.entries), createdAt);
    return { id, name: input.name.trim(), action: input.action, entries: input.entries, createdAt };
  }

  deleteLabelMacro(id: string): void {
    this.sqlite.prepare('DELETE FROM label_macros WHERE id = ?').run(id);
  }
}
