import { useRef, useState } from 'react';
import type { ImportPreview } from '@shared/api';
import { AGENT_SETTINGS } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { useApi } from '@/lib/machine';

/** The words Settings and Agents show beside each setting; a key this list does not know is shown as it is. */
const LABELS: Record<string, string> = {
  sablierUrl: 'Sablier address',
  rehearsalDir: 'Rehearsal folder',
  agentOnFailedUpdate: 'Send an agent after a failed update',
  briefBigUpdates: 'Brief me before big updates',
  rehearsalMaxAgeH: 'Rehearsal counts for (hours)',
  ladderStopPatterns: 'Errors that stop a retry',
  costlyRecipePolicy: 'When a recipe costs something',
  backupBackend: 'Backup format',
  defaultRetentionCount: 'Keep last N backups',
  restoreTimeoutMin: 'Restore time limit (minutes)',
  backupMountMaxGb: 'Largest folder to back up (GB)',
  proveBackups: 'Try out every backup',
  restoreAllowedReaders: 'Allowed read-only readers',
  trustedWriters: 'Trusted writers',
  resticRepo: 'Restic repo path',
  wudApiUrl: 'WUD REST API URL',
  discordWebhookUrl: 'Discord webhook URL',
  genericWebhookUrl: 'Generic webhook URL',
  discordWebhookStatus: 'Discord alert test result',
  genericWebhookStatus: 'Generic alert test result',
  ntfyUrl: 'ntfy topic URL',
  ntfyToken: 'ntfy access token',
  ntfyStatus: 'ntfy alert test result',
  gotifyUrl: 'Gotify server URL',
  gotifyToken: 'Gotify app token',
  gotifyStatus: 'Gotify alert test result',
  appriseUrl: 'Apprise API URL',
  appriseStatus: 'Apprise alert test result',
  heartbeatUrl: 'Heartbeat URL',
  weeklyDigest: 'Weekly summary',
  digestSentAt: 'Weekly summary last sent',
  heartbeatStatus: 'Heartbeat test result',
  watcherKind: 'Watcher',
  watcherWebhookSecret: 'Webhook secret',
  webhookSecretInQuery: 'Accept the secret in the URL',
  theme: 'Theme',
  operatorApiEnabled: 'Operator API',
  labelRules: 'Docker label detection rules',
  systemPrompt: 'Agent system prompt',
  providerChain: 'Provider failover chain',
  apiTiers: 'What each level may do (L0 to L3)',
  maxAttemptsPer24h: 'Max attempts / 24h',
  maxTurnsPerAttempt: 'Max turns / run',
  sandboxDriver: 'Sandbox driver',
  trustProxyHeader: 'Trusted proxy header',
};

const isAgents = (key: string): boolean => AGENT_SETTINGS.some((k) => k === key);

const short = (v: unknown): string => {
  const t = v === undefined ? 'not set' : typeof v === 'string' ? v : JSON.stringify(v);
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
};

/** X13: pick an exported config file; the server says what it would change; nothing is written until Apply. */
export function ImportConfig() {
  const api = useApi();
  const input = useRef<HTMLInputElement>(null);
  const [doc, setDoc] = useState<unknown>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function pick(file: File | undefined) {
    if (!file) return;
    setPreview(null);
    setProblem(null);
    setDoc(null);
    setOpen(true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setProblem(`${file.name} cannot be imported: it is not a JSON file. Choose a file made by Export JSON Config.`);
      return;
    }
    try {
      setPreview(await api.previewImport(parsed));
      setDoc(parsed);
    } catch (err) {
      setProblem(`${file.name} cannot be imported: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function apply() {
    setBusy(true);
    try {
      await api.importConfig(doc);
      window.location.reload(); // every view reads the new settings and stacks from the server
    } catch (err) {
      setProblem(`Nothing was imported: ${err instanceof Error ? err.message : String(err)}`);
      setPreview(null);
      setBusy(false);
    }
  }

  const agents = preview?.droppedSettings.filter(isAgents) ?? [];
  const unknown = preview?.droppedSettings.filter((k) => !isAgents(k)) ?? [];
  const nothing = preview && preview.settings.length === 0 && preview.stacks.length === 0;
  return (
    <>
      <input ref={input} type="file" accept="application/json,.json" aria-label="Config file to import" className="sr-only" tabIndex={-1} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
      <Button variant="outline" size="sm" onClick={() => input.current?.click()}>
        Import JSON Config
      </Button>
      <Dialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
        <DialogContent className="max-w-lg" title="Import preview" description="This is what the file would change. Nothing is written until you press Apply import.">
          <div className="space-y-3 text-sm">
            {!preview && !problem && <p>Checking the file…</p>}
            {problem && (
              <p role="alert" className="text-danger">
                {problem}
              </p>
            )}
            {nothing && <p>Nothing would change: the file matches the current settings and stacks.</p>}
            {preview && !nothing && (
              <div className="max-h-[50vh] space-y-3 overflow-auto" tabIndex={0} aria-label="Changes the import would make">
                {preview.settings.length > 0 && (
                  <section>
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Settings ({preview.settings.length})</h3>
                    <ul className="mt-1 space-y-1">
                      {preview.settings.map((c) => (
                        <li key={c.key} className="break-words">
                          <strong>{LABELS[c.key] ?? c.key}</strong>: {c.secret ? 'changes (the value is not shown)' : `${short(c.from)} → ${short(c.to)}`}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {preview.stacks.length > 0 && (
                  <section>
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Stacks ({preview.stacks.length})</h3>
                    <ul className="mt-1 space-y-1">
                      {preview.stacks.map((s) => (
                        <li key={s.name} className="break-words">
                          <strong>{s.name}</strong>
                          {s.isNew ? ' (new)' : ''}
                          {s.fields.length > 0 && (
                            <ul className="ml-4 list-disc">
                              {s.fields.map((f) => (
                                <li key={f.field}>
                                  <code>{f.field}</code>: {short(f.from)} → {short(f.to)}
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </div>
            )}
            {preview && preview.keptProtected.length > 0 && (
              <p className="text-xs text-muted-foreground">Protected stacks keep their guarded settings, as always: {preview.keptProtected.join(', ')}.</p>
            )}
            {agents.length > 0 && (
              <p className="text-xs text-muted-foreground">Left out, agents do not run on this machine yet: {agents.map((k) => LABELS[k] ?? k).join(', ')}.</p>
            )}
            {unknown.length > 0 && (
              <p className="text-xs text-muted-foreground">Left out, this version does not know them: {unknown.join(', ')}.</p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>
                Cancel
              </Button>
              {preview && !nothing && (
                <Button type="button" onClick={() => void apply()} disabled={busy}>
                  {busy ? 'Applying…' : 'Apply import'}
                </Button>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
