import { useState } from 'react';
import { ALERT_CHANNELS, type AlertChannelId, configuredChannels, isSet } from '@shared/alert-channels';
import type { ShownSettings } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTip } from '@/components/info-tip';
import { Input, Switch } from '@/components/inputs';
import { confirmAction } from '@/lib/confirm';
import { useApi } from '@/lib/machine';
import { SavedTick, type useSaved } from '@/lib/saved';
import { formatRelative } from '@/lib/utils';

type Target = AlertChannelId | 'heartbeat';
type Saver = ReturnType<typeof useSaved>;

/** What each box says. The addresses that hold a secret in their path are typed as passwords. */
const TEXT: Record<Target, { label: string; aria: string; placeholder: string; test: string; secret?: boolean; hint?: string; token?: string }> = {
  discord: { label: 'Discord Webhook URL', aria: 'Discord webhook URL', placeholder: 'https://discord.com/api/webhooks/...', test: 'Test Alert', secret: true },
  ntfy: { label: 'ntfy', aria: 'ntfy topic URL', placeholder: 'https://ntfy.sh/your-topic', test: 'Test ntfy', hint: 'The full topic address. The token is only for a topic that needs one.', token: 'Access token (optional)' },
  gotify: { label: 'Gotify', aria: 'Gotify server URL', placeholder: 'https://gotify.example.com', test: 'Test Gotify', hint: 'The token of an application you made in Gotify.', token: 'Application token' },
  apprise: { label: 'Apprise API URL', aria: 'Apprise API URL', placeholder: 'http://apprise:8000/notify/your-key', test: 'Test Apprise', hint: 'Reaches email, Telegram, Slack and the rest through your own Apprise API.' },
  generic: { label: 'Generic / n8n Webhook URL', aria: 'Generic webhook URL', placeholder: 'https://n8n.example.com/webhook/quietus', test: 'Test webhook' },
  heartbeat: {
    label: 'Heartbeat URL',
    aria: 'Heartbeat URL',
    placeholder: 'https://uptime.example.com/api/push/...',
    test: 'Test heartbeat',
    secret: true,
    hint: 'Tells you when Quietus itself has stopped. It calls this address every 30 seconds while it works; paste a push address from Uptime Kuma, Healthchecks or similar, and let that alert you when the calls end.',
  },
};

const BOXES = [
  ...ALERT_CHANNELS.map((ch) => ({ id: ch.id as Target, url: ch.url, status: ch.status, token: ch.token })),
  { id: 'heartbeat' as const, url: 'heartbeatUrl' as const, status: 'heartbeatStatus' as const, token: undefined },
];

export function AlertSettings({ settings, onSave, saved }: { settings: ShownSettings; onSave: Saver['save']; saved: Saver['state'] }) {
  const api = useApi();
  const [testing, setTesting] = useState<Target | null>(null);
  const [note, setNote] = useState<{ target: Target; ok: boolean; text: string } | null>(null);

  async function runTest(box: (typeof BOXES)[number]) {
    setTesting(box.id);
    setNote(null);
    try {
      const res = await api.testNotification(box.id);
      const notSaved = await onSave({ [box.status]: res.status });
      setNote({ target: box.id, ok: res.status.ok && !notSaved, text: `${box.id} test: ${res.status.message}${notSaved ? ` The result could not be saved: ${notSaved}` : ''}` });
    } catch (err) {
      setNote({ target: box.id, ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(null);
    }
  }

  /** Another machine keeps its secret addresses to itself; typing a new one replaces it. */
  const hidden = (key: string) => (settings.hiddenSettings?.includes(key) ? 'Set. Not shown here.' : undefined);
  /** An emptied box says "not changed" there, so taking one away is its own button. */
  const removeHidden = (key: (typeof BOXES)[number]['url'] | 'ntfyToken' | 'gotifyToken', what: string) =>
    hidden(key) && (
      <Button
        size="sm"
        variant="outline"
        aria-label={`Remove ${what}`}
        onClick={async () => {
          if (await confirmAction({ title: `Remove ${what}?`, description: 'That machine forgets it. You can type a new one later.', confirmLabel: 'Remove' })) await onSave({ [key]: null });
        }}
      >
        Remove
      </Button>
    );
  const on = configuredChannels(settings).length;
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle>Escalation Notifications</CardTitle>
          <InfoTip text="Only fires when an agent cannot fix a broken container or hits its safety limit, never for routine healthy updates." />
        </div>
        <CardDescription>
          {on ? `Alerts go to ${on === 1 ? 'one channel' : `${on} channels`}. Press a test button to check that they arrive.` : 'Fill in at least one, so an alert can reach you.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-4 lg:grid-cols-2">
          {BOXES.map((box) => {
            const text = TEXT[box.id];
            const status = settings[box.status];
            const token = box.token;
            return (
              <div key={box.id} data-testid={`alert-${box.id}`} className="space-y-2 rounded-md border border-border p-3">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-xs font-medium">{text.label}</span>
                  {status ? (
                    <Badge variant={status.ok ? 'success' : 'destructive'} className="min-w-0 whitespace-normal break-words">
                      {status.ok ? `Connected · ${formatRelative(status.at)}` : `Failed: ${status.message}`}
                    </Badge>
                  ) : (
                    <Badge variant="outline">{isSet(settings, box.url) ? 'Not tested yet' : 'Off'}</Badge>
                  )}
                </div>
                <div className="flex gap-2">
                  <Input
                    key={hidden(box.url) ?? 'shown'}
                    aria-label={text.aria}
                    type={text.secret ? 'password' : 'text'}
                    defaultValue={settings[box.url]}
                    placeholder={hidden(box.url) ?? text.placeholder}
                    onBlur={(e) => void onSave({ [box.url]: e.target.value.trim() })}
                  />
                  <SavedTick state={saved} field={box.url} />
                  {removeHidden(box.url, text.aria)}
                  <Button size="sm" variant="secondary" disabled={testing === box.id} onClick={() => void runTest(box)}>
                    {testing === box.id ? 'Testing…' : text.test}
                  </Button>
                </div>
                {token && (
                  <div className="flex gap-2">
                    <Input
                      key={hidden(token) ?? 'shown'}
                      aria-label={`${text.label} token`}
                      type="password"
                      autoComplete="off"
                      defaultValue={settings[token]}
                      placeholder={hidden(token) ?? text.token}
                      onBlur={(e) => void onSave({ [token]: e.target.value.trim() })}
                    />
                    <SavedTick state={saved} field={token} />
                    {removeHidden(token, `${text.label} token`)}
                  </div>
                )}
                {text.hint && <p className="text-xs text-muted-foreground">{text.hint}</p>}
                {note?.target === box.id && (
                  <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'text-xs text-primary' : 'text-xs font-medium text-danger'}>
                    {note.text}
                  </p>
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3" data-testid="weekly-digest">
          <Switch aria-label="Weekly summary" checked={settings.weeklyDigest} onCheckedChange={(checked) => void onSave({ weeklyDigest: checked })} />
          <span className="text-xs font-medium">Weekly summary</span>
          <SavedTick state={saved} field="weeklyDigest" />
          <p className="basis-full text-xs text-muted-foreground">
            {settings.weeklyDigest && !on
              ? 'Fill in one of the channels above first; until then the summary has nowhere to go.'
              : 'One message a week through the channels above: updates, rollbacks, agent jobs, backups and space reclaimed. Off, Quietus writes only when it needs you.'}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
