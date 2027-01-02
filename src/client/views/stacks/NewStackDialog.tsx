import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BookmarkPlus, CheckCircle2, Loader2, Network, Sparkles, X } from 'lucide-react';
import type { ComposeTemplate } from '@shared/types';
import { Button } from '@/components/ui/button';
import { CodeEditor } from '@/components/ui/code-editor-lazy';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input, Textarea } from '@/components/inputs';
import { useApi } from '@/lib/machine';
import { confirmAction, promptText } from '@/lib/confirm';
import { lintComposeBestPractices, validateYamlLive } from '@/lib/yaml-lint';
import { askForeignVolumes } from './shared';

/** + New Stack & User Compose Templates Modal */
export function NewStackDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onRefresh: () => Promise<void>;
  setStatusMsg: (msg: string | null) => void;
  usedHostPorts: number[];
  suggestedPort: { port: number; usedCount: number } | null;
  findNextFreePort: () => Promise<void>;
}) {
  const api = useApi();
  const { open: newStackOpen, onOpenChange: setNewStackOpen, busy, setBusy, onRefresh, setStatusMsg, usedHostPorts, suggestedPort, findNextFreePort } = props;
  const [templates, setTemplates] = useState<ComposeTemplate[]>([]);
  const [newName, setNewName] = useState('');
  const [newImage, setNewImage] = useState('');
  const [newCompose, setNewCompose] = useState(
    'services:\n  app:\n    image: nginx:alpine\n    restart: unless-stopped\n    ports:\n      - "8080:80"\n',
  );
  const [newEnv, setNewEnv] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalSuccess, setModalSuccess] = useState<string | null>(null);

  const newComposeCheck = useMemo(() => validateYamlLive(newCompose, true), [newCompose]);
  const newComposeWarnings = useMemo(
    () => (newComposeCheck.ok ? lintComposeBestPractices(newCompose, usedHostPorts) : []),
    [newComposeCheck.ok, newCompose, usedHostPorts],
  );

  // Each time the dialog opens: clear the last message, reload the templates.
  useEffect(() => {
    if (!newStackOpen) return;
    setModalError(null);
    setModalSuccess(null);
    void api
      .templates()
      .catch(() => ({ templates: [] }))
      .then((res) => setTemplates(res.templates));
  }, [newStackOpen]);

  function applyTemplate(tpl: ComposeTemplate) {
    const name = newName.trim() || 'my-app';
    const img = newImage.trim() || 'nginx:alpine';
    setNewCompose(tpl.composeYaml.replaceAll('{{STACK_NAME}}', name).replaceAll('{{IMAGE}}', img));
    setNewEnv(tpl.envTemplate);
  }

  return (
    <Dialog open={newStackOpen} onOpenChange={setNewStackOpen}>
      <DialogContent
        title="Create New Compose Stack"
        description="Generate templates from your existing stacks or paste any Compose file. New stacks land safely in your Unassigned inbox."
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 p-3">
            <div className="text-xs">
              <div className="font-medium">Your House Templates ({templates.length})</div>
              <div className="text-muted-foreground">Scan your existing /stacks compose files to build reusable templates with your networks & labels.</div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.generateTemplates();
                  const res = await api.templates();
                  setTemplates(res.templates);
                } catch (err) {
                  setModalError(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Generate from My Stacks
            </Button>
          </div>

          {templates.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {templates.map((t) => {
                const isGenerated = t.name.includes('(Generated)');
                return (
                  <div key={t.id} className="inline-flex items-center rounded-md border border-border bg-background/60">
                    <Button size="sm" variant="ghost" className="h-7 px-2.5 text-xs" onClick={() => applyTemplate(t)}>
                      Use: {t.name}
                    </Button>
                    {!isGenerated && (
                      <button
                        type="button"
                        title="Delete custom template"
                        className="px-1.5 text-muted-foreground hover:text-danger cursor-pointer"
                        onClick={async () => {
                          if (!(await confirmAction({ title: `Delete template "${t.name}"?`, description: 'The saved template is removed. Stacks already created from it are not touched.', confirmLabel: 'Delete template' }))) return;
                          await api.deleteTemplate(t.id);
                          setTemplates((prev) => prev.filter((x) => x.id !== t.id));
                        }}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-xs font-medium">Stack Name</label>
              <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. wud" />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Image (for template fill)</label>
              <Input value={newImage} onChange={(e) => setNewImage(e.target.value)} placeholder="e.g. getwud/wud:latest" />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <label className="text-xs font-medium">docker-compose.yml</label>
                {newComposeCheck.ok ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-ok/15 px-2 py-0.5 text-[0.75rem] text-ok">
                    <CheckCircle2 className="h-3 w-3" /> Valid YAML
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-2 py-0.5 text-[0.75rem] text-danger">
                    <AlertTriangle className="h-3 w-3" /> YAML Error{newComposeCheck.line ? ` (line ${newComposeCheck.line})` : ''}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {suggestedPort && (
                  <span className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-foreground" title={`${suggestedPort.usedCount} container ports currently bound`}>
                    Free port: <strong>{suggestedPort.port}</strong>
                  </span>
                )}
                <Button type="button" size="sm" variant="outline" onClick={() => void findNextFreePort()}>
                  <Network className="h-3.5 w-3.5" />
                  Find Free Port
                </Button>
              </div>
            </div>
            <CodeEditor
              value={newCompose}
              onChange={(val) => {
                setNewCompose(val);
                setModalError(null);
              }}
              language="yaml"
              errorLine={!newComposeCheck.ok ? newComposeCheck.line : undefined}
              onQuickFix={
                !newComposeCheck.ok && newComposeCheck.fixedText
                  ? () => setNewCompose(newComposeCheck.fixedText!)
                  : undefined
              }
              minHeight="220px"
              maxHeight="340px"
            />
            {!newComposeCheck.ok && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                <div>
                  <div className="font-semibold">{newComposeCheck.hint}</div>
                  {newComposeCheck.rawMessage !== newComposeCheck.hint && (
                    <div className="mt-0.5 font-mono text-[0.75rem] text-danger">{newComposeCheck.rawMessage}</div>
                  )}
                </div>
                {newComposeCheck.fixedText && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setNewCompose(newComposeCheck.fixedText!)}
                  >
                    Fix Line (Alt+Enter)
                  </Button>
                )}
              </div>
            )}
            {newComposeWarnings.length > 0 && (
              <div className="space-y-1 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
                <div className="font-semibold">Compose Best-Practices Warnings (non-blocking)</div>
                {newComposeWarnings.map((w, i) => (
                  <div key={i}>• {w}</div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium">.env (optional)</label>
            <Textarea rows={3} className="font-mono text-xs" value={newEnv} onChange={(e) => setNewEnv(e.target.value)} placeholder="KEY=value" />
          </div>

          {modalError && (
            <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
              <div className="font-semibold">Deploy failed (fix and try again):</div>
              <div className="mt-1 whitespace-pre-wrap font-mono text-[0.75rem]">{modalError}</div>
            </div>
          )}

          {modalSuccess && (
            <div className="flex items-center gap-2 rounded-md border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{modalSuccess}</span>
            </div>
          )}

          <div className="flex justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !newComposeCheck.ok}
              onClick={async () => {
                const tplName = await promptText({
                  title: 'Save as template',
                  description: 'Save this compose setup as a custom template.',
                  input: { label: 'Template name', initial: newName.trim() ? `${newName.trim()} template` : 'Custom Stack Template' },
                  confirmLabel: 'Save template',
                  tone: 'warn',
                });
                if (!tplName) return;
                await api.saveTemplate({ name: tplName, description: 'Custom user template', composeYaml: newCompose, envTemplate: newEnv });
                const res = await api.templates();
                setTemplates(res.templates);
                setModalSuccess(`Saved custom template "${tplName}".`);
              }}
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              Save as Template
            </Button>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setNewStackOpen(false)}>
                Cancel
              </Button>
            <Button
              size="sm"
              disabled={busy || !newName.trim() || !newComposeCheck.ok}
              onClick={async () => {
                setBusy(true);
                setModalError(null);
                setModalSuccess(null);
                try {
                  const stackName = newName.trim();
                  const input = { name: stackName, composeYaml: newCompose, envText: newEnv, deploy: true };
                  let res;
                  try {
                    res = await api.createStack(input);
                  } catch (err) {
                    const confirmVolumes = await askForeignVolumes(err, `Create "${stackName}" anyway and let it use that data?`);
                    if (!confirmVolumes) return;
                    res = await api.createStack({ ...input, confirmVolumes });
                  }
                  await onRefresh();
                  const warned = res.warnings?.length ? ` ${res.warnings.join(' ')}` : '';
                  setModalSuccess(`Deployed "${stackName}" successfully!${warned} Closing...`);
                  setStatusMsg(`Created and deployed stack "${stackName}".${warned}`);
                  setTimeout(() => {
                    setNewStackOpen(false);
                    setModalSuccess(null);
                  }, 1200);
                } catch (err) {
                  setModalError(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy ? 'Deploying...' : 'Validate & Deploy Stack'}
            </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
