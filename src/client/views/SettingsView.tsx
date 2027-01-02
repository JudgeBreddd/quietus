import { useEffect, useState } from 'react';
import type { BackupBackend, DetectedWatcher, LabelRule, OperatorApiKeyRecord, OperatorApiScope, QuietusSettings, SettingsPatch, ThemeId, WatcherKind } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTip } from '@/components/info-tip';
import { confirmActing, SetupCheckList } from '@/components/setup-check';
import { Input, Switch, Textarea } from '@/components/inputs';
import { confirmAction } from '@/lib/confirm';
import { apiRoot } from '@/lib/api';
import { useAgents, useApi, useMachine } from '@/lib/machine';
import { AddMachine } from '@/views/MachineForms';
import { SavedTick, useSaved } from '@/lib/saved';
import { AlertSettings } from './AlertSettings';
import { PhoneAlerts } from './PhoneAlerts';
import { ImportConfig } from './ImportConfig';
import { parseStopPatterns } from '@/lib/rehearsal';
import { copyText, formatRelative } from '@/lib/utils';

const THEMES: Array<{ id: ThemeId; label: string; desc: string }> = [
  { id: 'sisyphus', label: 'Sisyphus (Default)', desc: 'Full black and starlight blue on Solid Glass (DUWOP)' },
  { id: 'obsidian', label: 'Obsidian', desc: 'Deep obsidian dark with soft violet accent' },
  { id: 'duskwood', label: 'Duskwood (DUWOP)', desc: 'Gold on deep ink (DUWOP house look)' },
  { id: 'midnight', label: 'Midnight (DUWOP)', desc: 'Deep indigo dark with electric blue glow' },
  { id: 'forest', label: 'Forest (DUWOP)', desc: 'Deep pine dark with emerald glow' },
  { id: 'daylight', label: 'Daylight (DUWOP)', desc: 'Warm paper light with deep amber accent' },
];

export function SettingsView(props: {
  settings: QuietusSettings;
  onSave: (patch: SettingsPatch) => Promise<void>;
}) {
  const api = useApi();
  // What only makes sense here: the page's own look, this browser's alerts, keys and webhooks (a helper opens no port).
  const machine = useMachine();
  const agents = useAgents();
  const { settings } = props;
  const { save: onSave, state: saved } = useSaved(props.onSave, settings);
  const [stopText, setStopText] = useState(() => (settings.ladderStopPatterns ?? []).join('\n'));
  const stopParsed = parseStopPatterns(stopText);
  const policy = settings.costlyRecipePolicy ?? 'wait';
  const [detected, setDetected] = useState<DetectedWatcher[]>([]);
  const [wudSyncMsg, setWudSyncMsg] = useState<string | null>(null);
  const [apiKeys, setApiKeys] = useState<OperatorApiKeyRecord[]>([]);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyScope, setNewKeyScope] = useState<OperatorApiScope>('tags-and-tiers');
  const [newKeyEnv, setNewKeyEnv] = useState(false);
  const [createdRawKey, setCreatedRawKey] = useState<string | null>(null);
  const [newWriter, setNewWriter] = useState('');
  const [newTarget, setNewTarget] = useState('');
  const [newRuleKey, setNewRuleKey] = useState('');
  const [newRuleVal, setNewRuleVal] = useState('');
  const [newRuleBadge, setNewRuleBadge] = useState('');
  const [urlSecretRefusedAt, setUrlSecretRefusedAt] = useState<string | null>(null);

  useEffect(() => {
    if (machine) return;
    void api.detectedWatchers().then((res) => setDetected(res.detected)).catch(() => undefined);
    void api.operatorKeys().then((res) => setApiKeys(res.keys)).catch(() => undefined);
    void api.urlSecretRefused().then((res) => setUrlSecretRefusedAt(res.at)).catch(() => undefined);
  }, []);

  // R21: the secret travels in a header; the URL carries it only while the "secret in the URL" fallback is on.
  const webhookUrl = `${window.location.origin}/api/webhooks/watcher/${settings.watcherKind}${settings.webhookSecretInQuery ? `?secret=${settings.watcherWebhookSecret}` : ''}`;
  const secret = settings.watcherWebhookSecret;
  // WUD's HTTP trigger sends the secret as a Bearer token; DIUN's webhook sends it as a header.
  const wudSnippet = `WUD_TRIGGER_HTTP_QUIETUS_URL: "${webhookUrl}"\nWUD_TRIGGER_HTTP_QUIETUS_METHOD: "POST"\nWUD_TRIGGER_HTTP_QUIETUS_AUTH_TYPE: "BEARER"\nWUD_TRIGGER_HTTP_QUIETUS_AUTH_BEARER: "${secret}"`;
  const diunSnippet = `notif:\n  webhook:\n    endpoint: "${webhookUrl}"\n    method: POST\n    headers:\n      Content-Type: application/json\n      X-Quietus-Secret: "${secret}"`;

  // X13: the secret stays masked on screen (the snippets and the URL too) until Reveal; Copy always copies the real text.
  const [revealed, setRevealed] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const revokedCount = apiKeys.filter((k) => k.revokedAt).length;
  const shown = (text: string) => (revealed || !secret ? text : text.replaceAll(secret, '••••••••'));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="text-sm text-muted-foreground">{machine ? `How Quietus works on ${machine.name}.` : 'Watchers, backups, alert webhooks, DUWOP themes, and login options.'}</p>
      </div>

      {/* U02 */}
      <Card data-testid="settings-watch-only">
        <CardHeader>
          <CardTitle>Watch-only</CardTitle>
          <CardDescription>
            While on, Quietus updates, repairs and backs up nothing by itself. It writes what it would have done to the work log. Your own clicks still work.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center gap-3">
            <Switch
              aria-label="Watch-only"
              checked={settings.watchOnly}
              onCheckedChange={(checked) => void (async () => {
                if (checked || (await confirmActing())) await onSave({ watchOnly: checked });
              })()}
            />
            <span className="text-xs font-medium">{settings.watchOnly ? 'On' : 'Off: Quietus acts by itself'}</span>
            <SavedTick state={saved} field="watchOnly" />
          </div>
          <SetupCheckList heading="h2" />
        </CardContent>
      </Card>

      {/* Pluggable Watcher */}
      {!machine && (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>Pluggable Watcher (Detect-Only)</CardTitle>
            <InfoTip text="Quietus does not install WUD or DIUN for you. Pick whichever one you already run and paste the URL below into its webhook config." />
          </div>
          <CardDescription>
            This URL is auto-generated for you. Point your existing WUD, DIUN, or custom script at it so Quietus knows when new images drop.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* Auto-detected watchers on this Docker host */}
          <div className="rounded-md border border-border bg-background/60 p-3 text-xs">
            <div className="mb-1.5 font-medium">Auto-Detected on This Host</div>
            {detected.length === 0 ? (
              <p className="text-muted-foreground">
                No WUD or DIUN container detected on this Docker host yet. Run WUD (recommended) or DIUN alongside Quietus and point its webhook here.
              </p>
            ) : (
              <div className="space-y-2">
                {detected.map((d) => (
                  <div key={d.containerName} className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <Badge variant={d.kind === 'watchtower' ? 'warning' : 'success'} className="mr-2 uppercase">
                        {d.kind}
                      </Badge>
                      <span className="font-medium">{d.containerName}</span>
                      <span className="ml-2 text-muted-foreground">({d.image} · {d.state})</span>
                    </div>
                    {d.kind !== 'watchtower' ? (
                      (() => {
                        const watcherKind: WatcherKind = d.kind;
                        return (
                          <Button
                            size="sm"
                            variant={settings.watcherKind === watcherKind ? 'default' : 'secondary'}
                            onClick={() => void onSave({ watcherKind })}
                          >
                            {settings.watcherKind === watcherKind ? `Using ${watcherKind.toUpperCase()}` : `Use ${watcherKind.toUpperCase()}`}
                          </Button>
                        );
                      })()
                    ) : (
                      <span className="text-warn">Heads up: avoid giving the same stack both Watchtower & Quietus auto-update.</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {(['wud', 'diun', 'custom'] as WatcherKind[]).map((k) => (
              <Button
                key={k}
                size="sm"
                variant={settings.watcherKind === k ? 'default' : 'outline'}
                onClick={() => void onSave({ watcherKind: k })}
              >
                {k.toUpperCase()}
              </Button>
            ))}
            <SavedTick state={saved} field="watcherKind" />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Webhook URL for {settings.watcherKind.toUpperCase()} (used inside the snippet below)
            </label>
            <div className="flex gap-2">
              <Input readOnly aria-label="Webhook URL" value={shown(webhookUrl)} />
              <Button size="sm" variant="outline" onClick={() => void copyText(webhookUrl)}>
                Copy
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Secret: send it in the <code>X-Quietus-Secret</code> header (or as <code>Authorization: Bearer</code>)
            </label>
            <div className="flex gap-2">
              <Input readOnly aria-label="Webhook secret" type={revealed ? 'text' : 'password'} value={secret} className="font-mono" />
              <Button size="sm" variant="outline" onClick={() => setRevealed((r) => !r)}>
                {revealed ? 'Hide secret' : 'Reveal secret'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void copyText(secret)}>
                Copy secret
              </Button>
            </div>
          </div>
          <div className="flex items-start justify-between gap-3 rounded-md border border-border p-3">
            <div className="space-y-0.5">
              <div className="text-xs font-medium">Accept the secret in the URL</div>
              <p className="text-xs text-muted-foreground">
                Off by default. Only for a watcher that cannot send headers: a URL secret ends up in proxy and access logs. While on, the URL above
                carries <code>?secret=</code>.
              </p>
            </div>
            <Switch
              aria-label="Accept the secret in the URL"
              checked={settings.webhookSecretInQuery}
              onCheckedChange={(checked) => void onSave({ webhookSecretInQuery: checked })}
            />
            <SavedTick state={saved} field="webhookSecretInQuery" />
          </div>
          {urlSecretRefusedAt && !settings.webhookSecretInQuery && (
            <p className="rounded-md border border-warn/40 bg-warn/10 p-3 text-xs text-warn" data-testid="url-secret-refused">
              A watcher sent the right secret in the URL at {new Date(urlSecretRefusedAt).toLocaleString()} and was refused, because the URL secret is
              off. Send it in the <code>X-Quietus-Secret</code> header (or <code>Authorization: Bearer</code>), or turn on "Accept the secret in the
              URL" above.
            </p>
          )}
          {settings.watcherKind === 'wud' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-foreground">
                    Paste this into WUD's <code>docker-compose.yml</code> under <code>environment:</code>
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyText(wudSnippet)}
                  >
                    Copy Compose Snippet
                  </Button>
                </div>
                <pre tabIndex={0} aria-label="WUD compose snippet" className="overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs text-muted-foreground">{shown(wudSnippet)}</pre>
                <p className="text-[0.75rem] text-muted-foreground">
                  Using a <code>.env</code> file instead? Use <code>=</code> with no quotes (<code>WUD_TRIGGER_HTTP_QUIETUS_URL=...</code>).
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1 space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">WUD REST API URL (optional: lets Quietus pull all outdated tags immediately)</label>
                  <Input
                    aria-label="WUD REST API URL"
                    defaultValue={settings.wudApiUrl}
                    placeholder="http://192.168.1.50:3012 (or http://user:pass@host:3012 if auth is on)"
                    onBlur={(e) => void onSave({ wudApiUrl: e.target.value.trim() })}
                  />
                  <SavedTick state={saved} field="wudApiUrl" />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    setWudSyncMsg(null);
                    try {
                      const res = await api.syncWudApi();
                      setWudSyncMsg(`Pulled ${res.found} update(s) from WUD (${res.matched} matched stacks).`);
                    } catch (err) {
                      setWudSyncMsg(err instanceof Error ? err.message : String(err));
                    }
                  }}
                >
                  Pull from WUD Now
                </Button>
              </div>
              {wudSyncMsg && <p className="text-xs text-primary">{wudSyncMsg}</p>}
            </div>
          )}
          {settings.watcherKind === 'diun' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-foreground">
                  Paste this into DIUN's <code>diun.yml</code> config file
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void copyText(diunSnippet)}
                >
                  Copy DIUN Snippet
                </Button>
              </div>
              <pre tabIndex={0} aria-label="DIUN compose snippet" className="overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-xs text-muted-foreground">{shown(diunSnippet)}</pre>
            </div>
          )}
        </CardContent>
      </Card>
      )}

      {/* C04: rehearsed updates */}
      <Card data-testid="settings-rehearsal">
        <CardHeader>
          <CardTitle>Rehearsed updates</CardTitle>
          <CardDescription>
            Before an update replays a recipe on live, a rehearsal of exactly that update must have passed on a copy of the stack. These settings decide how old
            that rehearsal may be, which errors stop a retry, and what happens when a recipe costs something.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="max-w-md space-y-1">
            <label htmlFor="rehearsal-dir" className="text-xs font-medium">
              Rehearsal folder (empty = rehearsals are off)
            </label>
            <Input
              id="rehearsal-dir"
              className="font-mono text-xs"
              defaultValue={settings.rehearsalDir ?? ''}
              placeholder="/srv/quietus-rehearsal"
              onBlur={(e) => void onSave({ rehearsalDir: e.target.value.trim() })}
            />
            <SavedTick state={saved} field="rehearsalDir" />
            <p className="text-[0.75rem] text-muted-foreground">
              Copies are made here and removed afterwards. Use an empty folder on a disk with room, and mount it into the Quietus container at the same path:{' '}
              <code className="break-all">- /srv/quietus-rehearsal:/srv/quietus-rehearsal</code>
            </p>
          </div>
          <div className="max-w-xs space-y-1">
            <label htmlFor="rehearsal-max-age" className="text-xs font-medium">
              Rehearsal counts for (hours)
            </label>
            <Input
              id="rehearsal-max-age"
              type="number"
              min={1}
              step="any"
              defaultValue={settings.rehearsalMaxAgeH ?? 24}
              onBlur={(e) => {
                const h = Number(e.target.value);
                void onSave({ rehearsalMaxAgeH: Number.isFinite(h) && h > 0 ? h : 24 });
              }}
            />
            <SavedTick state={saved} field="rehearsalMaxAgeH" />
            <p className="text-[0.75rem] text-muted-foreground">An older rehearsal no longer counts: the update waits until the recipe is rehearsed again.</p>
          </div>
          <div className="space-y-1">
            <label htmlFor="ladder-stop-patterns" className="text-xs font-medium">
              Errors that stop a retry (one per line)
            </label>
            <Textarea
              id="ladder-stop-patterns"
              rows={4}
              className="font-mono text-xs"
              value={stopText}
              onChange={(e) => setStopText(e.target.value)}
              onBlur={() => void onSave({ ladderStopPatterns: stopParsed.patterns })}
            />
            <SavedTick state={saved} field="ladderStopPatterns" />
            <p className="text-[0.75rem] text-muted-foreground">
              When a failed update's log matches one of these, Quietus does not try again: it puts the old version back and alerts you. Case does not matter;
              each line is a regular expression.
            </p>
            {stopParsed.bad.length > 0 && (
              <p className="text-[0.75rem] text-warn" data-testid="stop-patterns-bad">
                Not a valid pattern, so it is ignored: {stopParsed.bad.join(', ')}
              </p>
            )}
          </div>
          <fieldset className="space-y-2" data-testid="costly-recipe-policy">
            <legend className="mb-1 text-xs font-medium">When a recipe costs something</legend>
            {(
              [
                ['wait', 'Wait', 'the update waits for you and lists what will be lost'],
                ['warn', 'Warn', 'the update runs and the alert lists what was lost'],
              ] as const
            ).map(([value, label, text]) => (
              <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 text-sm has-[:checked]:border-primary">
                <input
                  type="radio"
                  name="costly-recipe-policy"
                  value={value}
                  checked={policy === value}
                  onChange={() => void onSave({ costlyRecipePolicy: value })}
                  className="mt-1"
                />
                <span>
                  <span className="font-medium">{label}:</span> {text}
                </span>
              </label>
            ))}
            <SavedTick state={saved} field="costlyRecipePolicy" />
            <p className="text-[0.75rem] text-muted-foreground">Protected stacks always wait.</p>
          </fieldset>
          {agents && (
          <div className="flex items-start justify-between gap-3 rounded-md border border-border p-3">
            <div className="space-y-0.5">
              <div className="text-xs font-medium">Brief me before big updates</div>
              <p className="text-xs text-muted-foreground">
                When a new major version waits, an AI agent reads its release notes and open bug reports and says go, wait or move, and why. At most three a day; each
                uses some of your AI plan. It is advice. It holds nothing back, except when it says that the app's data has to be moved first.
              </p>
            </div>
            <Switch aria-label="Brief me before big updates" checked={settings.briefBigUpdates === true} onCheckedChange={(checked) => void onSave({ briefBigUpdates: checked })} />
            <SavedTick state={saved} field="briefBigUpdates" />
          </div>
          )}
        </CardContent>
      </Card>

      {/* Backup Backend */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>Backups & Retention</CardTitle>
            <InfoTip text="Both options save inside whatever host folder you mounted to /backups in docker-compose." />
          </div>
          <CardDescription>
            <strong>Plain zstd dumps:</strong> saves one compressed <code>.sql.zst</code> / <code>.tar.zst</code> file per backup inside <code>/backups/&lt;stack&gt;/</code>.{' '}
            <strong>Restic snapshots:</strong> deduplicated, compressed, encrypted snapshots stored in your Restic repo inside <code>/backups/restic</code> (saved on your mounted <code>/backups</code> volume).
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <label className="text-xs font-medium">Backup Format</label>
            <div className="flex gap-2">
              {(['zstd', 'restic'] as BackupBackend[]).map((b) => (
                <Button
                  key={b}
                  size="sm"
                  variant={settings.backupBackend === b ? 'default' : 'outline'}
                  onClick={() => void onSave({ backupBackend: b })}
                >
                  {b === 'zstd' ? 'Plain zstd dumps' : 'Restic snapshots'}
                </Button>
              ))}
            </div>
            <SavedTick state={saved} field="backupBackend" />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Keep Last N Backups</label>
            <Input
              aria-label="Keep last N backups"
              type="number"
              min={1}
              max={30}
              defaultValue={settings.defaultRetentionCount}
              onBlur={(e) => void onSave({ defaultRetentionCount: Number(e.target.value) || 3 })}
            />
            <SavedTick state={saved} field="defaultRetentionCount" />
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Restore Time Limit (minutes)
              <InfoTip text="A restore that takes longer is stopped and its stack put on hold, so a stuck restore never blocks the stack forever." />
            </label>
            <Input
              aria-label="Restore time limit (minutes)"
              type="number"
              min={1}
              max={1440}
              defaultValue={settings.restoreTimeoutMin}
              onBlur={(e) => void onSave({ restoreTimeoutMin: Number(e.target.value) || 120 })}
            />
            <SavedTick state={saved} field="restoreTimeoutMin" />
          </div>
          <div className="space-y-1">
            <label htmlFor="backup-mount-max-gb" className="text-xs font-medium">
              Largest folder to back up (GB)
            </label>
            <Input
              id="backup-mount-max-gb"
              type="number"
              min={0}
              step="any"
              defaultValue={settings.backupMountMaxGb ?? 20}
              // Not `|| 20`: 0 is a real answer (no limit). An empty box puts the default back.
              onBlur={(e) => void onSave({ backupMountMaxGb: e.target.value.trim() === '' ? 20 : Math.max(0, Number(e.target.value)) })}
            />
            <SavedTick state={saved} field="backupMountMaxGb" />
            <p className="text-[0.75rem] text-muted-foreground">A bigger folder stops the backup unless the stack is tagged backup:skip=&lt;path&gt;. 0 = no limit.</p>
          </div>
          <div className="flex items-start justify-between gap-3 rounded-md border border-border p-3 sm:col-span-3">
            <div className="space-y-0.5">
              <div className="text-xs font-medium">Try out every backup</div>
              <p className="text-xs text-muted-foreground">
                Restores each new backup in a throwaway copy, and the newest one of every stack again once a week. A backup that does not restore is
                not kept, and the update waiting for it does not start.
              </p>
            </div>
            <Switch aria-label="Try out every backup" checked={settings.proveBackups !== false} onCheckedChange={(checked) => void onSave({ proveBackups: checked })} />
            <SavedTick state={saved} field="proveBackups" />
          </div>
          <div className="space-y-1">
            <label htmlFor="restore-allowed-readers" className="flex items-center gap-1 text-xs font-medium">
              Allowed read-only readers
              <InfoTip text="Containers that may keep running while a folder restore empties and refills a folder, because they only read all of / or Docker's data folder (monitors such as cAdvisor or node-exporter). Any other container that can see the folder stops the restore." />
            </label>
            <Input
              id="restore-allowed-readers"
              placeholder="none: comma-separated container names"
              defaultValue={(settings.restoreAllowedReaders ?? []).join(', ')}
              onBlur={(e) =>
                void onSave({
                  restoreAllowedReaders: e.target.value
                    .split(',')
                    .map((n) => n.trim())
                    .filter(Boolean),
                })
              }
            />
            <SavedTick state={saved} field="restoreAllowedReaders" />
            <p className="text-xs text-muted-foreground">Left running during a restore; they may see the folder half restored.</p>
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Restic Repo Path (inside container)
              <InfoTip text="Keep this under /backups so it lands on your mounted RAID/backup drive." />
            </label>
            <Input
              aria-label="Restic repo path"
              defaultValue={settings.resticRepo}
              onBlur={(e) => void onSave({ resticRepo: e.target.value.trim() })}
            />
            <SavedTick state={saved} field="resticRepo" />
          </div>
        </CardContent>
      </Card>

      <AlertSettings settings={settings} onSave={onSave} saved={saved} />
      {!machine && <PhoneAlerts />}

      {/* Real DUWOP Theme Picker */}
      {!machine && (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>Theme (Obsidian + DUWOP Pack)</CardTitle>
            <InfoTip text="Obsidian is Quietus's default; Duskwood, Midnight, Forest, and Daylight come directly from your DUWOP theme pack." />
          </div>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => void onSave({ theme: t.id })}
              className={`rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                settings.theme === t.id ? 'border-primary bg-primary/10' : 'border-border hover:bg-accent'
              }`}
            >
              <div className="text-sm font-medium">{t.label}</div>
              <div className="mt-1 text-xs text-muted-foreground">{t.desc}</div>
            </button>
          ))}
          <div className="sm:col-span-2 lg:col-span-5">
            <SavedTick state={saved} field="theme" />
          </div>
        </CardContent>
      </Card>
      )}

      {/* External Operator API (for normal agents & scripts) */}
      {!machine && (
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-1.5">
                <CardTitle>External Operator API (/api/v1/*)</CardTitle>
                <InfoTip text="Off by default. Turn on to give your own agents or scripts scoped API keys for tagging stacks, running lifecycle ops, or deploying templates." />
              </div>
              <CardDescription>Separate from the sandboxed healer API. Keys are hashed (SHA-256) and revocable anytime.</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{settings.operatorApiEnabled ? 'Enabled' : 'Disabled'}</span>
              <Switch
                aria-label="Operator API"
                checked={settings.operatorApiEnabled}
                onCheckedChange={(checked) => void onSave({ operatorApiEnabled: checked })}
              />
              <SavedTick state={saved} field="operatorApiEnabled" />
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 md:grid-cols-12 md:items-end">
            <div className="space-y-1 md:col-span-4">
              <label className="text-xs font-medium">Key Name</label>
              <Input aria-label="Key name" value={newKeyName} onChange={(e) => setNewKeyName(e.target.value)} placeholder="e.g. my-assistant" />
            </div>
            <div className="space-y-1 md:col-span-5">
              <label className="text-xs font-medium">Scope</label>
              <div className="flex flex-wrap gap-1">
                {(['read', 'tags-and-tiers', 'lifecycle-ops', 'full-access'] as OperatorApiScope[]).map((sc) => (
                  <Button key={sc} size="sm" variant={newKeyScope === sc ? 'default' : 'outline'} onClick={() => setNewKeyScope(sc)}>
                    {sc}
                  </Button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 md:col-span-3">
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={newKeyEnv} onChange={(e) => setNewKeyEnv(e.target.checked)} />
                Allow .env
              </label>
              <Button
                size="sm"
                disabled={!newKeyName.trim()}
                onClick={async () => {
                  const res = await api.createOperatorKey({ name: newKeyName.trim(), scope: newKeyScope, allowEnvAccess: newKeyEnv });
                  setCreatedRawKey(res.rawKey);
                  setNewKeyName('');
                  const list = await api.operatorKeys();
                  setApiKeys(list.keys);
                }}
              >
                Create Key
              </Button>
            </div>
          </div>

          {createdRawKey && (
            <div className="rounded-md border border-ok/40 bg-ok/10 p-3 text-xs">
              <div className="font-medium text-ok">Copy this API key now (it will not be shown again):</div>
              <code className="mt-1 block break-all font-mono text-foreground">{createdRawKey}</code>
            </div>
          )}

          {!settings.operatorApiEnabled && (
            <p className="rounded-md border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
              Turn on the Operator API (the switch at the top right of this card) first. A key made now is saved, but every request with it is refused until the API is on.
            </p>
          )}

          {revokedCount > 0 && (
            <Button size="sm" variant="outline" aria-expanded={showRevoked} onClick={() => setShowRevoked((v) => !v)}>
              {showRevoked ? 'Hide revoked keys' : `Show revoked (${revokedCount})`}
            </Button>
          )}
          {apiKeys.length > 0 && (
            <div className="space-y-1.5">
              {apiKeys.filter((k) => showRevoked || !k.revokedAt).map((k) => (
                <div key={k.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{k.name}</span>
                    <code className="text-muted-foreground">{k.prefix}…</code>
                    <Badge variant="outline">{k.scope}</Badge>
                    {k.allowEnvAccess && <Badge variant="warning">.env</Badge>}
                    {k.revokedAt && <Badge variant="destructive">revoked</Badge>}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[0.75rem] text-muted-foreground">
                      {k.lastUsedAt ? `Used ${formatRelative(k.lastUsedAt)}` : 'Never used'}
                    </span>
                    {!k.revokedAt && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          const yes = await confirmAction({
                            title: `Revoke key "${k.name}"?`,
                            description: 'Anything using this key stops working at once. A revoked key cannot be turned back on.',
                            confirmLabel: 'Revoke key',
                          });
                          if (!yes) return;
                          await api.revokeOperatorKey(k.id);
                          const list = await api.operatorKeys();
                          setApiKeys(list.keys);
                        }}
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      )}

      {/* R34: Trusted writers */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            Trusted Writers
            <InfoTip text="For a setup you made on purpose, such as a stack manager that needs your stacks folder. Every other stack that would mount protected data writable is still refused. Each allowed start is written in the work log." />
          </CardTitle>
          <CardDescription>
            Stacks that may write to a protected stack&apos;s data. {(settings.trustedWriters ?? []).length ? '' : 'None: every such start is refused.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {(settings.trustedWriters ?? []).length > 0 && (
            <ul className="space-y-1.5" aria-label="Trusted writers">
              {(settings.trustedWriters ?? []).map((w) => (
                <li key={`${w.writer} ${w.target}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
                  <span className="min-w-0 break-all">
                    <strong>{w.writer}</strong> may write to <strong>{w.target}</strong>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove ${w.writer} as a writer of ${w.target}`}
                    onClick={() => void onSave({ trustedWriters: (settings.trustedWriters ?? []).filter((o) => o !== w) })}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-2 sm:grid-cols-3">
            <Input aria-label="Stack that may write" value={newWriter} onChange={(e) => setNewWriter(e.target.value)} placeholder="Stack that may write" />
            <Input aria-label="Protected stack or folder" value={newTarget} onChange={(e) => setNewTarget(e.target.value)} placeholder="Protected stack, or /a/folder" />
            <Button
              size="sm"
              disabled={!newWriter.trim() || !newTarget.trim()}
              onClick={async () => {
                const pair = { writer: newWriter.trim(), target: newTarget.trim().replace(/(.)\/+$/, '$1') };
                const rest = (settings.trustedWriters ?? []).filter((w) => w.writer !== pair.writer || w.target !== pair.target);
                if (await onSave({ trustedWriters: [...rest, pair] })) return; // not saved: keep what was typed
                setNewWriter('');
                setNewTarget('');
              }}
            >
              Add Writer
            </Button>
          </div>
          <SavedTick state={saved} field="trustedWriters" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Sablier</CardTitle>
          <CardDescription>
            Sablier puts apps to sleep when nobody uses them. Quietus wakes a sleeping app to update it and then lets it sleep again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-w-md space-y-1">
            <label htmlFor="sablier-url" className="text-xs font-medium">
              Sablier address (empty = Quietus starts and stops sleeping apps itself)
            </label>
            <Input
              id="sablier-url"
              className="font-mono text-xs"
              defaultValue={settings.sablierUrl ?? ''}
              placeholder="http://sablier:10000"
              onBlur={(e) => void onSave({ sablierUrl: e.target.value.trim() })}
            />
            <SavedTick state={saved} field="sablierUrl" />
            <p className="text-[0.75rem] text-muted-foreground">
              With it, the containers of one app always sleep and wake together. Quietus must be able to reach this address; it is tried when you save.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Auto-Detected Docker Label Rules */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            Docker Label Detection Rules
            <InfoTip text="Automatically badges stack cards whenever any container in that stack has a matching Docker label (like sablier.enable=true or diun.enable=true)." />
          </CardTitle>
          <CardDescription>
            Quietus reads container labels on every 30s Docker sync and badges matching stacks automatically.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            {(settings.labelRules ?? []).map((rule) => (
              <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="border-info/40 bg-info/10 text-info">
                    {rule.badge}
                  </Badge>
                  <code className="text-muted-foreground">
                    {rule.labelKey}
                    {rule.matchValue ? `=${rule.matchValue}` : ' (any value)'}
                  </code>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const next = (settings.labelRules ?? []).filter((r) => r.id !== rule.id);
                    void onSave({ labelRules: next });
                  }}
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
          <div className="grid gap-2 sm:grid-cols-4">
            <Input
              aria-label="Label key"
              value={newRuleKey}
              onChange={(e) => setNewRuleKey(e.target.value)}
              placeholder="Label key (e.g. wud.watch)"
            />
            <Input
              aria-label="Label value"
              value={newRuleVal}
              onChange={(e) => setNewRuleVal(e.target.value)}
              placeholder="Value (optional, e.g. true)"
            />
            <Input
              aria-label="Badge text"
              value={newRuleBadge}
              onChange={(e) => setNewRuleBadge(e.target.value)}
              placeholder="Badge text (e.g. wud)"
            />
            <Button
              size="sm"
              disabled={!newRuleKey.trim() || !newRuleBadge.trim()}
              onClick={async () => {
                const nextRule: LabelRule = {
                  id: `rule-${Date.now()}`,
                  labelKey: newRuleKey.trim(),
                  matchValue: newRuleVal.trim() || undefined,
                  badge: newRuleBadge.trim().toLowerCase(),
                };
                if (await onSave({ labelRules: [...(settings.labelRules ?? []), nextRule] })) return; // not saved: keep what was typed
                setNewRuleKey('');
                setNewRuleVal('');
                setNewRuleBadge('');
              }}
            >
              Add Rule
            </Button>
          </div>
          <SavedTick state={saved} field="labelRules" />
        </CardContent>
      </Card>

      {!machine && (
      <Card data-testid="settings-machines">
        <CardHeader>
          <CardTitle>Other machines</CardTitle>
          <CardDescription>This Quietus can look after the apps on your other Linux machines too. Each runs a small helper, and you see them all here.</CardDescription>
        </CardHeader>
        <CardContent><AddMachine /></CardContent>
      </Card>
      )}

      {/* Auth & Export */}
      <Card>
        <CardHeader>
          <CardTitle>{machine ? 'Config Export' : 'Authentication & Config Export'}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end justify-between gap-4">
          {!machine && (
          <div className="w-full max-w-sm space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Trusted Proxy Header
              <InfoTip text="Set by the QUIETUS_TRUST_PROXY_HEADER environment variable, read at every start. With it set, any request carrying that header is logged in as its user, so only use it when nothing but your sign-in proxy (Authelia, Authentik, Tailscale Serve) can reach Quietus." />
            </label>
            <Input readOnly aria-readonly="true" aria-label="Trusted proxy header" value={settings.trustProxyHeader || 'Not set'} className="text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {settings.trustProxyHeader
                ? 'On. To turn it off, remove QUIETUS_TRUST_PROXY_HEADER from the container environment and restart.'
                : 'Off. To skip a second login behind a sign-in proxy, set QUIETUS_TRUST_PROXY_HEADER (like Remote-User) in the container environment and restart.'}
            </p>
          </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" nativeButton={false} render={<a href={`${apiRoot(machine?.id ?? null)}/config/export`} download="quietus-config.json" />}>
              Export JSON Config
            </Button>
            <ImportConfig />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
