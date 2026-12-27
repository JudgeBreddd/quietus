import type { QuietusSettings } from '../shared/types.js';
import type { QuietusDB } from './db.js';

export interface EscalationPayload {
  stackName: string;
  tier: string;
  apiTier?: string;
  reason: string;
  /** This job's own agent work log; absent when the job wrote none. */
  workLogSummary?: string;
  workLogDetails?: string;
  recentLogs?: string;
  uiUrl: string;
}

/** p17 U08: where the alert's link goes: straight to the stack (the UI's #/stacks/<name> route), not the UI root. */
export function stackUrl(p: Pick<EscalationPayload, 'uiUrl' | 'stackName'>): string {
  return `${p.uiUrl.replace(/\/+$/, '')}/#/stacks/${encodeURIComponent(p.stackName)}`;
}

function stripAnsi(text: string): string {
  // Remove terminal ANSI color codes so Discord code blocks stay readable
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function chunkForDiscord(text: string, maxLen = 960, maxChunks = 4): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > 0 && chunks.length < maxChunks) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.5) cut = remaining.lastIndexOf('. ', maxLen);
    if (cut < maxLen * 0.5) cut = remaining.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    else if (remaining[cut] === '.') cut += 1;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  return chunks;
}

export interface NotifyDeps {
  /** Where a channel's result is kept: a work-log row per failure, and the channel's status (the overview banner). Absent: nothing is recorded. */
  db?: Pick<QuietusDB, 'addWorkLog' | 'updateSettings'>;
  /** The wait between attempts (tests pass one that does not sleep). */
  delay?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
}

/** The waits before the second and the third attempt. */
const BACKOFF_MS = [1000, 3000];

/**
 * R26: posts `body` to one channel, up to three times; anything but a 2xx answer is a failure. The result is kept: a
 * failure is one work-log row and the channel's status (the overview banner, until a later message or the Settings
 * test gets through); a delivery sets the status back. The URL is never written down: a webhook's path is its secret.
 * Never throws, so one channel cannot keep the other from being tried.
 */
async function deliver(channel: 'discord' | 'generic', url: string, body: unknown, stackName: string, deps: NotifyDeps): Promise<void> {
  const send = deps.fetch ?? globalThis.fetch;
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let why: string | null = null;
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt) await delay(BACKOFF_MS[attempt - 1]!);
    try {
      const res = await send(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      why = res.ok ? null : `HTTP ${res.status}`;
    } catch (err) {
      const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
      why = `${err instanceof Error ? err.message : String(err)}${typeof code === 'string' ? ` (${code})` : ''}`.replaceAll(url, 'the webhook URL');
    }
    if (why === null) break;
  }
  try {
    const status = { ok: why === null, at: new Date().toISOString(), message: why ?? 'Alert delivered' };
    deps.db?.updateSettings(channel === 'discord' ? { discordWebhookStatus: status } : { genericWebhookStatus: status });
    if (why !== null) {
      deps.db?.addWorkLog({
        queueId: null,
        stackName,
        actor: 'quietus',
        provider: null,
        outcome: 'error',
        summary: `The alert for ${stackName} did not reach ${channel === 'discord' ? 'Discord' : 'the generic webhook'} after ${BACKOFF_MS.length + 1} attempts: ${why}`,
        details: 'Nobody was told about this stack on that channel. Check the webhook in Settings (Test sends a message now).',
      });
    }
  } catch {
    // The record is best effort: a database error must not turn a sent alert into a thrown one.
  }
}

export async function sendEscalationNotification(settings: QuietusSettings, payload: EscalationPayload, deps: NotifyDeps = {}): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  if (settings.discordWebhookUrl.trim()) {
    const cleanLogs = payload.recentLogs ? stripAnsi(payload.recentLogs).slice(-800) : '';
    const detailChunks = payload.workLogDetails ? chunkForDiscord(payload.workLogDetails, 960, 4) : [];
    const detailFields = detailChunks.map((chunk, idx) => ({
      name:
        detailChunks.length === 1
          ? 'Diagnosis, Recommended Fix & Permissions'
          : `Diagnosis, Recommended Fix & Permissions (${idx + 1}/${detailChunks.length})`,
      value: chunk,
    }));

    const embed = {
      title: `Quietus Escalation: ${payload.stackName}`,
      description: payload.reason,
      color: 0xe11d48,
      fields: [
        { name: 'Stack', value: `\`${payload.stackName}\``, inline: true },
        { name: 'Tier', value: `\`${payload.tier}\``, inline: true },
        ...(payload.apiTier ? [{ name: 'Agent Permission', value: `\`${payload.apiTier}\``, inline: true }] : []),
        { name: 'Agent Report', value: (payload.workLogSummary ?? '').slice(0, 1000) || 'No agent summary recorded.' },
        ...detailFields,
        ...(cleanLogs ? [{ name: 'Recent Logs', value: '```\n' + cleanLogs + '\n```' }] : []),
      ],
      url: stackUrl(payload),
      footer: { text: 'Quietus | Silence is the baseline.' },
      timestamp: new Date().toISOString(),
    };

    tasks.push(deliver('discord', settings.discordWebhookUrl.trim(), { embeds: [embed] }, payload.stackName, deps));
  }

  if (settings.genericWebhookUrl.trim()) {
    const body = { event: 'quietus.escalation', timestamp: new Date().toISOString(), ...payload, stackUrl: stackUrl(payload) };
    tasks.push(deliver('generic', settings.genericWebhookUrl.trim(), body, payload.stackName, deps));
  }

  await Promise.all(tasks);
}
