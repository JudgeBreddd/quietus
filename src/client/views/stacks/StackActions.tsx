import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NO_AGENTS } from '@/lib/machine';
import type { StackFace } from '@/lib/stack-face';
import { cn } from '@/lib/utils';
import { LIFECYCLE_BUSY } from './shared';

const TONE = {
  ok: ['border-ok/40 bg-ok/10', 'text-ok', CheckCircle2],
  info: ['border-info/40 bg-info/10', 'text-info', Info],
  warn: ['border-warn/40 bg-warn/10', 'text-warn', AlertTriangle],
  danger: ['border-danger/50 bg-danger/10', 'text-danger', AlertTriangle],
} as const;

/** 0.3.0: how the app is doing, in one sentence, with the one button that fits. */
export function FaceCard(props: { face: StackFace; disabled: boolean; label: ReactNode; onMain: () => void }) {
  const { face, disabled, label, onMain } = props;
  const [box, ink, Icon] = TONE[face.tone];
  return (
    <div data-testid="stack-face" data-state={face.state} role={face.tone === 'danger' ? 'alert' : 'status'} className={cn('flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between', box)}>
      <div className="flex min-w-0 items-start gap-2 sm:flex-1">
        <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', ink)} aria-hidden />
        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-foreground">{face.says}</p>
          {face.more && <p className="mt-1 whitespace-pre-line break-words text-xs text-muted-foreground">{face.more}</p>}
          {face.update?.wait?.link && (
            <a className="mt-1 inline-block text-xs text-primary underline" href={face.update.wait.link} target="_blank" rel="noreferrer">
              What is new in {face.update.newTag}
            </a>
          )}
        </div>
      </div>
      {face.main && (
        <Button data-testid="main-action" className="w-full shrink-0 sm:w-auto" disabled={disabled} onClick={onMain}>
          {label}
        </Button>
      )}
    </div>
  );
}

export type StackOp = keyof typeof LIFECYCLE_BUSY;
type RowId = StackOp | 'backup' | 'agent' | 'delete';

const SAFE = 'Data stays.';
const ROWS: { id: RowId; label: string; does: string; data: string; off?: boolean }[] = [
  { id: 'up', label: 'Start', does: 'Starts what is stopped, and applies changed settings.', data: SAFE },
  { id: 'restart', label: 'Restart', does: 'Off and on again. Down for a moment.', data: SAFE },
  { id: 'backup', label: 'Back up now', does: 'Makes a copy of the data. Some apps stop for a moment.', data: SAFE },
  { id: 'agent', label: 'Ask the agent', does: 'An AI agent looks at the app, within its permission level. Uses your AI plan.', data: SAFE },
  { id: 'recreate', label: 'Rebuild', does: 'Makes the running parts new from your settings. Helps when a restart does not.', data: SAFE },
  { id: 'pull', label: 'Download only', does: 'Gets the newest build of the version you run, and does not install it yet.', data: SAFE },
  { id: 'clean-orphans', label: 'Remove leftovers', does: 'Starts the app, and removes parts that are no longer in its settings file.', data: SAFE },
];
const RISKY: typeof ROWS = [
  { id: 'stop', label: 'Stop', does: 'Off until someone starts it again.', data: SAFE, off: true },
  { id: 'down', label: 'Remove, keep data', does: 'Takes the app off the server. Start brings it back.', data: 'Data and settings files stay.', off: true },
  { id: 'delete', label: 'Delete app...', does: 'Shows first what goes and what stays behind.', data: 'Data goes only if you tick it.', off: true },
];

/** 0.3.0: every other button, with what happens and whether data is safe in words: a phone has no tooltip. */
export function ActionList(props: { busy: boolean; isSelf: boolean; doing: (busyLabel: string, text: string) => ReactNode; agentLabel: string; agentBusy: boolean; agents: boolean; run: (id: RowId) => void }) {
  const { busy, isSelf, doing, agentLabel, agentBusy, run } = props;
  const row = (r: (typeof ROWS)[number]) => {
    const notSelf = isSelf && (r.off || r.id === 'recreate');
    const text = r.id === 'agent' ? agentLabel : r.id === 'delete' ? r.label : doing(r.id === 'backup' ? 'Backing up…' : LIFECYCLE_BUSY[r.id], r.label);
    return (
      <li key={r.id} className="grid grid-cols-[9.5rem_minmax(0,1fr)] items-center gap-3">
        <Button size="sm" variant="outline" className="w-full" disabled={(r.id === 'agent' ? agentBusy : busy) || notSelf} aria-describedby={`does-${r.id}`} onClick={() => run(r.id)}>
          {text}
        </Button>
        <span id={`does-${r.id}`} className="text-xs text-muted-foreground">
          {notSelf ? 'Quietus cannot do this to itself.' : <>{r.does} <span className={r.data === SAFE ? 'text-ok' : 'text-foreground'}>{r.data}</span></>}
        </span>
      </li>
    );
  };
  return (
    <details data-testid="more-actions" className="rounded-md border border-border">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium">More actions</summary>
      <div className="space-y-3 border-t border-border p-3">
        <div role="group" aria-label="Routine actions"><ul className="space-y-2">{ROWS.filter((r) => r.id !== 'agent' || props.agents).map(row)}</ul></div>
        {!props.agents && <p className="text-xs text-muted-foreground">{NO_AGENTS}</p>}
        <div role="group" aria-label="Dangerous actions" className="rounded-md border border-destructive/40 bg-destructive/5 p-2"><ul className="space-y-2">{RISKY.map(row)}</ul></div>
      </div>
    </details>
  );
}

/** One choice of a group: its plain name, what it does, and the raw word that labels and the API use. */
export function Choice(props: { name: string; does: string; raw: string; on: boolean; mark?: string; disabled?: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={props.on}
      disabled={props.disabled}
      onClick={props.onPick}
      data-choice={props.raw}
      className={cn('w-full rounded-md border px-3 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60', props.on ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted')}
    >
      <span className="flex flex-wrap items-center gap-x-2">
        <span className="font-medium text-foreground">{props.name}</span>
        {props.mark && <span className="text-ok">{props.mark}</span>}
        <span className="ml-auto font-mono text-[0.6875rem] text-muted-foreground">{props.raw}</span>
      </span>
      <span className="mt-0.5 block text-muted-foreground">{props.does}</span>
    </button>
  );
}

/** One choice for a waiting update: its button (or buttons) and what it does. */
export function Option(props: { does: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[9.5rem_minmax(0,1fr)] items-center gap-3">
      <div className="flex min-w-0 flex-wrap gap-1.5">{props.children}</div>
      <span className="text-xs text-muted-foreground">{props.does}</span>
    </li>
  );
}
