export type UpdateTier = 'unassigned' | 'auto-all' | 'auto-minor' | 'agent-only' | 'pinned';

export type ApiAccessTier = 'L0' | 'L1' | 'L2' | 'L3';

export type BackupBackend = 'zstd' | 'restic';

export type BackupDriver = 'auto' | 'postgres' | 'mysql' | 'sqlite' | 'volume-tar' | 'custom' | 'none';

export type WatcherKind = 'wud' | 'diun' | 'custom';

/** Who found a pending update: a watcher, or Quietus's own registry check of a floating tag (C03). */
export type UpdateSource = WatcherKind | 'registry';

export interface DetectedWatcher {
  kind: 'wud' | 'diun' | 'watchtower';
  containerName: string;
  stackName: string;
  image: string;
  state: string;
}

export interface StackFileItem {
  relPath: string;
  sizeBytes: number;
  isCompose: boolean;
  isEnv: boolean;
}

export interface StackImageInfo {
  id: string;
  repoTags: string[];
  sizeBytes: number;
  inUseBy: string[];
  createdAt: string;
  /** R22: why the server keeps this image (pinned, or a service's current or previous image); no Delete while set. */
  reservedReason?: string | null;
}

export interface ComposeTemplate {
  id: string;
  name: string;
  description: string;
  composeYaml: string;
  envTemplate: string;
  createdAt: string;
  updatedAt: string;
}

export type OperatorApiScope = 'read' | 'tags-and-tiers' | 'lifecycle-ops' | 'full-access';

export interface OperatorApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scope: OperatorApiScope;
  allowEnvAccess: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export type SandboxDriver = 'sibling-container' | 'sbx-microvm';

export type ThemeId = 'sisyphus' | 'obsidian' | 'duskwood' | 'midnight' | 'forest' | 'daylight';

export type QueueItemKind = 'health-fix' | 'major-update' | 'manual-task';

/**
 * `declined`: the agent looked and chose to leave the stack as it was (e.g. a risky major update), with its reason.
 * `deferred` (R15): the 24-hour breaker refused it for now; it becomes pending at `deferredUntil`.
 */
export type QueueItemStatus = 'pending' | 'running' | 'resolved' | 'declined' | 'escalated' | 'cancelled' | 'deferred';

export interface ContainerRecord {
  id: string;
  name: string;
  stackName: string;
  serviceName: string;
  image: string;
  /** The image id the container runs (Docker's ImageID); stored per service on each sync (service_images, C01 round 4). */
  imageId?: string;
  currentTag: string;
  state: string;
  health: string;
  exitCode: number | null;
  diagnosis: string | null;
  startedAt: string | null;
  composeFile: string | null;
  ports: string[];
  /** `name` is the volume's name for a named volume (R05: a volume restore mounts it alone by name); `readOnly` only when it is. */
  mounts: Array<{ source: string; destination: string; type: string; name?: string; readOnly?: boolean }>;
  envHints: Record<string, string>;
  labels: Record<string, string>;
  /** U07: quietus.* labels the image itself carries; Docker mixes them in, and only the compose file may set one. Not stored. */
  imageLabels?: string[];
  lastSeenAt: string;
  /** C03: set on the UI's stack list only: the image runs a floating tag, pinned by Quietus or not (registry.ts imageFloats). */
  floating?: boolean;
  /** U04: set on the UI's stack list only: the container runs a database server (rehearsal/mounts.ts containerDbKind). */
  database?: boolean;
}

/** One container's networks and host ports, asked and got (GET /stacks/:name/why). */
export interface ContainerWhy {
  name: string;
  state: string;
  networks: string[];
  /** `host`, `none` or `container:<id>`: it has no network of its own, by choice. */
  sharesNetwork: string | null;
  ports: Array<{ host: string; container: string; open: boolean; heldBy: { container: string; stack: string } | null }>;
  diagnosis: string | null;
}

export type BackupSchedule = 'off' | 'every-12h' | 'daily-03' | 'weekly-sun-03';

/** 0.2.2: the operation that holds a stack now (its lock), for the page. */
export interface StackActivity {
  op: string;
  startedAt: string;
  /** Where an update is, in plain words. */
  step?: string;
  /** Containers Quietus itself stopped for the backup: down on purpose, not a fault. */
  stopped?: string[];
}

export interface StackRecord {
  name: string;
  tier: UpdateTier;
  tags: string[];
  apiTier: ApiAccessTier;
  composeFile: string | null;
  composeOverride: string | null;
  backupDriver: BackupDriver;
  backupSchedule: BackupSchedule;
  lastScheduledBackupAt: string | null;
  customBackupCmd: string | null;
  customRestoreCmd: string | null;
  retentionCount: number;
  httpProbeUrl: string | null;
  logRegex: string | null;
  startupGraceSec: number;
  failureThreshold: number;
  runbook: string;
  /** The first of pendingUpdates (null when none): what a one-update view (the stack row, the Update click) shows. */
  pendingUpdate: PendingUpdate | null;
  /**
   * R14: one pending update per service, in the order they arrived. Writing `pendingUpdate` replaces that service's
   * entry (null clears them all); `pendingUpdates` replaces the list. Absent on a record not read from the database.
   */
  pendingUpdates?: PendingUpdate[];
  /** The last failed update per service (R02): automatic paths never try that tag (and digest) again; a success of that service clears its entry. */
  failedUpdates?: FailedUpdate[];
  /** 0.2.2: updates the owner skipped, one per service and tag, and those skipped before (`ended`), whose reason is shown again. */
  skippedUpdates?: SkippedUpdate[];
  /** 0.2.2: the last update briefing of each service (briefing.ts). */
  briefings?: Briefing[];
  /** 0.2.2: set on read for the UI (never stored): the service an agent is reading about now. */
  briefingNow?: string;
  /** Volumes of another Compose project an operator confirmed this stack may use (r01b); `up` treats them as its own. */
  confirmedForeignVolumes?: string[];
  /** 0.2.2: set on read for the UI (never stored): the operation running on this stack now. */
  activity?: StackActivity;
  /** 0.2.2: set on read for the UI (never stored): how the last update of this stack ended. */
  lastUpdate?: Pick<WorkLogEntry, 'outcome' | 'summary' | 'createdAt'>;
  /** R05: the stack is held after a failed rollback (see StackHold); null or absent when not held. */
  hold?: StackHold | null;
  /**
   * R11: containers the operator stopped (container name -> when, ISO time); absent when none is. The monitor leaves a
   * marked container alone until it starts again, and nothing automatic updates the stack while any is marked.
   */
  operatorStopped?: Record<string, string>;
  /** U07: the fields a compose label sets (field -> label), so they are read-only here; absent when none is. */
  labelFields?: Partial<Record<'tier' | 'tags' | 'backupSchedule' | 'httpProbeUrl', string>>;
  /** U07: the tags the quietus.tags label lists; `protected` can be on the stack without being in it. */
  labelTags?: string[];
  /** U07: what is wrong with the stack's quietus.* labels, in plain words. */
  labelWarnings?: string[];
  containers: ContainerRecord[];
  updatedAt: string;
}

export interface PendingUpdate {
  serviceName: string;
  containerName: string;
  currentTag: string;
  newTag: string;
  semverDiff: 'patch' | 'minor' | 'major' | 'digest' | 'unknown';
  watcher: UpdateSource;
  detectedAt: string;
  /** The new image's digest when the watcher sent one (WUD `result.digest`, Diun `digest`): tells two builds of one floating tag apart. */
  digest?: string;
  /**
   * C01 round 3: set while a rehearsal recipe holds this update (draft, stale, costly, unparseable, ...), cleared when
   * the update runs. `wayOut`: what releases it: rehearse (prove the recipe again), click (the owner's Update click
   * accepts the costs), delete (delete the recipe; always possible).
   */
  recipeHold?: { reason: string; wayOut: RecipeWayOut[]; at: string };
  /**
   * C03: set on read (never stored) for a pending update from Quietus's own registry check that has no digest: why
   * nothing applies it, the owner's click included. One with a digest is applied by repo@digest and has none.
   */
  heldReason?: string;
  /**
   * c04-ui round 2 P3: set on read for the UI (never stored): the recipe this update would replay costs something, so
   * the button says Review and approve. Only the label; the click's 409 needsApproval is what decides.
   */
  recipeCosts?: boolean;
  /**
   * U04: set on read for the UI (never stored): the service is a database and this update is, or may be, a new major
   * version of it, so no tier installs it on its own (database-guard.ts).
   */
  databaseHold?: 'major' | 'unproven';
  /** 0.3.0: set on read for the UI (never stored): why this update waits; absent when it runs at the next check (waits.ts). */
  wait?: UpdateWait;
  /** 0.3.1: set on read: how big it is, and whether Quietus installs it by itself. The label in the lists. */
  mark?: UpdateMark;
  /** 0.3.0, for the page: its data has to be moved, and Quietus can do that here. */
  move?: boolean;
}

export interface UpdateMark {
  /** `choice`: small or of unknown size, and Quietus does not install it by itself. */
  kind: 'major' | 'itself' | 'choice';
  byItself: boolean;
  /** The app's update window (`02-05`), when it has one. */
  window?: string;
}

/** 0.3.0: a wait is a note: the reason, what ends it, since when, and where to read about the update. */
export interface UpdateWait {
  why: string;
  ends: string;
  /** Only the owner can end it. */
  owner: boolean;
  since: string;
  /** When Quietus looks again by itself. */
  next?: string;
  link: string | null;
}

export type RecipeWayOut = 'rehearse' | 'click' | 'delete';

export interface FailedUpdate {
  serviceName: string;
  tag: string;
  /** The digest that failed, when known; a later image under the same tag with another digest is tried (R02). */
  digest?: string;
  failedAt: string;
  /** 'interrupted' while the update runs: a Quietus restart mid-update leaves it, so the update is not retried on its own. */
  message: string;
  /** 0.2.2: only the download failed, for a reason that passes; from this time on the update may run by itself again. */
  retryAt?: string;
  /** How many times Quietus tried this download by itself, for the wait before the next one. */
  tries?: number;
  /** 0.2.2: the sentence (log or agent) that says the data has to be moved by hand. Blocks newer versions too. */
  manualMove?: string;
}

/** 0.2.2: an update the owner chose not to see. It covers the version behind the tag, not the tag: 19.1 is offered when 19.0 was skipped. */
export interface SkippedUpdate {
  /** The pending update as it was when skipped; put back when the skip is ended by hand. */
  update: PendingUpdate;
  reason: string;
  skippedAt: string;
  /** When Quietus asks the owner to look at it again (YYYY-MM-DD). The skip itself stays until it is ended. */
  reviewOn: string;
  /** What the tag held when skipped, when the registry said so. With neither, a moving tag is skipped whole. */
  digest?: string;
  version?: string;
  /** Set when it no longer hides anything: the owner ended it, or a newer version came. Kept for its reason. */
  ended?: { at: string; by: 'owner' | 'newer-version' };
}

/** 0.2.2: what an agent said about an update after reading its release notes and bug reports. Advice: only `move` holds an automatic update back (0.3.1). */
export interface Briefing {
  serviceName: string;
  currentTag: string;
  newTag: string;
  digest?: string;
  /** `move`: something has to be changed by hand first. `unsure`: the notes do not settle it. `failed`: no answer. */
  verdict: 'go' | 'wait' | 'move' | 'unsure' | 'failed';
  why: string;
  points: string[];
  /** How many releases' notes the agent was given. */
  releases: number;
  at: string;
  by: 'owner' | 'quietus';
  provider?: string;
}

export interface BackupRecord {
  id: string;
  stackName: string;
  driver: BackupDriver;
  backend: BackupBackend;
  fromTag: string;
  location: string;
  sizeBytes: number;
  createdAt: string;
  verified: boolean;
  /**
   * What the backup was taken from (R05): the service and container, and for a folder backup the mount (destination in
   * the container, source on the host). A restore empties and refills only this mount, and refuses when the service now
   * mounts something else there. Absent on records from before R05.
   */
  target?: BackupTarget;
  /**
   * R07: a folder backup saves every writable folder mount of the stack, one archive each (`file`, beside the
   * manifest the location names). Absent on records from before R07, which hold the one mount in `target`.
   */
  mounts?: BackupMount[];
  /** R07: the writable mounts this backup did not save, and why; a restore leaves them as they are. */
  skipped?: BackupSkipped[];
  /** U03: what came of restoring it in a throwaway copy. Absent: never tried (a custom command, the switch off, an older record). */
  proof?: BackupProof;
  /** R07 P3-7: failed Restic forgets of this record's snapshot; at FORGET_TRIES Quietus stops trying and says so once. */
  forgetFailures?: number;
}

/** R07 P3-7: failed Restic forgets of one record before Quietus stops retrying it (round 3: the backup row can retry). */
export const FORGET_TRIES = 5;

/** Quietus gave up forgetting this record's snapshot: the backup row says so and shows Retry forget. */
export function forgetGaveUp(b: Pick<BackupRecord, 'forgetFailures'>): boolean {
  return (b.forgetFailures ?? 0) >= FORGET_TRIES;
}

export interface BackupProof {
  /** `not-tried`: the try itself could not run or tell (no space, the database does not start alone); it says nothing about the backup. */
  state: 'restored' | 'failed' | 'not-tried';
  at: string;
  detail: string;
  /** The id of the database image it was loaded into, so a later try uses the same one while it is still here. */
  image?: string;
}

export interface BackupTarget {
  service: string;
  container: string;
  destination?: string;
  source?: string;
}

export interface BackupMount {
  service: string;
  container: string;
  destination: string;
  source: string;
  /** The archive's file name in the backup folder. */
  file: string;
  /** Size of the folder when measured, before compression; null when it could not be measured (copied with no limit set). */
  bytes: number | null;
  /** True when the folder was empty (checked on the mount itself): the archive holds only the folder's own entry. */
  empty?: boolean;
}

export interface BackupSkipped {
  service: string;
  destination: string;
  source: string;
  /** Measured size; null when not measured (a database stack) or the measure ran out of time. */
  bytes: number | null;
  reason: string;
}

/** Set when a rollback failed (R05): nothing automatic starts or updates the stack until an operator clears it. */
export interface StackHold {
  reason: string;
  since: string;
  /**
   * R05 P2-3: containers left stopped under the hold, with the restart policy each had before Quietus set it to `no`
   * (so a Docker restart does not start them on half-restored data). Clearing the hold gives each its policy back.
   */
  restartPolicies?: Record<string, string>;
}

export interface QueueItem {
  id: string;
  stackName: string;
  containerName: string | null;
  kind: QueueItemKind;
  status: QueueItemStatus;
  summary: string;
  payload: Record<string, unknown>;
  attempts: number;
  providerUsed: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  /** Who queued it (C05, c02 review P3-4): the worker's refusal names the real caller. Absent on rows from before. */
  actor?: 'admin' | 'operator' | 'agent' | 'scheduler' | 'watcher';
  /** R15: when a deferred item may run (the breaker's window for its stack and kind ends). Null otherwise. */
  deferredUntil?: string | null;
}

export interface WorkLogEntry {
  id: string;
  queueId: string | null;
  stackName: string;
  actor: 'quietus' | 'agent' | 'user';
  provider: string | null;
  outcome: 'info' | 'updated' | 'fixed' | 'declined' | 'rolled-back' | 'rollback-failed' | 'escalated' | 'error';
  summary: string;
  details: string | null;
  createdAt: string;
  /** U05: what set it off: a UI username, `key:<operator key>`, `watcher:wud`, `agent` or `scheduler`. Null on rows from before. */
  actorDetail: string | null;
}

export interface ProviderEntry {
  id: string;
  provider: 'claude' | 'codex' | 'agy';
  model: string;
  effort: 'low' | 'medium' | 'high';
  enabled: boolean;
  authMode: 'api-key' | 'oauth-mount';
  authPathOrEnv: string;
  sandboxImage: string;
}

export interface ApiTierPolicy {
  tier: ApiAccessTier;
  label: string;
  description: string;
  allowedActions: string[];
  allowlistedCommands: string[];
}

export interface LabelRule {
  id: string;
  labelKey: string;
  matchValue?: string;
  badge: string;
}

export interface LabelMacro {
  id: string;
  name: string;
  action: 'set' | 'remove';
  entries: string[];
  createdAt: string;
}

/** R34: `writer` (a stack) may mount, writable, the data of `target`: a protected stack's name, or a folder's absolute path. */
export interface TrustedWriter {
  writer: string;
  target: string;
}

/** A change of settings. Null empties one that another machine keeps to itself (an empty text there means: not changed). */
export type SettingsPatch = { [K in keyof QuietusSettings]?: QuietusSettings[K] | null };
/** Settings as a page has them. Another machine's secret ones come empty; `hiddenSettings` names those that are filled in (app.ts settingsFor). */
export type ShownSettings = QuietusSettings & { hiddenSettings?: string[] };

/** What an agent needs and when one starts by itself. An import into a helper leaves these out. */
export const AGENT_SETTINGS = ['providerChain', 'agentOnFailedUpdate', 'briefBigUpdates'] as const;

export interface QuietusSettings {
  theme: ThemeId;
  watcherKind: WatcherKind;
  watcherWebhookSecret: string;
  /** R21: also accept the webhook secret as ?secret= in the URL (it then shows up in proxy and access logs). Off by default. */
  webhookSecretInQuery: boolean;
  wudApiUrl: string;
  operatorApiEnabled: boolean;
  backupBackend: BackupBackend;
  resticRepo: string;
  resticPasswordEnv: string;
  defaultRetentionCount: number;
  /** R05: minutes a restore's load may take before it is stopped and the stack held. */
  restoreTimeoutMin: number;
  /**
   * R05 P2-4: container names a folder restore may leave running when they mount / or Docker's data root read-only
   * (monitors such as cAdvisor); any other reader above the folder refuses the restore. Empty by default.
   */
  restoreAllowedReaders: string[];
  /** R34: the stacks the owner lets write to protected data, one pair each. Empty by default: every other writer is refused. */
  trustedWriters: TrustedWriter[];
  /**
   * R07: the largest folder (GB) a backup copies; a bigger one not tagged `backup:skip=<path>` fails the backup before
   * anything is copied. 0 = no limit.
   */
  backupMountMaxGb: number;
  /** U03: restore every backup in a throwaway copy, when it is taken and once a week. */
  proveBackups: boolean;
  /** C03: tags that move (`latest`, `stable`, ...); a tag without a digit or a bare major (`15`) floats too. Checked against the registry by digest. */
  floatingTags: string[];
  defaultStartupGraceSec: number;
  defaultFailureThreshold: number;
  maxBatchSize: number;
  maxAttemptsPer24h: number;
  maxTurnsPerAttempt: number;
  /** C05: how long a rehearsal token (one copy's agent) stays valid, in minutes. */
  agentMaxMinutes: number;
  /** C05: how many recipes one agent session may submit for a replay on a fresh copy. */
  agentMaxAttempts: number;
  /** C05: after an unattended update failed twice, send an agent at a copy by itself. Off by default; the owner's own "send an agent" is not gated by it. */
  agentOnFailedUpdate: boolean;
  /** 0.3.0: folders on top of the stacks folder where Quietus looks for scripts that read an app's data before it moves it. */
  moveScanDirs?: string[];
  /** 0.3.0: `<stack> <file:line>` or `<stack> <container>`: the owner says this one is fine when the app moves. */
  moveOutsideOk?: string[];
  /** 0.2.2: brief the owner on each new major version by itself, a few a day. Off by default: each one uses the AI plan. */
  briefBigUpdates: boolean;
  /** U02: Quietus logs what it would have done and does nothing by itself; the owner's own clicks still run. On for a new install (index.ts). */
  watchOnly: boolean;
  sandboxDriver: SandboxDriver;
  systemPrompt: string;
  discordWebhookUrl: string;
  genericWebhookUrl: string;
  discordWebhookStatus?: { ok: boolean; at: string; message: string } | null;
  genericWebhookStatus?: { ok: boolean; at: string; message: string } | null;
  /** U08: the topic's full address (https://ntfy.sh/my-topic); the token only for a topic that needs one. */
  ntfyUrl: string;
  ntfyToken: string;
  ntfyStatus?: { ok: boolean; at: string; message: string } | null;
  /** U08: the Gotify server's address and an application token. */
  gotifyUrl: string;
  gotifyToken: string;
  gotifyStatus?: { ok: boolean; at: string; message: string } | null;
  /** U08: an Apprise API notify address (http://apprise:8000/notify/my-key). */
  appriseUrl: string;
  appriseStatus?: { ok: boolean; at: string; message: string } | null;
  /** U01: gets a GET after every successful health check round (30 s); '' = off. */
  heartbeatUrl: string;
  heartbeatStatus?: { ok: boolean; at: string; message: string } | null;
  /** U05: one message a week on what Quietus did, through the alert channels. */
  weeklyDigest: boolean;
  /** U05: when the digest was switched on or last sent; the next one covers what came after. */
  digestSentAt?: string | null;
  trustProxyHeader: string;
  providerChain: ProviderEntry[];
  apiTiers: ApiTierPolicy[];
  pinnedImages?: string[];
  labelRules?: LabelRule[];
  /** 0.2.3: where Sablier answers (http://sablier:10000); '' = Quietus wakes sleeping apps through Docker. */
  sablierUrl?: string;
  /** Rehearsal (C01). Scratch dir for copies and dumps; '' = rehearsals off. */
  rehearsalDir?: string;
  rehearsalCopyMaxMb?: number;
  rehearsalSettleMaxS?: number;
  rehearsalFastfailS?: number;
  rehearsalAllowHosts?: string[];
  rehearsalNetworkDefault?: 'sealed' | 'downloads' | 'open';
  /** Env name words that mark a credential (`|`-separated, case-insensitive): open mode refused, values redacted. */
  rehearsalSecretNames?: string;
  /** Rule A: hash sqlite files before and after a copy; unchanged = the result counts. */
  rehearsalSqliteHashCheck?: boolean;
  /** Rule B: stacks whose redis/valkey/keydb holds primary data (not rehearsed instead of started empty). */
  rehearsalRedisPrimaryStacks?: string[];
  /** Rule B: a redis cache started empty: 'note' (default) passes with a note; 'advisory' never counts toward an auto-update. */
  rehearsalRedisCache?: 'note' | 'advisory';
  /** D5: a recipe with costs waits for an owner click ('wait') or runs with a notice listing them ('warn'); a protected stack always waits. */
  costlyRecipePolicy?: 'wait' | 'warn';
  /** C04: a live update replays a recipe only when its rehearsal passed less than this many hours ago. */
  rehearsalMaxAgeH?: number;
  /** C04: regexes (case-insensitive) on a failed live update's log that skip the one retry (the ladder). */
  ladderStopPatterns?: string[];
  /** IPv4 range rehearsal networks take their /27 subnets from. */
  rehearsalSubnetPool?: string;
}

/** U02: one line of the startup check, in plain words. */
export interface SetupCheck {
  id: 'docker' | 'stacks' | 'backups' | 'agent-image';
  ok: boolean;
  message: string;
}

export interface OverviewMetrics {
  totalContainers: number;
  unassignedStacks: number;
  pendingUpdates: number;
  /** An enabled agent provider has its key (api-key) or its login mount (oauth-mount), so an agent can actually run. */
  providerReady: boolean;
  /** R26: the configured alert channels whose last message did not arrive ("Discord", "the generic webhook"); empty when alerts get through. */
  notifyFailing: string[];
  backupTotalBytes: number;
  /** Stacks keeping more than PILE_UP_LIMIT restore points or Restic snapshots: old backups are not being removed. */
  backupPileUp: Array<{ stack: string; records: number; snapshots: number | null }>;
  backupCount: number;
  dailySeries: Array<{
    day: string;
    healthyPct: number;
    autoUpdates: number;
    agentFixes: number;
    escalations: number;
  }>;
}

export type HostImageStatus = 'in-use' | 'reserved' | 'unused-tagged' | 'dangling';

export interface HostImageInfo {
  id: string;
  repoTags: string[];
  sizeBytes: number;
  createdAt: string;
  inUseBy: string[];
  status: HostImageStatus;
  referencedByStacks: string[];
  reservedReason: string | null;
  pinned: boolean;
}

/** An anonymous volume (Docker made it for an image's VOLUME folder) that no container uses, running or stopped. */
export interface OrphanVolumeInfo {
  name: string;
  sizeBytes: number;
  createdAt: string;
}

export interface ContainerResourceStats {
  containerId: string;
  containerName: string;
  stackName: string;
  cpuPercent: number;
  memUsedBytes: number;
  memLimitBytes: number;
  writableBytes: number;
  volumeBytes: number;
}

export interface StackResourceStats {
  stackName: string;
  cpuPercent: number;
  memUsedBytes: number;
  volumeBytes: number;
  writableBytes: number;
}

export interface FleetStatsSnapshot {
  updatedAt: string;
  byContainer: Record<string, ContainerResourceStats>;
  byStack: Record<string, StackResourceStats>;
}
