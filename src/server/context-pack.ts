import type { ProviderEntry, QueueItem, QuietusSettings, StackRecord } from '../shared/types.js';

export function instructionFilenameForProvider(provider: ProviderEntry['provider']): string {
  switch (provider) {
    case 'claude':
      return 'CLAUDE.md';
    case 'agy':
      return 'GEMINI.md';
    case 'codex':
    default:
      return 'AGENTS.md';
  }
}

/**
 * Generates the provider-appropriate starter instructions file (CLAUDE.md / AGENTS.md / GEMINI.md)
 * following the lazy-load context pattern: the agent pulls only the endpoints it needs.
 */
export function buildAgentInstructions(
  settings: QuietusSettings,
  stack: StackRecord,
  item: QueueItem,
  apiBaseUrl: string,
): string {
  const tierPolicy = settings.apiTiers.find((t) => t.tier === stack.apiTier);
  const allowed = tierPolicy?.allowedActions.join(', ') ?? 'context.overview, context.stack, context.logs';
  const execList = tierPolicy?.allowlistedCommands.length
    ? tierPolicy.allowlistedCommands.map((c) => `\`${c}\``).join(', ')
    : 'none';
  // Review r2 P2-1: name the job's service, so a stack with two pending updates gives this job's notes. Some callers
  // pass an item with no payload, so the `?.` stays.
  const service = (item.payload as QueueItem['payload'] | undefined)?.serviceName;
  const notesQuery = typeof service === 'string' ? `?service=${encodeURIComponent(service)}` : '';

  const can = new Set(tierPolicy?.allowedActions);
  const how = [
    ['stack.update', 'installs the waiting update the safe way: backup, new image, health check, rollback if it fails. `params.service` names the service. Use it for an update instead of `compose.edit` and `compose.up`. It can take several minutes; if your request times out, do not send it again, read `context/stack` to see what happened.'],
    ['compose.recreate', 'makes new containers even when nothing changed (`params.service` for one service): the fix for a container that lost its network.'],
    ['compose.pull', 'downloads the images the compose file names; nothing restarts.'],
    ['stack.start', 'starts one container (`params.container`).'],
    ['stack.stop', 'stops one container (`params.container`) or the whole stack. Start again what you stopped before you finish.'],
    ['stack.remove', 'removes the containers and networks; volumes and files stay. Bring the stack back with `compose.up`.'],
    ['compose.clean-orphans', 'starts the stack and removes containers no longer in its compose file.'],
  ].flatMap(([name, text]) => (can.has(name!) ? [`- \`${name}\`: ${text}`] : []));

  return [
    `# Quietus Agent Session: ${stack.name}`,
    '',
    settings.systemPrompt,
    '',
    '## Active Assignment',
    `- **Queue ID:** \`${item.id}\``,
    `- **Stack:** \`${stack.name}\` (Tier: \`${stack.tier}\`, API Level: \`${stack.apiTier}\`)`,
    `- **Task Kind:** \`${item.kind}\``,
    `- **Summary:** ${item.summary}`,
    '',
    '## Lazy-Load Context API (fetch only what you need)',
    `All requests require header \`Authorization: Bearer $QUIETUS_AGENT_TOKEN\` against \`${apiBaseUrl}\`:`,
    `- \`GET ${apiBaseUrl}/api/agent/context/overview\`: this stack and its active queue items (the token works for this stack only)`,
    `- \`GET ${apiBaseUrl}/api/agent/context/stack/${stack.name}\`: containers, tags, backup driver, health`,
    `- \`GET ${apiBaseUrl}/api/agent/context/logs/${stack.name}?tail=150\`: recent native Docker logs`,
    `- \`GET ${apiBaseUrl}/api/agent/context/compose/${stack.name}\`: docker-compose.yml and .env (secrets redacted)`,
    `- \`GET ${apiBaseUrl}/api/agent/context/runbook/${stack.name}\`: operator runbook & update hints`,
    `- \`GET ${apiBaseUrl}/api/agent/context/release-notes/${stack.name}${notesQuery}\`: GitHub release notes & breaking-change flags for the pending tag`,
    '',
    `## Permitted Actions (${stack.apiTier})`,
    `- Allowed actions: \`${allowed}\``,
    `- Allowlisted container exec commands: ${execList}`,
    `- \`POST ${apiBaseUrl}/api/agent/action\` with \`{ "stack": "${stack.name}", "action": "<name>", "params": { ... } }\``,
    ...how,
    '',
    '## Required Finish Step',
    `Before exiting, POST your concise plain-English work log entry to \`POST ${apiBaseUrl}/api/agent/worklog\`:`,
    `\`{ "queueId": "${item.id}", "stackName": "${stack.name}", "outcome": "fixed" | "updated" | "rolled-back" | "escalated", "summary": "...", "details": "..." }\``,
    'If the issue cannot be safely fixed within your permissions, set `outcome: "escalated"` and structure `details` with three clear lines:',
    '1) `Root cause:` what is actually broken.',
    '2) `Recommended fix:` the exact action the operator should take.',
    `3) \`Permissions:\` state explicitly either "Sufficient at ${stack.apiTier} (host/config issue outside container)" OR "Blocked by ${stack.apiTier}: would need L2/L3 to <specific action>" so the operator knows whether to raise this stack's API level.`,
  ].join('\n');
}
