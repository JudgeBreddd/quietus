import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { OrphanVolumeInfo } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { useApi } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';
import { formatBytes } from '@/lib/utils';

/** Anonymous volumes no container uses (what `docker volume prune` removes): list and remove. */
export function OrphanVolumesDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; busy: boolean; setBusy: (busy: boolean) => void }) {
  const api = useApi();
  const { open, onOpenChange, busy, setBusy } = props;
  const [volumes, setVolumes] = useState<OrphanVolumeInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const total = (volumes ?? []).reduce((n, v) => n + v.sizeBytes, 0);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  const load = async () => setVolumes((await api.orphanVolumes()).volumes);

  useEffect(() => {
    if (!open) return;
    setVolumes(null);
    void run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function remove(list: OrphanVolumeInfo[], title: string) {
    const bytes = list.reduce((n, v) => n + v.sizeBytes, 0);
    const yes = await confirmAction({
      title,
      description: `Frees about ${formatBytes(bytes)}. The data inside is gone for good. Named volumes are never touched.`,
      confirmLabel: list.length === 1 ? 'Delete volume' : 'Delete volumes',
    });
    if (!yes) return;
    await run(async () => {
      const { failed } = await api.removeOrphanVolumes(list.map((v) => v.name));
      await load();
      if (failed.length > 0) setError(`Kept ${failed.length}: ${failed.map((f) => `${f.name.slice(0, 12)} (${f.error})`).join(', ')}`);
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-3xl"
        title={volumes ? `Orphan Volumes (${volumes.length})` : 'Orphan Volumes'}
        description="Anonymous volumes no container uses, running or stopped. Images like Postgres make them, and they stay behind when the container is recreated. Docker does not record which image made one."
      >
        <div className="space-y-4">
          {volumes && volumes.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                Reclaimable: <strong className="text-foreground">{formatBytes(total)}</strong>
              </span>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => remove(volumes, `Delete all ${volumes.length} orphan volumes?`)}>
                <Trash2 className="h-3.5 w-3.5" />
                Delete All ({volumes.length})
              </Button>
            </div>
          )}
          {error && <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div>}
          <div className="max-h-[54vh] space-y-1.5 overflow-auto pr-1">
            {!volumes ? (
              <p className="py-6 text-center text-xs text-muted-foreground">{busy ? 'Measuring volumes...' : 'No list.'}</p>
            ) : volumes.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">No orphan volumes.</p>
            ) : (
              volumes.map((v) => (
                <div key={v.name} className="flex items-center justify-between gap-3 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-foreground" title={v.name}>
                      {v.name}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-2 text-xs text-muted-foreground">
                      <span>{formatBytes(v.sizeBytes)}</span>
                      {v.createdAt && <span>Created {new Date(v.createdAt).toLocaleDateString()}</span>}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Delete volume ${v.name.slice(0, 12)}`}
                    onClick={() => remove([v], `Delete volume ${v.name.slice(0, 12)}?`)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-danger" />
                  </Button>
                </div>
              ))
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
