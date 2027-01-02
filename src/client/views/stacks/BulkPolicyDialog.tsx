import { useEffect, useState } from 'react';
import type { ApiAccessTier, BackupSchedule, StackRecord, UpdateTier } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { useAgents, useApi } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';
import { LEVEL_INFO, TAG_INFO, TIER_INFO } from './choices';
import { API_TIERS, BACKUP_SCHEDULES, COMMON_TAGS, detectStackStatefulness, tiersFor } from './shared';

/** Bulk Policy Modal */
export function BulkPolicyDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; stacks: StackRecord[]; onRefresh: () => Promise<void> }) {
  const api = useApi();
  const agents = useAgents();
  const { open: bulkOpen, onOpenChange: setBulkOpen, stacks, onRefresh } = props;
  const [bulkSelected, setBulkSelected] = useState<string[]>([]);
  const [bulkTier, setBulkTier] = useState<UpdateTier | ''>('');
  const [bulkApiTier, setBulkApiTier] = useState<ApiAccessTier | ''>('');
  const [bulkSchedule, setBulkSchedule] = useState<BackupSchedule | ''>('');
  const [bulkAddTags, setBulkAddTags] = useState<string[]>([]);
  const [bulkCustomTag, setBulkCustomTag] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<string | null>(null);

  // X02: each time the dialog opens it starts empty: no stacks picked, nothing set, so a stray click cannot change the fleet.
  useEffect(() => {
    if (!bulkOpen) return;
    setBulkResult(null);
    setBulkSelected([]);
    setBulkTier('');
    setBulkApiTier('');
    setBulkSchedule('');
    setBulkAddTags([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkOpen]);

  const picked = stacks.filter((s) => bulkSelected.includes(s.name));
  const stateful = picked.filter((s) => detectStackStatefulness(s).label !== 'Stateless');
  const plural = (n: number) => `${n} ${n === 1 ? 'stack' : 'stacks'}`;
  const sets = [
    bulkTier && `tier ${bulkTier}`,
    bulkApiTier && `agent level ${bulkApiTier}`,
    bulkSchedule && `backup ${BACKUP_SCHEDULES.find((b) => b.id === bulkSchedule)?.label ?? bulkSchedule}`,
    bulkAddTags.length > 0 && `add tags ${bulkAddTags.join(', ')}`,
  ].filter(Boolean) as string[];

  return (
    <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
      <DialogContent
        className="max-w-2xl"
        title="Bulk Stack Policy"
        description="Sets updates, what an agent may do, backups and rules on several stacks at once."
      >
        <div className="space-y-4 text-xs">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">Target Stacks ({bulkSelected.length}/{stacks.length})</span>
              <div className="flex gap-1.5">
                <Button size="sm" variant="outline" className="h-6 px-2 text-[0.75rem]" onClick={() => setBulkSelected(stacks.map((s) => s.name))}>
                  Select All
                </Button>
                <Button size="sm" variant="ghost" className="h-6 px-2 text-[0.75rem]" onClick={() => setBulkSelected([])}>
                  Clear
                </Button>
              </div>
            </div>
            <div className="grid max-h-36 grid-cols-2 gap-1.5 overflow-auto rounded-md border border-border bg-background p-2 sm:grid-cols-3">
              {stacks.map((s) => {
                const checked = bulkSelected.includes(s.name);
                return (
                  <label key={s.name} className="flex cursor-pointer items-center gap-1.5 truncate rounded px-1.5 py-1 hover:bg-accent/40">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setBulkSelected((prev) => (checked ? prev.filter((x) => x !== s.name) : [...prev, s.name]))
                      }
                    />
                    <span className="truncate">{s.name}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <label htmlFor="bulk-tier" className="font-medium text-foreground">Updates</label>
              <select
                id="bulk-tier"
                className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                value={bulkTier}
                onChange={(e) => setBulkTier(e.target.value as UpdateTier | '')}
              >
                <option value="">(unchanged)</option>
                {tiersFor(agents).map((t) => (
                  <option key={t} value={t}>
                    {TIER_INFO[t].name} ({t})
                  </option>
                ))}
              </select>
            </div>
            {agents && (
            <div className="space-y-1">
              <label htmlFor="bulk-api-tier" className="font-medium text-foreground">What an agent may do</label>
              <select
                id="bulk-api-tier"
                className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                value={bulkApiTier}
                onChange={(e) => setBulkApiTier(e.target.value as ApiAccessTier | '')}
              >
                <option value="">(unchanged)</option>
                {API_TIERS.map((t) => (
                  <option key={t} value={t}>
                    {LEVEL_INFO[t].name} ({t})
                  </option>
                ))}
              </select>
            </div>
            )}
            <div className="space-y-1">
              <label htmlFor="bulk-schedule" className="font-medium text-foreground">Scheduled Backup</label>
              <select
                id="bulk-schedule"
                className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                value={bulkSchedule}
                onChange={(e) => setBulkSchedule(e.target.value as BackupSchedule | '')}
              >
                <option value="">(unchanged)</option>
                {BACKUP_SCHEDULES.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="font-medium text-foreground">Add Tags (optional)</span>
            <div className="flex flex-wrap gap-1.5">
              {COMMON_TAGS.map((tag) => {
                const active = bulkAddTags.includes(tag);
                return (
                  <Button
                    key={tag}
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      setBulkAddTags((prev) => (active ? prev.filter((x) => x !== tag) : [...prev, tag]))
                    }
                  >
                    {active ? '✓ ' : '+ '}
                    {TAG_INFO[tag]?.name ?? tag}
                  </Button>
                );
              })}
            </div>
            <div className="flex gap-1.5 pt-1">
              <Input
                className="h-8 text-xs"
                placeholder="Custom tag or window (e.g. window:03-05)"
                value={bulkCustomTag}
                onChange={(e) => setBulkCustomTag(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const t = bulkCustomTag.trim();
                  if (t && !bulkAddTags.includes(t)) setBulkAddTags((prev) => [...prev, t]);
                  setBulkCustomTag('');
                }}
              >
                Add
              </Button>
            </div>
          </div>

          <p data-testid="bulk-review" className="rounded-md border border-border bg-background px-3 py-2 text-foreground">
            {plural(picked.length)} selected, {stateful.length} stateful.{' '}
            {sets.length > 0 ? `Will set: ${sets.join('; ')}.` : 'Nothing to set yet: pick a tier, agent level, backup or tag.'}
          </p>

          {bulkResult && (
            <div className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-xs text-foreground">
              {bulkResult}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setBulkOpen(false)}>
              Close
            </Button>
            <Button
              size="sm"
              disabled={bulkBusy || bulkSelected.length === 0 || sets.length === 0}
              onClick={async () => {
                const raisesAgent = bulkApiTier !== '' && picked.some((s) => API_TIERS.indexOf(bulkApiTier) > API_TIERS.indexOf(s.apiTier));
                const risky = (bulkTier === 'auto-all' && stateful.length > 0) || raisesAgent;
                if (risky) {
                  const yes = await confirmAction({
                    title: `Apply to ${plural(picked.length)}?`,
                    description: `${stateful.length} of them are stateful.`,
                    details: [
                      ...(bulkTier === 'auto-all' && stateful.length > 0 ? [`Tier auto-all: major versions will install without asking, on ${plural(stateful.length)} that ${stateful.length === 1 ? 'keeps' : 'keep'} data.`] : []),
                      ...(raisesAgent ? [`Agent level ${bulkApiTier}: sandboxed agents get more power on the stacks whose level is lower.`] : []),
                    ],
                    confirmLabel: 'Apply policy',
                    tone: 'warn',
                  });
                  if (!yes) return;
                }
                setBulkBusy(true);
                setBulkResult(null);
                try {
                  const r = await api.bulkPolicy({
                    stackNames: bulkSelected,
                    tier: bulkTier || undefined,
                    apiTier: bulkApiTier || undefined,
                    backupSchedule: bulkSchedule || undefined,
                    addTags: bulkAddTags.length > 0 ? bulkAddTags : undefined,
                  });
                  await onRefresh();
                  setBulkResult(`Applied bulk policy to ${r.updated} stack(s).${r.skipped?.length ? ` Skipped ${r.skipped.map((x) => `${x.name} (${x.reason})`).join('; ')}.` : ''}`);
                } catch (err) {
                  setBulkResult(`Bulk policy failed: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  setBulkBusy(false);
                }
              }}
            >
              {bulkBusy ? 'Applying...' : `Apply to ${bulkSelected.length} Stack(s)`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
