import { type AlertChannel, configuredChannels } from '../shared/alert-channels.js';
import type { QuietusSettings } from '../shared/types.js';
import type { QuietusDB, WeekCounts } from './db.js';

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

/** One message in plain parts, for the channels that show a title and a text. */
export interface PlainAlert {
  title: string;
  text: string;
  /** Where a tap goes. */
  link?: string;
  /** Someone is needed (louder on a phone), or only news. */
  urgent: boolean;
}

interface Outgoing {
  headers: Record<string, string>;
  body: string;
  url: string;
}

/** ntfy turns a message over 4,096 bytes into a file; this many characters stay under it in any language. */
const PUSH_MAX = 1300;
/** A header takes printable ASCII only; fetch refuses the whole request otherwise. */
const headerText = (t: string): string => t.replace(/[^\x20-\x7e]+/g, ' ').trim();
const json = (url: string, body: unknown, headers: Record<string, string> = {}): Outgoing => ({ url, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** U08: the request each push service expects. */
function pushRequest(channel: 'ntfy' | 'gotify' | 'apprise', settings: QuietusSettings, m: PlainAlert): Outgoing {
  const text = m.text.length > PUSH_MAX ? `${m.text.slice(0, PUSH_MAX)}...` : m.text;
  if (channel === 'ntfy') {
    const token = settings.ntfyToken.trim();
    return {
      url: settings.ntfyUrl.trim(),
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: headerText(m.title),
        Priority: m.urgent ? 'high' : 'default',
        ...(m.link ? { Click: headerText(m.link) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: text,
    };
  }
  if (channel === 'gotify') {
    const extras = m.link ? { extras: { 'client::notification': { click: { url: m.link } } } } : {};
    return json(`${settings.gotifyUrl.trim().replace(/\/+$/, '')}/message`, { title: m.title, message: text, priority: m.urgent ? 8 : 4, ...extras }, { 'X-Gotify-Key': settings.gotifyToken.trim() });
  }
  return json(settings.appriseUrl.trim(), { title: m.title, body: m.link ? `${text}\n\n${m.link}` : text, type: m.urgent ? 'warning' : 'info' });
}

/** The request for one channel: the push services get the plain parts, Discord and the generic webhook their own body. */
function requestFor(channel: AlertChannel, settings: QuietusSettings, m: PlainAlert, bodies: { discord: unknown; generic: unknown }): Outgoing {
  if (channel.id === 'discord' || channel.id === 'generic') return json(settings[channel.url].trim(), bodies[channel.id]);
  return pushRequest(channel.id, settings, m);
}

/** One attempt: null when the channel took the message, else why not, without the address or the token in it. */
async function post(channel: AlertChannel, out: Outgoing, settings: QuietusSettings, send: typeof fetch): Promise<{ why: string | null; answered: boolean }> {
  try {
    const push = channel.id !== 'discord' && channel.id !== 'generic';
    const res = await send(out.url, {
      method: 'POST',
      headers: out.headers,
      body: out.body,
      // A followed 301 turns the POST into a GET that answers 200 with nothing sent, and could carry the token elsewhere.
      ...(push ? { redirect: 'manual' as const } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (push && res.status >= 300 && res.status < 400) return { why: `HTTP ${res.status}: the address redirects; use the address it leads to`, answered: true };
    return { why: res.ok ? null : `HTTP ${res.status}`, answered: true };
  } catch (err) {
    const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    let why = `${err instanceof Error ? err.message : String(err)}${typeof code === 'string' ? ` (${code})` : ''}`;
    const token = channel.token ? settings[channel.token].trim() : '';
    for (const [secret, name] of [[out.url, 'the webhook URL'], [settings[channel.url].trim(), 'the webhook URL'], [token, 'the token']] as const) if (secret) why = why.replaceAll(secret, name);
    return { why, answered: false };
  }
}

/**
 * R26: posts to one channel, up to three times; anything but a 2xx answer is a failure. The result is kept: a
 * failure is one work-log row and the channel's status (the overview banner, until a later message or the Settings
 * test gets through); a delivery sets the status back. The URL is never written down: a webhook's path is its secret.
 * Never throws, so one channel cannot keep the other from being tried.
 */
async function deliver(channel: AlertChannel, out: Outgoing, settings: QuietusSettings, stackName: string, deps: NotifyDeps, what = `alert for ${stackName}`): Promise<boolean> {
  const send = deps.fetch ?? globalThis.fetch;
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let why: string | null = null;
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt) await delay(BACKOFF_MS[attempt - 1]!);
    ({ why } = await post(channel, out, settings, send));
    if (why === null) break;
  }
  try {
    deps.db?.updateSettings({ [channel.status]: { ok: why === null, at: new Date().toISOString(), message: why ?? 'Alert delivered' } });
    if (why !== null) {
      deps.db?.addWorkLog({
        queueId: null,
        stackName,
        actor: 'quietus',
        provider: null,
        outcome: 'error',
        summary: `The ${what} did not reach ${channel.said} after ${BACKOFF_MS.length + 1} attempts: ${why}`,
        details: 'Nobody was told on that channel. Check it in Settings (Test sends a message now).',
      });
    }
  } catch {
    // The record is best effort: a database error must not turn a sent alert into a thrown one.
  }
  return why === null;
}

/** The Test button: one attempt, through the same request an alert uses. */
export async function sendTestAlert(channel: AlertChannel, settings: QuietusSettings, send: typeof fetch = globalThis.fetch): Promise<{ why: string | null; answered: boolean }> {
  const timestamp = new Date().toISOString();
  const text = 'Your alerts are connected and working. Silence is operational.';
  const out = requestFor(channel, settings, { title: 'Quietus Test Alert', text, urgent: false }, {
    discord: { embeds: [{ title: 'Quietus Test Alert', description: text, color: 0x34d399, footer: { text: 'Quietus | Test Notification' }, timestamp }] },
    generic: { event: 'quietus.test', message: 'Quietus webhook test succeeded.', timestamp },
  });
  return post(channel, out, settings, send);
}

export async function sendEscalationNotification(settings: QuietusSettings, payload: EscalationPayload, deps: NotifyDeps = {}): Promise<void> {
  const channels = configuredChannels(settings);
  if (!channels.length) return;
  const cleanLogs = payload.recentLogs ? stripAnsi(payload.recentLogs).slice(-800) : '';
  const detailChunks = payload.workLogDetails ? chunkForDiscord(payload.workLogDetails, 960, 4) : [];
  const detailFields = detailChunks.map((chunk, idx) => ({
    name:
      detailChunks.length === 1
        ? 'Diagnosis, Recommended Fix & Permissions'
        : `Diagnosis, Recommended Fix & Permissions (${idx + 1}/${detailChunks.length})`,
    value: chunk,
  }));
  const timestamp = new Date().toISOString();
  const link = stackUrl(payload);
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
    url: link,
    footer: { text: 'Quietus | Silence is the baseline.' },
    timestamp,
  };
  const plain: PlainAlert = {
    title: `Quietus: ${payload.stackName} needs you`,
    text: [payload.reason, payload.workLogSummary && `Agent report: ${payload.workLogSummary}`].filter(Boolean).join('\n\n'),
    link,
    urgent: true,
  };
  const bodies = { discord: { embeds: [embed] }, generic: { event: 'quietus.escalation', timestamp, ...payload, stackUrl: link } };
  await Promise.all(channels.map((ch) => deliver(ch, requestFor(ch, settings, plain, bodies), settings, payload.stackName, deps)));
}

/** U05: the weekly digest, to every channel. True when at least one took it. */
export async function sendDigest(settings: QuietusSettings, title: string, text: string, counts: WeekCounts, deps: NotifyDeps = {}): Promise<boolean> {
  const timestamp = new Date().toISOString();
  const bodies = {
    discord: { embeds: [{ title, description: text, color: 0x34d399, footer: { text: 'Quietus | Silence is the baseline.' }, timestamp }] },
    generic: { event: 'quietus.digest', timestamp, message: text, ...counts },
  };
  const sent = await Promise.all(configuredChannels(settings).map((ch) => deliver(ch, requestFor(ch, settings, { title, text, urgent: false }, bodies), settings, 'system', deps, 'weekly summary')));
  return sent.includes(true);
}
