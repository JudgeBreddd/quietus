import { useEffect, useState } from 'react';
import type { StackRecord } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { api } from '@/lib/api';

/** Guarded Stack Purge Modal */
export function PurgeDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stack: StackRecord;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setStatusMsg: (msg: string | null) => void;
  onRefresh: () => Promise<void>;
  /** After a purge: the detail reloads the stack. */
  onPurged: () => Promise<void>;
}) {
  const { open: purgeOpen, onOpenChange: setPurgeOpen, stack: selected, busy, setBusy, setStatusMsg, onRefresh, onPurged } = props;
  const [purgeVolumes, setPurgeVolumes] = useState(false);
  const [purgeImages, setPurgeImages] = useState(false);
  const [purgeConfirm, setPurgeConfirm] = useState('');

  // Every opening starts with both boxes off and an empty name.
  useEffect(() => {
    if (!purgeOpen) return;
    setPurgeVolumes(false);
    setPurgeImages(false);
    setPurgeConfirm('');
  }, [purgeOpen]);

  return (
    <Dialog open={purgeOpen} onOpenChange={setPurgeOpen}>
      <DialogContent
        title={`Purge Stack: ${selected?.name ?? ''}`}
        description="Runs docker compose down --remove-orphans with optional volume and image cleanup. Your /stacks folder files stay untouched."
      >
        {selected && (
          <div className="space-y-4 text-xs">
            <label className="flex items-start gap-2.5 rounded-md border border-border bg-background/60 p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={purgeImages}
                onChange={(e) => setPurgeImages(e.target.checked)}
                className="mt-0.5"
              />
              <div>
                <div className="font-medium text-foreground">Remove stack images (--rmi all)</div>
                <div className="text-muted-foreground">Deletes Docker images pulled only for this stack so they do not linger unused.</div>
              </div>
            </label>

            <label className="flex items-start gap-2.5 rounded-md border border-danger/40 bg-danger/5 p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={purgeVolumes}
                onChange={(e) => setPurgeVolumes(e.target.checked)}
                className="mt-0.5"
              />
              <div>
                <div className="font-medium text-danger">Remove Docker named volumes (-v)</div>
                <div className="text-muted-foreground">Destructive for Docker-managed named volumes. Host bind mounts under /mnt or /home are not deleted.</div>
              </div>
            </label>

            <div className="space-y-1">
              <label className="text-xs font-medium">
                Type <code>{selected.name}</code> to confirm purge
              </label>
              <Input value={purgeConfirm} onChange={(e) => setPurgeConfirm(e.target.value)} placeholder={selected.name} />
            </div>

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setPurgeOpen(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy || purgeConfirm.trim() !== selected.name}
                onClick={async () => {
                  setBusy(true);
                  setStatusMsg(null);
                  try {
                    await api.purgeStack(selected.name, { removeVolumes: purgeVolumes, removeImages: purgeImages, confirmName: purgeConfirm.trim() });
                    await onRefresh();
                    await onPurged();
                    setPurgeOpen(false);
                    setStatusMsg(`Purged stack ${selected.name}.`);
                  } catch (err) {
                    setStatusMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Run Purge
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
