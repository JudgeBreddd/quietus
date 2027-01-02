import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { HostImageInfo, HostImageStatus } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { useApi } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';
import { formatBytes } from '@/lib/utils';

/** Host-Wide Images Manager Modal */
export function HostImagesDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; busy: boolean; setBusy: (busy: boolean) => void }) {
  const api = useApi();
  const { open: hostImagesOpen, onOpenChange: setHostImagesOpen, busy, setBusy } = props;
  const [hostImages, setHostImages] = useState<HostImageInfo[]>([]);
  const [hostImageFilter, setHostImageFilter] = useState<'all' | HostImageStatus>('dangling');
  const [hostImageError, setHostImageError] = useState<string | null>(null);
  /** R22 round 1: what the last dangling prune kept, an info box (not an error). */
  const [pruneKeptNote, setPruneKeptNote] = useState<string | null>(null);

  // Each time the dialog opens: clear the last error and load the images.
  useEffect(() => {
    if (!hostImagesOpen) return;
    setHostImageError(null);
    setBusy(true);
    api
      .hostImages()
      .then((res) => setHostImages(res.images))
      .catch((err: unknown) => setHostImageError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostImagesOpen]);

  return (
    <Dialog open={hostImagesOpen} onOpenChange={setHostImagesOpen}>
      <DialogContent
        className="max-w-4xl"
        title={`Host Docker Images (${hostImages.length})`}
        description="Separates safe-to-prune dangling build layers from named standalone/tool images, downed stacks, Quietus sandboxes, and in-use images."
      >
        <div className="space-y-4">
          {(() => {
            const danglingList = hostImages.filter((i) => i.status === 'dangling');
            const unusedTaggedList = hostImages.filter((i) => i.status === 'unused-tagged');
            const reservedList = hostImages.filter((i) => i.status === 'reserved');
            const inUseList = hostImages.filter((i) => i.status === 'in-use');
            const danglingBytes = danglingList.reduce((acc, i) => acc + i.sizeBytes, 0);
            const visible =
              hostImageFilter === 'all' ? hostImages : hostImages.filter((i) => i.status === hostImageFilter);
            return (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant={hostImageFilter === 'dangling' ? 'default' : 'outline'} onClick={() => setHostImageFilter('dangling')}>
                      Dangling / Safe ({danglingList.length})
                    </Button>
                    <Button size="sm" variant={hostImageFilter === 'unused-tagged' ? 'default' : 'outline'} onClick={() => setHostImageFilter('unused-tagged')}>
                      Unused Tagged ({unusedTaggedList.length})
                    </Button>
                    <Button size="sm" variant={hostImageFilter === 'reserved' ? 'default' : 'outline'} onClick={() => setHostImageFilter('reserved')}>
                      Reserved ({reservedList.length})
                    </Button>
                    <Button size="sm" variant={hostImageFilter === 'in-use' ? 'default' : 'outline'} onClick={() => setHostImageFilter('in-use')}>
                      In Use ({inUseList.length})
                    </Button>
                    <Button size="sm" variant={hostImageFilter === 'all' ? 'default' : 'outline'} onClick={() => setHostImageFilter('all')}>
                      All ({hostImages.length})
                    </Button>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      Safe dangling reclaimable: <strong className="text-foreground">{formatBytes(danglingBytes)}</strong>
                    </span>
                    {hostImageFilter === 'dangling' && danglingList.length > 0 && (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busy}
                        onClick={async () => {
                          const yes = await confirmAction({
                            title: `Delete all ${danglingList.length} dangling build layers?`,
                            description: `Frees about ${formatBytes(danglingBytes)}. Tagged images are never touched.`,
                            confirmLabel: 'Delete layers',
                          });
                          if (!yes) return;
                          setBusy(true);
                          setHostImageError(null);
                          setPruneKeptNote(null);
                          try {
                            const pruned = await api.pruneDanglingImages();
                            const next = await api.hostImages();
                            setHostImages(next.images);
                            // R22: the server keeps a pinned layer or a stack's previous image; say why they are still listed.
                            if (pruned.kept.length > 0) {
                              setPruneKeptNote(`Kept ${pruned.kept.length} layer(s) that are pinned or a stack's previous image (a rollback needs it). Each one's Reserved reason says when it is released.`);
                            }
                          } catch (err) {
                            setHostImageError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete All Dangling ({danglingList.length})
                      </Button>
                    )}
                  </div>
                </div>

                {hostImageFilter === 'unused-tagged' && unusedTaggedList.length > 0 && (
                  <div className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
                    Review before deleting: named images without a container may be Dockerfile build bases (like <code>node:22-slim</code>) or ephemeral tools (like <code>test-sandbox</code>). Click <strong>Pin</strong> on any image you want to protect.
                  </div>
                )}

                {pruneKeptNote && (
                  <div data-testid="prune-kept-note" className="rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-info">{pruneKeptNote}</div>
                )}

                {hostImageError && (
                  <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{hostImageError}</div>
                )}

                <div className="max-h-[54vh] space-y-1.5 overflow-auto pr-1">
                  {visible.length === 0 ? (
                    <p className="py-6 text-center text-xs text-muted-foreground">No images in this category.</p>
                  ) : (
                    visible.map((img) => {
                      const ref = img.repoTags[0] ?? img.id;
                      const label = img.repoTags.length > 0 ? img.repoTags.join(', ') : `<dangling> ${img.id.slice(7, 19)}`;
                      const canDelete = img.status === 'dangling' || img.status === 'unused-tagged';
                      return (
                        <div key={img.id} className="flex items-center justify-between gap-3 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
                          <div className="min-w-0">
                            <div className="truncate font-mono text-xs text-foreground" title={label}>
                              {label}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <span>{formatBytes(img.sizeBytes)}</span>
                              {img.status === 'in-use' && (
                                <Badge variant="success" className="px-1.5 text-[0.6875rem]">
                                  In use: {img.inUseBy.join(', ')}
                                </Badge>
                              )}
                              {img.status === 'reserved' && (
                                <Badge variant="warning" className="px-1.5 text-[0.6875rem]">
                                  Reserved: {img.reservedReason}
                                </Badge>
                              )}
                              {img.status === 'dangling' && (
                                <Badge variant="secondary" className="px-1.5 text-[0.6875rem]">
                                  Dangling build layer (safe to delete)
                                </Badge>
                              )}
                              {img.status === 'unused-tagged' && (
                                <Badge variant="outline" className="px-1.5 text-[0.6875rem]">
                                  Unused tagged (review before deleting)
                                </Badge>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {img.status === 'unused-tagged' && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                title="Pin image so it stays in Reserved and cannot be deleted"
                                onClick={async () => {
                                  setBusy(true);
                                  setHostImageError(null);
                                  try {
                                    await api.pinHostImage(ref, true);
                                    const next = await api.hostImages();
                                    setHostImages(next.images);
                                  } catch (err) {
                                    setHostImageError(err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                Pin
                              </Button>
                            )}
                            {img.pinned && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={async () => {
                                  setBusy(true);
                                  setHostImageError(null);
                                  try {
                                    await api.pinHostImage(ref, false);
                                    const next = await api.hostImages();
                                    setHostImages(next.images);
                                  } catch (err) {
                                    setHostImageError(err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                Unpin
                              </Button>
                            )}
                            {canDelete && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                title="Safely remove image (docker rmi without -f)"
                                aria-label={`Delete image ${ref}`}
                                onClick={async () => {
                                  if (!(await confirmAction({ title: `Delete image ${ref}?`, description: 'Runs docker rmi without -f; an image a container uses is never removed.', confirmLabel: 'Delete image' }))) return;
                                  setBusy(true);
                                  setHostImageError(null);
                                  try {
                                    await api.removeHostImage(ref);
                                    const next = await api.hostImages();
                                    setHostImages(next.images);
                                  } catch (err) {
                                    setHostImageError(err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-danger" />
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            );
          })()}
        </div>
      </DialogContent>
    </Dialog>
  );
}
