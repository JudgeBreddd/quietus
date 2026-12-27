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
    description: 'L1 plus comment-preserving compose/.env edits (with .bak), compose up, and allowlisted container exec.',
    allowedActions: [
      'context.overview', 'context.stack', 'context.logs', 'context.compose', 'context.runbook', 'health.check',
      'stack.restart', 'stack.backup', 'stack.restore', 'health.probe',
      'compose.edit', 'compose.up', 'container.exec',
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
      'compose.edit', 'compose.up', 'container.exec', 'custom.exec',
    ],
    allowlistedCommands: ['occ upgrade', 'occ maintenance:mode --off'],
  },
];
