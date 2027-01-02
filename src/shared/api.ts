// T08: response bodies the server builds and the client reads. Both import these, so renaming a field fails typecheck
// on whichever side was not changed (a `tier` -> `policy` rename no longer compiles on the server and breaks the browser).
import type { MachineLook, MachineView } from './machine-levels.js';
import type {
  BackupRecord,
  OverviewMetrics,
  QueueItem,
  QuietusSettings,
  SetupCheck,
  StackFileItem,
  StackRecord,
  WorkLogEntry,
} from './types.js';

/** X13: what a config import would change. A secret setting is named, never shown. */
export interface ImportPreview {
  settings: Array<{ key: string; from?: unknown; to?: unknown; secret?: true }>;
  stacks: Array<{ name: string; isNew: boolean; fields: Array<{ field: string; from?: unknown; to?: unknown }> }>;
  droppedSettings: string[];
  keptProtected: string[];
}

export interface MeResponse {
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
}

/** The body of a successful login or first-run setup. */
export interface LoginResponse {
  ok: boolean;
  username: string;
}

export interface OverviewResponse {
  metrics: OverviewMetrics;
  unassigned: StackRecord[];
  activeQueue: QueueItem[];
  recentLogs: WorkLogEntry[];
  backups: BackupRecord[];
}

export interface StacksResponse {
  stacks: StackRecord[];
}

export interface StackResponse {
  stack: StackRecord;
}

export interface QueueResponse {
  queue: QueueItem[];
  workLogs: WorkLogEntry[];
}

export interface SettingsResponse {
  settings: QuietusSettings;
}

export interface SetupCheckResponse {
  checks: SetupCheck[];
}

export interface StackFilesResponse {
  files: StackFileItem[];
  stackDir: string | null;
}

export interface MachinesResponse {
  machines: MachineView[];
  /** Where helpers find this Quietus, in the order they try. */
  addresses: string[];
  /** The version of this Quietus: a new helper starts with the same one. */
  version: string;
}

/** Every app of every machine: this one's (`main`), and each other's as it last told them. */
export interface FleetResponse {
  main: MachineLook;
  machines: Array<MachineView & { look: MachineLook }>;
}
