import { useEffect, useState } from 'react';
import type { PushSwitch } from '@shared/push';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/inputs';
import { pushBlocked, readPush, setSwitch, SWITCH_NAMES, testPush, turnOff, turnOn, usePushState } from '@/lib/push';

const TEXT: Record<PushSwitch, [title: string, note: string]> = {
  problems: ['Something needs you', 'An agent job gave up, an update or a rollback failed, or the backup disk is too full to update.'],
  approvals: ['An update waits for your approval', 'It runs when you approve it.'],
  successes: ['Updates and fixes that worked', 'One alert for each.'],
};

/** U08: alerts straight to the phone or browser this page is open in (lib/push.ts does the work). */
export function PhoneAlerts() {
  const state = usePushState();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [blocked, setBlocked] = useState(pushBlocked);

  useEffect(() => {
    if (!blocked) void readPush().catch(() => setNote({ ok: false, text: 'Could not ask Quietus about alerts on this device. Reload the page to try again.' }));
  }, [blocked]);

  async function run(job: Promise<string | null>, done?: string) {
    setBusy(true);
    setNote(null);
    const bad = await job;
    const now = pushBlocked();
    setBlocked(now);
    // Blocked says the same words in its own place.
    if (!now) setNote(bad ? { ok: false, text: bad } : done ? { ok: true, text: done } : null);
    setBusy(false);
  }

  const on = !blocked && state?.on === true;
  return (
    <Card data-testid="phone-alerts">
      <CardHeader>
        <CardTitle>Alerts on this device</CardTitle>
        <CardDescription>
          {on ? 'On, even with Quietus closed. These settings are for this phone or browser only.' : 'Get a notification on this phone or browser when Quietus needs you, even with Quietus closed.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {blocked ? (
          <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm">{blocked}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={on ? 'secondary' : 'default'} disabled={busy || !state} onClick={() => void run(on ? turnOff() : turnOn())}>
              {on ? 'Turn off' : 'Turn on alerts'}
            </Button>
            {on && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(testPush(), 'Sent. It should show in a few seconds.')}>
                Send a test alert
              </Button>
            )}
          </div>
        )}
        {note && (
          <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'text-xs text-primary' : 'text-xs font-medium text-danger'}>
            {note.text}
          </p>
        )}
        {on && (
          <div className="space-y-3">
            {SWITCH_NAMES.map((k) => (
              <div key={k} className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
                <div>
                  <div className="text-xs font-medium">{TEXT[k][0]}</div>
                  <p className="text-xs text-muted-foreground">{TEXT[k][1]}</p>
                </div>
                <Switch aria-label={TEXT[k][0]} checked={state[k]} disabled={busy} onCheckedChange={(v) => void run(setSwitch(k, v))} />
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          An alert names the stack and what it needs, never a reason, a log line or a command. It waits 10 seconds, and is not sent if you deal with it or open the stack first. It is encrypted for this device; the push company (Apple, Google or Mozilla) sees only that something was sent, and when.
        </p>
      </CardContent>
    </Card>
  );
}
