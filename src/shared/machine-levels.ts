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
