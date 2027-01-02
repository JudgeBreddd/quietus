import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { LabelMacro, StackRecord } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input, Textarea } from '@/components/inputs';
import { useApi } from '@/lib/machine';
import { confirmAction } from '@/lib/confirm';

/** Bulk Compose Label Macro Modal */
export function LabelMacroDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stacks: StackRecord[];
  stackDetectedLabels: Map<string, string[]>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onRefresh: () => Promise<void>;
}) {
  const api = useApi();
  const { open: macroOpen, onOpenChange: setMacroOpen, stacks, stackDetectedLabels, busy, setBusy, onRefresh } = props;
  const [savedMacros, setSavedMacros] = useState<LabelMacro[]>([]);
  const [macroName, setMacroName] = useState('');
  const [macroAction, setMacroAction] = useState<'set' | 'remove'>('set');
  const [macroEntriesText, setMacroEntriesText] = useState('sablier.enable=true\nsablier.group={{STACK_NAME}}');
  const [macroTargets, setMacroTargets] = useState<string[]>([]);
  const [macroServiceOverrides, setMacroServiceOverrides] = useState<Record<string, string[]>>({});
  const [macroRecreate, setMacroRecreate] = useState(false);
  const [macroPreview, setMacroPreview] = useState<
    Array<{
      stackName: string;
      availableServices: string[];
      targetedServices: string[];
      changed: boolean;
      added: string[];
      removed: string[];
      error?: string;
    }>
  >([]);
  const [macroNotice, setMacroNotice] = useState<string | null>(null);

  // Each time the dialog opens: clear the last preview and notice, reload the saved macros.
  useEffect(() => {
    if (!macroOpen) return;
    setMacroNotice(null);
    setMacroPreview([]);
    setMacroServiceOverrides({});
    void api
      .labelMacros()
      .catch(() => ({ macros: [] }))
      .then((res) => setSavedMacros(res.macros));
  }, [macroOpen]);

  async function runMacro(dryRun: boolean) {
    const entries = macroEntriesText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (entries.length === 0 || macroTargets.length === 0) {
      setMacroNotice('Enter at least one label line and select at least one stack.');
      return;
    }
    setBusy(true);
    setMacroNotice(null);
    try {
      const targets = macroTargets.map((stackName) => ({
        stackName,
        services: macroServiceOverrides[stackName],
      }));
      const res = await api.runLabelMacro({
        action: macroAction,
        entries,
        targets,
        dryRun,
        recreate: !dryRun && macroRecreate,
      });
      setMacroPreview(res.results);
      if (!dryRun) {
        await onRefresh();
        setMacroNotice(
          `Applied to ${res.changedStacks} stack(s) with .bak snapshots${macroRecreate ? ' and recreated modified stacks.' : '.'}`,
        );
      } else {
        const wouldChange = res.results.filter((r) => r.changed).length;
        setMacroNotice(`Preview ready: ${wouldChange} of ${res.results.length} selected stack(s) will change.`);
      }
    } catch (err) {
      setMacroNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={macroOpen} onOpenChange={setMacroOpen}>
      <DialogContent
        className="max-w-4xl"
        title="Compose Label Macros"
        description="Add or remove Docker labels across multiple stacks at once with comment-preserving YAML edits, .bak snapshots, and a diff preview."
      >
        <div className="space-y-4 text-xs">
          {/* Saved user macros */}
          {savedMacros.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-medium text-muted-foreground">Your Saved Macros</div>
              <div className="flex flex-wrap gap-1.5">
                {savedMacros.map((m) => (
                  <div key={m.id} className="inline-flex items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-1">
                    <button
                      type="button"
                      className="cursor-pointer text-foreground hover:text-primary"
                      onClick={() => {
                        setMacroName(m.name);
                        setMacroAction(m.action);
                        setMacroEntriesText(m.entries.join('\n'));
                        setMacroPreview([]);
                      }}
                    >
                      {m.name} ({m.action})
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete macro ${m.name}`}
                      className="cursor-pointer text-muted-foreground hover:text-danger"
                      onClick={async () => {
                        if (!(await confirmAction({ title: `Delete macro "${m.name}"?`, description: 'The saved label macro is removed. Containers already labelled are not touched.', confirmLabel: 'Delete macro' }))) return;
                        await api.deleteLabelMacro(m.id);
                        setSavedMacros((prev) => prev.filter((x) => x.id !== m.id));
                      }}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Action + entries + save */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={macroAction === 'set' ? 'default' : 'outline'}
                  onClick={() => {
                    setMacroAction('set');
                    setMacroPreview([]);
                  }}
                >
                  Add / Set Labels
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={macroAction === 'remove' ? 'destructive' : 'outline'}
                  onClick={() => {
                    setMacroAction('remove');
                    setMacroEntriesText('diun.*');
                    setMacroPreview([]);
                  }}
                >
                  Remove Labels
                </Button>
              </div>
              <Textarea
                rows={4}
                className="font-mono text-xs"
                value={macroEntriesText}
                onChange={(e) => {
                  setMacroEntriesText(e.target.value);
                  setMacroPreview([]);
                }}
                placeholder={
                  macroAction === 'set'
                    ? 'sablier.enable=true\nsablier.group={{STACK_NAME}}'
                    : 'diun.*\nsablier.*'
                }
              />
              <p className="text-[0.75rem] text-muted-foreground">
                {macroAction === 'set'
                  ? 'One KEY=VALUE per line. Use {{STACK_NAME}} to auto-fill each stack name.'
                  : 'One label key or wildcard prefix per line (e.g. diun.* or sablier.enable).'}
              </p>
              <div className="flex gap-2">
                <Input
                  value={macroName}
                  onChange={(e) => setMacroName(e.target.value)}
                  placeholder="Macro name (to save for reuse)"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!macroName.trim() || !macroEntriesText.trim()}
                  onClick={async () => {
                    const entries = macroEntriesText
                      .split('\n')
                      .map((l) => l.trim())
                      .filter(Boolean);
                    const res = await api.saveLabelMacro({ name: macroName.trim(), action: macroAction, entries });
                    setSavedMacros((prev) => [res.macro, ...prev.filter((x) => x.id !== res.macro.id)]);
                    setMacroNotice(`Saved macro "${res.macro.name}".`);
                  }}
                >
                  Save Macro
                </Button>
              </div>
            </div>

            {/* Target stacks picker */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium">Target Stacks ({macroTargets.length} selected)</span>
                <div className="flex gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setMacroTargets(stacks.filter((s) => s.composeFile || s.composeOverride).map((s) => s.name))}
                  >
                    Select All
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setMacroTargets([])}>
                    Clear
                  </Button>
                </div>
              </div>
              <div className="max-h-44 space-y-1 overflow-auto rounded-md border border-border bg-background/60 p-2">
                {stacks.map((s) => {
                  const checked = macroTargets.includes(s.name);
                  const detected = stackDetectedLabels.get(s.name) ?? [];
                  return (
                    <label key={s.name} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-accent/50 cursor-pointer">
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setMacroPreview([]);
                            setMacroTargets((prev) =>
                              e.target.checked ? [...prev, s.name] : prev.filter((x) => x !== s.name),
                            );
                          }}
                        />
                        <span className="font-medium text-foreground">{s.name}</span>
                      </span>
                      <span className="flex gap-1">
                        {detected.map((d) => (
                          <Badge key={d} variant="outline" className="border-info/40 bg-info/10 px-1 text-[0.6875rem] text-info">
                            {d}
                          </Badge>
                        ))}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Preview diff + per-stack service picker */}
          {macroPreview.length > 0 && (
            <div className="max-h-52 space-y-2 overflow-auto rounded-md border border-border bg-background/60 p-3">
              <div className="font-medium text-foreground">Diff Preview</div>
              {macroPreview.map((r) => (
                <div key={r.stackName} className="space-y-1 rounded border border-border/70 p-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{r.stackName}</span>
                    {r.availableServices.length > 1 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[0.75rem] text-muted-foreground">Services:</span>
                        {r.availableServices.map((svc) => {
                          const selectedSvcs = macroServiceOverrides[r.stackName] ?? r.availableServices;
                          const active = selectedSvcs.includes(svc);
                          return (
                            <button
                              key={svc}
                              type="button"
                              className={`cursor-pointer rounded border px-1.5 py-0.5 text-[0.6875rem] ${
                                active
                                  ? 'border-primary bg-primary/15 text-primary'
                                  : 'border-border text-muted-foreground'
                              }`}
                              onClick={() => {
                                const next = active
                                  ? selectedSvcs.filter((x) => x !== svc)
                                  : [...selectedSvcs, svc];
                                setMacroServiceOverrides((prev) => ({ ...prev, [r.stackName]: next }));
                              }}
                            >
                              {svc}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {r.error && <div className="text-danger">{r.error}</div>}
                  {!r.error && !r.changed && <div className="text-muted-foreground">No changes needed.</div>}
                  {r.added.map((line, idx) => (
                    <div key={`a-${idx}`} className="font-mono text-[0.75rem] text-ok">
                      + {line}
                    </div>
                  ))}
                  {r.removed.map((line, idx) => (
                    <div key={`r-${idx}`} className="font-mono text-[0.75rem] text-danger">
                      - {line}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}

          {macroNotice && (
            <div className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-xs text-foreground">{macroNotice}</div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={macroRecreate}
                onChange={(e) => setMacroRecreate(e.target.checked)}
              />
              Recreate modified stacks (<code>docker compose up -d</code>) after saving
            </label>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void runMacro(true)}>
                Preview Changes
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={busy || macroTargets.length === 0}
                onClick={() => void runMacro(false)}
              >
                Apply to Selected
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
