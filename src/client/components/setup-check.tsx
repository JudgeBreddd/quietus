import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Eye } from 'lucide-react';
import type { QuietusSettings, SetupCheck } from '@shared/types';
import { Button } from '@/components/ui/button';
import { useApi } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';

/** U02: the startup check, read when it is shown and again on "Check again". `heading`: the level that follows the page around it. */
export function SetupCheckList({ heading: Heading }: { heading: 'h2' | 'h3' }) {
  const api = useApi();
  const [checks, setChecks] = useState<SetupCheck[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let gone = false;
    api
      .setupCheck()
      .then((r) => {
        if (gone) return;
        setChecks(r.checks);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!gone) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      gone = true;
    };
  }, [round]);

  return (
    <div data-testid="setup-check" className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Heading className="font-semibold">Startup check</Heading>
        <Button variant="outline" size="sm" onClick={() => setRound((n) => n + 1)}>
          Check again
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          The check could not run: {error}
        </p>
      )}
      {!checks && !error && <p className="text-muted-foreground">Checking…</p>}
      <ul className="space-y-1.5">
        {checks?.map((c) => (
          <li key={c.id} data-check={c.id} data-ok={c.ok} className="flex items-start gap-2">
            {c.ok ? <CheckCircle2 aria-label="OK" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" /> : <AlertTriangle aria-label="Needs a fix" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />}
            <span className="min-w-0 break-words">{c.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The one question before Quietus starts acting; both switches ask it. */
export function confirmActing(): Promise<boolean> {
  return confirmAction({
    title: 'Let Quietus act by itself?',
    description: 'Watch-only turns off. Quietus then follows the policy you gave each stack.',
    details: [
      'Updates already waiting on an automatic policy can start within 15 minutes.',
      'Scheduled backups run, and a stack that keeps failing can get an agent.',
    ],
    confirmLabel: 'Let it act',
    tone: 'warn',
  });
}

export function WatchOnlyBanner(props: { onSave: (patch: Partial<QuietusSettings>) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  async function act() {
    if (!(await confirmActing())) return;
    setError(null);
    try {
      await props.onSave({ watchOnly: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <section aria-label="Watch-only" data-testid="watch-only-banner" className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <Eye className="h-4 w-4" />
            Watch-only: Quietus does nothing by itself
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            It writes what it would have done to the work log. Your own clicks still work. When you like what you see, let it act.
          </p>
        </div>
        <Button size="sm" onClick={() => void act()}>
          Let Quietus act
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          Not saved: {error}
        </p>
      )}
      <SetupCheckList heading="h3" />
    </section>
  );
}
