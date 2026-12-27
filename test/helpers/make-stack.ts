import type { ContainerRecord, StackRecord } from '../../src/shared/types.js';

/** A discovered container with every required field filled; tests pass only what they care about. */
export function makeContainer(overrides: Partial<ContainerRecord> & Pick<ContainerRecord, 'name'>): ContainerRecord {
  return {
    id: `id-${overrides.name}`,
    stackName: overrides.name,
    serviceName: overrides.name,
    image: 'busybox:1.36',
    currentTag: '1.36',
    state: 'running',
    health: 'healthy',
    exitCode: null,
    diagnosis: null,
    startedAt: null,
    composeFile: null,
    ports: [],
    mounts: [],
    envHints: {},
    labels: {},
    lastSeenAt: new Date().toISOString(),
    ...overrides,
  };
}

/** A stack record as the database returns it, with defaults matching a newly discovered stack. */
export function makeStack(overrides: Partial<StackRecord> & Pick<StackRecord, 'name'>): StackRecord {
  return {
    tier: 'unassigned',
    tags: [],
    apiTier: 'L1',
    composeFile: null,
    composeOverride: null,
    backupDriver: 'auto',
    backupSchedule: 'off',
    lastScheduledBackupAt: null,
    customBackupCmd: null,
    customRestoreCmd: null,
    retentionCount: 3,
    httpProbeUrl: null,
    logRegex: null,
    startupGraceSec: 180,
    failureThreshold: 2,
    runbook: '',
    pendingUpdate: null,
    containers: [makeContainer({ name: overrides.name, stackName: overrides.name })],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}
