import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { type ConfirmRequest, setConfirmAsker } from '@/lib/confirm';

/** X03: the one confirm dialog (built from the Purge dialog's pattern: title, what happens, Cancel, one action button). Mounted once in App. */
export function ConfirmDialog() {
  const [req, setReq] = useState<ConfirmRequest | null>(null);
  const [text, setText] = useState('');
  const resolveRef = useRef<((answer: string | boolean | null) => void) | null>(null);

  useEffect(
    () =>
      setConfirmAsker(
        (next) =>
          new Promise((resolve) => {
            resolveRef.current?.(null); // a second question replaces an open one: the first is cancelled
            resolveRef.current = resolve;
            setText(next.input?.initial ?? '');
            setReq(next);
          }),
      ),
    [],
  );

  const finish = (answer: string | boolean | null) => {
    resolveRef.current?.(answer);
    resolveRef.current = null;
    setReq(null);
  };
  const accept = () => finish(req?.input ? text : true);

  return (
    <Dialog open={req !== null} onOpenChange={(open) => !open && finish(req?.input ? null : false)}>
      {req && (
        <DialogContent className="max-w-md" title={req.title} {...(req.description ? { description: req.description } : {})}>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!req.input || text.trim()) accept();
            }}
          >
            {req.details && req.details.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {req.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
            {req.input && (
              <label className="block space-y-1.5 text-sm">
                <span>{req.input.label}</span>
                <Input value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoFocus />
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => finish(req.input ? null : false)}>
                {req.cancelLabel ?? 'Cancel'}
              </Button>
              <Button type="submit" variant={req.tone === 'warn' ? 'default' : 'destructive'} disabled={!!req.input && !text.trim()}>
                {req.confirmLabel}
              </Button>
            </div>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
