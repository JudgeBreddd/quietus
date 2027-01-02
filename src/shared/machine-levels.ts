/** What the main Quietus may do on another machine. Each level holds the ones before it. */
export const MACHINE_LEVELS = ['watch', 'everyday', 'everything'] as const;
export type MachineLevel = (typeof MACHINE_LEVELS)[number];

export const MACHINE_LEVEL_NAMES: Record<MachineLevel, string> = {
  watch: 'Only watch',
  everyday: 'Everyday work',
  everything: 'Everything',
};
