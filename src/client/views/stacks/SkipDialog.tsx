import { useEffect, useState } from 'react';
import type { PendingUpdate } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input, Textarea } from '@/components/inputs';
import { useApi } from '@/lib/machine';
import { localDay } from '@/lib/skips';

/** Six months from now: long enough to be left alone, short enough that a skip cannot go stale for years. */
function defaultReview(): string {
  const d = new Date();
  d.setMonth(d.getMonth() + 6);
  return localDay(d);
}

/** 0.2.2: skip one waiting update, with the reason and the day to look at it again. */
export function SkipDialog(props: {
  stackName: string;
  /** The update to skip; null keeps the dialog closed. */
  pending: PendingUpdate | null;
  onClose: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setStatusMsg: (msg: string | null) => void;
  onRefresh: () => Promise<void>;
}) {
  const api = useApi();
  const { stackName, pending, onClose, busy, setBusy, setStatusMsg, onRefresh } = props;
  const [reason, setReason] = useState('');
  const [reviewOn, setReviewOn] = useState(defaultReview);
  const [error, setError] = useState<string | null>(null);
  const key = pending ? `${pending.serviceName}/${pending.newTag}` : null;

  // Every opening starts empty.
  useEffect(() => {
    if (!key) return;
    setReason('');
    setReviewOn(defaultReview());
    setError(null);
  }, [key]);

  return (
    <Dialog open={pending !== null} onOpenChange={(o) => !o && onClose()}>
      {pending && (
        <DialogContent
          title={`Skip ${pending.newTag} for ${pending.serviceName}?`}
          description="Hides this version only; a newer one is still offered. Nothing on the stack changes."
        >
          <form
            className="space-y-4 text-xs"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              setStatusMsg(null);
              try {
                const r = await api.skipUpdate(stackName, { serviceName: pending.serviceName, newTag: pending.newTag, reason: reason.trim(), reviewOn });
                await onRefresh();
                setStatusMsg(r.message);
                onClose();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="space-y-1">
              <label htmlFor="skip-reason" className="block font-medium">
                Why are you skipping it?
              </label>
              <Textarea id="skip-reason" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} placeholder="The app does not support this version yet" />
              <p className="text-muted-foreground">Shown again beside the next update of {pending.serviceName}.</p>
            </div>
            <div className="space-y-1">
              <label htmlFor="skip-review" className="block font-medium">
                Look at it again on
              </label>
              <Input id="skip-review" type="date" className="w-44" min={localDay(new Date())} required value={reviewOn} onChange={(e) => setReviewOn(e.target.value)} />
              <p className="text-muted-foreground">It stays skipped after that day, marked "review due".</p>
            </div>
            {error && (
              <p role="alert" className="text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || !reason.trim() || !reviewOn}>
                Skip this version
              </Button>
            </div>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
