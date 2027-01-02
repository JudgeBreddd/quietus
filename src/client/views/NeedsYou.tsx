import { useEffect, useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import type { QueueItem } from '@shared/types';
import { DismissAllEscalated, EscalatedItem } from '@/components/escalated-item';
import { Button } from '@/components/ui/button';
import { useApi, useMachine } from '@/lib/machine';
import { stackHash, toHash } from '@/lib/route';
import { confirmAction } from '@/lib/confirm';
import type { Need } from '@/lib/needs-you';
import { cn } from '@/lib/utils';
import { askForeignVolumes, describeFailure } from './stacks/shared';

const FIRST_UPDATES = 3;
const BOX = { danger: 'border-danger/40 bg-danger/5', warn: 'border-warn/40 bg-warn/5', info: 'border-border bg-card' } as const;

/** A press, kept by the list and not by its line: the line leaves the list while Docker works on the app. */
interface Press { need: Need; at: number; busy: boolean; failed: string | null }

/** Why a press did not help. A long answer ends with its reason: that line, not "check the log". */
function whyNot(err: unknown): string {
  const f = describeFailure(err);
  const last = f.details?.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
  return last ? `That did not work: ${last.length > 300 ? `${last.slice(0, 300)}...` : last}` : f.text;
}

/** One line: what is wrong, why, and the button. A press that did not help says why, on the line itself. */
function NeedRow(props: { need: Need; press?: Press; onPress: (p: Pick<Press, 'busy' | 'failed'>) => void; onRefresh: () => Promise<void>; onSuggest: () => Promise<void> }) {
  const api = useApi();
  const machine = useMachine();
  const { need: n, onPress, onRefresh, onSuggest } = props;
  const busy = props.press?.busy ?? false;
  const failed = props.press?.failed ?? null;
  const open = (stack: string) => { window.location.hash = stackHash(machine, stack); };

  async function press() {
    const a = n.act;
    if (a.do === 'open') return open(a.stack);
    if (a.do === 'settings') {
      window.location.hash = toHash({ machine: machine?.id ?? null, view: 'settings', stack: null, tab: 'policy' });
      return;
    }
    if (a.do === 'clear-hold' && !(await confirmAction({ title: `Start ${a.stack} again?`, description: 'Quietus stopped it because putting the old version back failed. Look at the app first if you have not.', confirmLabel: 'Start it again', tone: 'warn' }))) return;
    let why: string | null = null;
    onPress({ busy: true, failed: null });
    try {
      if (a.do === 'clear-hold') await api.clearStackHold(a.stack, true);
      else if (a.do === 'suggest') await onSuggest();
      else if (a.do === 'test-alerts') {
        const said: string[] = [];
        for (const ch of a.channels) {
          // A channel that does not answer comes back as an error: that is the news here, not a fault of the page.
          const why = await api.testNotification(ch).then((r) => (r.status.ok ? null : r.status.message), (e: unknown) => (e instanceof Error ? e.message : String(e)));
          if (why) said.push(why);
        }
        if (said.length) why = `Still failing: ${said.map((x) => x.replace(/[.!?\s]+$/, '')).join('; ')}. Check the address in Settings.`;
      } else {
        const op = a.do === 'start' ? 'up' : 'restart';
        try {
          await api.lifecycleOp(a.stack, op);
        } catch (err) {
          const yes = await askForeignVolumes(err, `Start "${a.stack}" anyway and let it use that data? Quietus remembers this answer.`);
          if (yes) await api.lifecycleOp(a.stack, op, yes);
        }
      }
    } catch (err) {
      why = whyNot(err);
    }
    await onRefresh().catch(() => undefined);
    onPress({ busy: false, failed: why });
  }

  const Icon = n.tone === 'info' ? Info : AlertTriangle;
  return (
    <li data-testid="need" data-kind={n.kind} className={cn('flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between', BOX[n.tone])}>
      <div className="flex min-w-0 items-start gap-2 sm:flex-1">
        <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', n.tone === 'danger' ? 'text-danger' : n.tone === 'warn' ? 'text-warn' : 'text-info')} aria-hidden />
        <div className="min-w-0 text-sm">
          <p className="break-words text-foreground">
            {n.stack && <a href={stackHash(machine, n.stack)} className="font-semibold underline-offset-2 hover:underline">{n.stack}</a>}
            {n.stack && ': '}
            {n.says}
          </p>
          {n.why && <p className="mt-0.5 line-clamp-3 break-words text-xs text-muted-foreground">{n.why}</p>}
          {failed && <p role="alert" className="mt-1 break-words text-xs text-danger">{failed}</p>}
        </div>
      </div>
      <Button size="sm" variant={n.tone === 'info' ? 'outline' : 'default'} className="w-full shrink-0 sm:w-auto" disabled={busy} aria-label={n.stack ? `${n.button}: ${n.stack}` : undefined} onClick={() => void press()}>
        {busy ? 'Working...' : n.button}
      </Button>
    </li>
  );
}

/** 0.3.0: the top of the home page. Nothing to do: nothing here. */
export function NeedsYou(props: { needs: Need[]; working: string[]; jobs: QueueItem[]; onRefresh: () => Promise<void>; onSuggest: () => Promise<void> }) {
  const { jobs, working, onRefresh, onSuggest } = props;
  const [all, setAll] = useState(false);
  const [presses, setPresses] = useState<Record<string, Press>>({});
  const held = (p: Press) => p.busy || (p.need.stack !== undefined && working.includes(p.need.stack));
  const needs = [...props.needs];
  for (const p of Object.values(presses).sort((a, b) => a.at - b.at)) if (held(p) && !needs.some((n) => n.id === p.need.id)) needs.splice(p.at, 0, p.need);
  // An answer goes with its line: the same app stopping again next week does not show last week's reason.
  const gone = Object.keys(presses).filter((id) => !needs.some((n) => n.id === id)).join('\n');
  useEffect(() => {
    if (gone) setPresses((old) => Object.fromEntries(Object.entries(old).filter(([id]) => !gone.split('\n').includes(id))));
  }, [gone]);
  if (!needs.length && !jobs.length) return null;
  const now = needs.filter((n) => n.kind !== 'update');
  const updates = needs.filter((n) => n.kind === 'update');
  const row = (n: Need) => <NeedRow key={n.id} need={n} press={presses[n.id]} onPress={(p) => setPresses((old) => ({ ...old, [n.id]: { need: n, at: needs.indexOf(n), ...p } }))} onRefresh={onRefresh} onSuggest={onSuggest} />;
  return (
    <section aria-label="Needs you" data-testid="needs-you" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight">Needs you ({needs.length + jobs.length})</h2>
        <DismissAllEscalated count={jobs.length} onRefresh={onRefresh} />
      </div>
      {now.length > 0 && <ul className="space-y-2">{now.map(row)}</ul>}
      {jobs.map((q) => (
        <EscalatedItem key={q.id} item={q} onRefresh={onRefresh} />
      ))}
      {updates.length > 0 && <ul aria-label="Updates that wait for you" className="space-y-2">{(all ? updates : updates.slice(0, FIRST_UPDATES)).map(row)}</ul>}
      {updates.length > FIRST_UPDATES && (
        <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer updates' : `Show all ${updates.length} updates`}
        </Button>
      )}
    </section>
  );
}
