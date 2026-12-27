import { CheckCircle2, Loader2, TriangleAlert } from 'lucide-react';
import type { Status } from './shared';

const KINDS = {
  error: { role: 'alert', testId: 'status-error', box: 'border-destructive/60 bg-destructive/15', Icon: TriangleAlert, icon: 'text-destructive' },
  working: { role: 'status', testId: 'status-working', box: 'border-primary/40 bg-primary/10', Icon: Loader2, icon: 'animate-spin' },
  ok: { role: 'status', testId: 'status-ok', box: 'border-ok/40 bg-ok/10', Icon: CheckCircle2, icon: 'text-ok' },
} as const;

/** X05: success and failure look different. A failure is a red alert (read out at once) with its raw reason behind "Show details"; a success is a calm status line. */
export function StatusBanner({ status, className = '' }: { status: Status; className?: string }) {
  const k = KINDS[status.kind];
  return (
    <div role={k.role} data-testid={k.testId} className={`rounded-md border px-3 py-2 text-xs text-foreground ${k.box} ${className}`}>
      <p className="flex items-start gap-1.5">
        <k.Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${k.icon}`} aria-hidden="true" />
        <span>{status.text}</span>
      </p>
      {status.kind === 'error' && status.details && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-muted-foreground">Show details</summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-background/60 p-2 font-mono text-[11px]">{status.details}</pre>
        </details>
      )}
    </div>
  );
}
