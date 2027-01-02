import { useEffect, useState } from 'react';
import type { StackRecord } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { useApi } from '@/lib/machine';

/** Deletes an app from the server; says what goes and what stays behind (0.3.0). */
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
  const api = useApi();
  const { open: purgeOpen, onOpenChange: setPurgeOpen, stack: selected, busy, setBusy, setStatusMsg, onRefresh, onPurged } = props;
  const [purgeVolumes, setPurgeVolumes] = useState(false);
  const [purgeImages, setPurgeImages] = useState(false);
  const [purgeConfirm, setPurgeConfirm] = useState('');

  // Folders on the server that a container uses: Quietus never deletes those.
  const folders = [...new Set(selected.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'bind' && !m.source.endsWith('.sock')).map((m) => m.source)))].sort();
  const volumes = [...new Set(selected.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'volume').map((m) => m.name ?? m.source)))].sort();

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
        title={`Delete ${selected?.name ?? ''}`}
        description="Takes the app off the server for good. Tick what else should go."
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
                <div className="font-medium text-foreground">Also the downloaded program files</div>
                <div className="text-muted-foreground">Frees space. They are downloaded again if you ever start the app.</div>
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
                <div className="font-medium text-danger">Also the data Docker keeps for it</div>
                <div className="text-muted-foreground">{volumes.length ? <>Cannot be undone. Goes: <span className="break-all font-mono">{volumes.join(', ')}</span></> : 'This app keeps none there.'}</div>
              </div>
            </label>

            <div data-testid="stays-behind" className="rounded-md border border-ok/40 bg-ok/5 p-3">
              <div className="font-medium text-foreground">This stays on the server, whatever you tick</div>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                <li>Its settings files{selected.composeFile ? <>: <span className="break-all font-mono">{selected.composeFile.replace(/\/[^/]*$/, '')}</span></> : ''}</li>
                {folders.map((f) => (
                  <li key={f}>Data folder: <span className="break-all font-mono">{f}</span></li>
                ))}
                {!purgeVolumes && volumes.map((v) => (
                  <li key={v}>Data Docker keeps: <span className="break-all font-mono">{v}</span></li>
                ))}
                <li>The backups Quietus made of it</li>
              </ul>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium">
                Type <code>{selected.name}</code> to delete it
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
                    setStatusMsg(`Deleted ${selected.name}. Its settings files, data folders and backups are still there.`);
                  } catch (err) {
                    setStatusMsg(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Delete app
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
