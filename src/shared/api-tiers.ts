import type { ApiTierPolicy } from './types.js';

// X14: the four levels as shipped. The server seeds its settings with these and the Agents view's "Reset to defaults" puts them back.
export const DEFAULT_API_TIERS: ApiTierPolicy[] = [
  {
    tier: 'L0',
    label: 'L0 Read-Only',
    description: 'Inspect containers, read native logs, read compose files, runbooks, and health status.',
    allowedActions: ['context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check'],
    allowlistedCommands: [],
  },
  {
    tier: 'L1',
    label: 'L1 Safe Ops',
    description: 'L0 plus restart containers, backups, restores, and HTTP probes.',
    allowedActions: [
      'context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check',
      'stack.restart', 'stack.backup', 'stack.restore', 'health.probe',
    ],
    allowlistedCommands: [],
  },
  {
    tier: 'L2',
    label: 'L2 Stack Ops',
    description: 'L1 plus the pending update (backup first, rollback on failure), comment-preserving compose/.env edits (with .bak), compose up, and allowlisted container exec.',
    allowedActions: [
      'context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check',
      'stack.restart', 'stack.backup', 'stack.restore', 'health.probe',
      'stack.update', 'compose.edit', 'compose.up', 'container.exec',
    ],
    allowlistedCommands: ['occ upgrade', 'occ maintenance:mode --off', 'occ db:add-missing-indices'],
  },
  {
    tier: 'L3',
    label: 'L3 Custom',
    description: 'L2 plus user-defined custom command templates explicitly allowlisted in the UI.',
    allowedActions: [
      'context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check',
      'stack.restart', 'stack.backup', 'stack.restore', 'health.probe',
      'stack.update', 'compose.edit', 'compose.up', 'container.exec', 'custom.exec',
    ],
    allowlistedCommands: ['occ upgrade', 'occ maintenance:mode --off'],
  },
];

/** Names older versions offered and nothing ever carried out. Never reuse one: a saved level may still hold it. */
const DEAD_ACTIONS = new Set(['stack.pull', 'stack.bluegreen', 'compose.down']);

/** Saved levels brought up to 0.2.1: the dead names go, and a level that may already edit and start a stack may update it. */
export function upgradeApiTiers(tiers: ApiTierPolicy[]): ApiTierPolicy[] {
  return tiers.map((t) => {
    const kept = t.allowedActions.filter((a) => !DEAD_ACTIONS.has(a));
    const updates = kept.includes('compose.edit') && kept.includes('compose.up') && !kept.includes('stack.update');
    return { ...t, allowedActions: updates ? [...kept, 'stack.update'] : kept };
  });
}
