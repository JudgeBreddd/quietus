import type { StackStatus } from './stack-status.js';
import type { UpdateMark, UpdateTier } from './types.js';

/** What the main Quietus may do on another machine. Each level holds the ones before it. */
export const MACHINE_LEVELS = ['watch', 'everyday', 'everything'] as const;
export type MachineLevel = (typeof MACHINE_LEVELS)[number];

export const MACHINE_LEVEL_NAMES: Record<MachineLevel, string> = {
  watch: 'Only watch',
  everyday: 'Everyday work',
  everything: 'Everything',
};

/** A machine as the main Quietus shows it. Never its key or a hash of it. */
export interface MachineView {
  id: string;
  name: string;
  level: MachineLevel;
  createdAt: string;
  /** When its one-use key ends; it says nothing once the machine joined. */
  keyUntil: string;
  joinedAt: string | null;
  lastSeenAt: string | null;
  version: string | null;
  state: 'connected' | 'off' | 'waiting' | 'key-expired';
}

/** Where a helper's own container and data are, as it read them from Docker. */
export interface HelperPlace {
  container: string;
  /** The folder on that machine with the helper's database, or the name of its volume. */
  dataFolder: string;
}

/** One app of a machine, cut down to what the list of all machines shows. */
export interface MachineApp {
  name: string;
  status: StackStatus;
  hold: boolean;
  tier: UpdateTier;
  containers: number;
  image: string | null;
  /** How many updates wait, and the biggest of them. */
  updates: number;
  biggest: { kind: UpdateMark['kind']; version: string } | null;
}

/** What is known of a machine's apps, and since when. */
export interface MachineLook {
  /** When the machine told this; null: it never did. */
  at: string | null;
  apps: MachineApp[];
  /** Jobs no agent could solve, which wait for the owner. */
  escalated: number;
}
