import { useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { MachineView } from '@shared/machine-levels';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { type ConfirmNameRequest, setConfirmNameAsker } from '@/lib/api';
import { nameOn } from '@/lib/machine';

/** Guard action (src/server/guard.ts) -> what the dialog says and what its button says. */
const WORDS: Record<string, { phrase: string; button: string }> = {
  update: { phrase: 'update', button: 'Update' },
  'compose-up': { phrase: 'start', button: 'Start' },
  stop: { phrase: 'stop', button: 'Stop' },
  down: { phrase: 'remove (its data stays)', button: 'Remove, keep data' },
  purge: { phrase: 'delete', button: 'Delete app' },
  restore: { phrase: 'restore a backup onto', button: 'Restore' },
  'file-write': { phrase: 'change a file in', button: 'Save file' },
  'image-remove': { phrase: 'remove an image from', button: 'Remove image' },
  'label-recreate': { phrase: 'rebuild', button: 'Rebuild' },
  'tag-remove-protected': { phrase: 'remove the protected tag from', button: 'Remove tag' },
  'backup-policy': { phrase: 'change the backup schedule or keep fewer restore points of', button: 'Save' },
};

/**
 * C02: the one typed-name confirm for a protected stack. Mounted once in App; apiFetch opens it on any
 * 409 confirm-name and resends the request with the typed name in the X-Confirm-Name header.
 */
export function ConfirmNameDialog({ machines }: { machines: MachineView[] }) {
  const [req, setReq] = useState<ConfirmNameRequest | null>(null);
  const [typed, setTyped] = useState('');
  const resolveRef = useRef<((name: string | null) => void) | null>(null);

  useEffect(
    () =>
      setConfirmNameAsker(
        (next) =>
          new Promise<string | null>((resolve) => {
            resolveRef.current?.(null); // a second ask replaces an open one: the first is cancelled
            resolveRef.current = resolve;
            setTyped('');
            setReq(next);
          }),
      ),
    [],
  );

  const finish = (name: string | null) => {
    resolveRef.current?.(name);
    resolveRef.current = null;
    setReq(null);
  };

  const words = WORDS[req?.action ?? ''] ?? { phrase: 'change', button: 'Confirm' };
  const there = machines.find((m) => m.id === req?.machine);
  const matches = req !== null && typed === req.stack;

  return (
    <Dialog open={req !== null} onOpenChange={(open) => !open && finish(null)}>
      {req && (
        <DialogContent
          className="max-w-md"
          title={`${nameOn(req.stack, there)} is protected${req.step && req.of ? ` (${req.step} of ${req.of})` : ''}`}
          description={`You are about to ${words.phrase} ${nameOn(req.stack, there)}.`}
          // The dialog would focus its first control (the close button); the name box is where the user starts.
          initialFocus={() => document.getElementById('confirm-name-input')}
        >
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (matches) finish(typed);
            }}
          >
            <div className="flex gap-2.5 rounded-md border border-warn/40 bg-warn/10 p-3 text-sm">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
              <p>
                <span className="font-medium">{req.stack}</span> is tagged <span className="font-mono">protected</span>, so Quietus
                asks for its name before changing it.
                {req.step && req.of ? ` ${req.of} protected stacks use this; each name is asked for in turn.` : ''}
              </p>
            </div>
            <label className="block space-y-1.5 text-sm">
              <span>
                Type <span className="font-mono font-semibold">{req.stack}</span> to confirm
              </span>
              <Input
                id="confirm-name-input"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                aria-label={`Type ${req.stack} to confirm`}
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => finish(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="destructive" disabled={!matches}>
                {words.button}
              </Button>
            </div>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
