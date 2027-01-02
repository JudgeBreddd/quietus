import { useState } from 'react';
import type { ApiTierPolicy, ProviderEntry, QuietusSettings, SettingsPatch } from '@shared/types';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTip } from '@/components/info-tip';
import { Input, Switch, Textarea } from '@/components/inputs';
import { confirmAction } from '@/lib/confirm';
import { SavedTick, useSaved } from '@/lib/saved';
import { DEFAULT_API_TIERS } from '@shared/api-tiers';

/** X14: what each action lets an agent do, in a sentence, for the levels table. */
const ACTION_WORDS: Record<string, string> = {
  'context.overview': 'See the list of stacks and their state',
  'context.stack': 'Read one stack in detail',
  'context.logs': 'Read container logs',
  'context.compose': 'Read compose files',
  'context.runbook': 'Read the runbook',
  'health.check': 'Read health status',
  'health.probe': 'Send an HTTP probe to a service',
  'stack.restart': 'Restart containers',
  'stack.start': 'Start a container',
  'stack.stop': 'Stop a container or the whole stack',
  'stack.update': 'Install the waiting update (backup first, rolled back if it fails)',
  'stack.backup': 'Take a backup',
  'stack.restore': 'Restore from a backup',
  'compose.edit': 'Edit compose and .env files (a .bak is kept)',
  'compose.up': 'Start a stack (compose up)',
  'compose.recreate': 'Make new containers even if nothing changed',
  'compose.pull': 'Download the images the compose file names',
  'compose.clean-orphans': 'Remove containers no longer in the compose file',
  'stack.remove': 'Remove the containers (volumes and files are kept)',
  'container.exec': 'Run an allowlisted command inside a container',
  'custom.exec': 'Run a custom command template',
};

const ALL_ACTIONS = Object.keys(ACTION_WORDS);

export function AgentsView(props: { settings: QuietusSettings; onSave: (patch: SettingsPatch) => Promise<void> }) {
  const { settings } = props;
  const { save: onSave, state: saved } = useSaved(props.onSave, settings);
  const [prompt, setPrompt] = useState(settings.systemPrompt);
  const [newCmdByTier, setNewCmdByTier] = useState<Record<string, string>>({});

  async function toggleProvider(entry: ProviderEntry) {
    const next = settings.providerChain.map((p) => (p.id === entry.id ? { ...p, enabled: !p.enabled } : p));
    await onSave({ providerChain: next });
  }

  async function updateProviderField(id: string, patch: Partial<ProviderEntry>) {
    const next = settings.providerChain.map((p) => (p.id === id ? { ...p, ...patch } : p));
    await onSave({ providerChain: next });
  }

  async function moveProvider(idx: number, by: -1 | 1) {
    const next = [...settings.providerChain];
    const [item] = next.splice(idx, 1);
    if (!item) return;
    next.splice(idx + by, 0, item);
    await onSave({ providerChain: next });
  }

  async function resetTiers() {
    const ok = await confirmAction({
      title: 'Reset the four levels to their defaults?',
      description: 'Every level goes back to what Quietus shipped with, including the allowlisted commands. Anything you added or turned on is lost.',
      confirmLabel: 'Reset levels',
      tone: 'warn',
    });
    if (ok) await onSave({ apiTiers: DEFAULT_API_TIERS });
  }

  async function toggleTierAction(tier: ApiTierPolicy, action: string) {
    const has = tier.allowedActions.includes(action);
    if (!has) {
      const ok = await confirmAction({
        title: `Let ${tier.tier} ${action}?`,
        description: `${ACTION_WORDS[action] ?? action}. Every agent and API key at ${tier.tier} will be able to do this.`,
        confirmLabel: `Allow ${action}`,
        tone: 'warn',
      });
      if (!ok) return;
    }
    const nextActions = has ? tier.allowedActions.filter((a) => a !== action) : [...tier.allowedActions, action];
    const nextTiers = settings.apiTiers.map((t) => (t.tier === tier.tier ? { ...t, allowedActions: nextActions } : t));
    await onSave({ apiTiers: nextTiers });
  }

  async function addAllowlistedCommand(tier: ApiTierPolicy) {
    const cmd = (newCmdByTier[tier.tier] ?? '').trim();
    if (!cmd) return;
    const ok = await confirmAction({
      title: `Let ${tier.tier} run "${cmd}"?`,
      description: `Every agent and API key at ${tier.tier} will be able to run this command inside a container.`,
      confirmLabel: 'Allow command',
      tone: 'warn',
    });
    if (!ok) return;
    const nextCmds = Array.from(new Set([...tier.allowlistedCommands, cmd]));
    const nextTiers = settings.apiTiers.map((t) => (t.tier === tier.tier ? { ...t, allowlistedCommands: nextCmds } : t));
    setNewCmdByTier((prev) => ({ ...prev, [tier.tier]: '' }));
    await onSave({ apiTiers: nextTiers });
  }

  async function removeAllowlistedCommand(tier: ApiTierPolicy, cmd: string) {
    const nextCmds = tier.allowlistedCommands.filter((c) => c !== cmd);
    const nextTiers = settings.apiTiers.map((t) => (t.tier === tier.tier ? { ...t, allowlistedCommands: nextCmds } : t));
    await onSave({ apiTiers: nextTiers });
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Agents & API Permissions</h1>
        <p className="text-sm text-muted-foreground">
          Choose which AI CLIs run in the sandbox, how they authenticate, and exactly what each L0–L3 permission level can do.
        </p>
      </div>

      {/* Failover chain */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>Ordered Provider Failover Chain</CardTitle>
            <InfoTip text="Quietus tries #1 first. If that provider hits a quota limit or times out, it automatically falls back to #2." />
          </div>
          <CardDescription>
            <strong>How OAuth Mount works:</strong> It does not open a browser login. Point it at the host folder where you are already logged in (e.g. <code>$HOME/.claude</code> or <code>$HOME/.codex</code>) and mount that folder into the Quietus container at the same path. Each run gets a copy of its login files, never the folder itself.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {settings.providerChain.map((p, idx) => (
            <div key={p.id} className="grid gap-3 rounded-md border border-border p-3 md:grid-cols-12 md:items-center">
              <div className="flex items-center gap-2 md:col-span-3">
                <Badge variant="outline">#{idx + 1}</Badge>
                <span className="font-medium capitalize">{p.provider}</span>
                <Switch aria-label={`Enable ${p.provider}`} checked={p.enabled}onCheckedChange={() => void toggleProvider(p)} />
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Move ${p.provider} up`}
                  title={idx === 0 ? 'Already first' : `Move ${p.provider} up`}
                  disabled={idx === 0}
                  onClick={() => void moveProvider(idx, -1)}
                >
                  ↑
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Move ${p.provider} down`}
                  title={idx === settings.providerChain.length - 1 ? 'Already last' : `Move ${p.provider} down`}
                  disabled={idx === settings.providerChain.length - 1}
                  onClick={() => void moveProvider(idx, 1)}
                >
                  ↓
                </Button>
              </div>
              <div className="md:col-span-3">
                <label className="mb-1 block text-[0.75rem] text-muted-foreground">Model</label>
                <Input
                  aria-label={`Model for ${p.provider}`}
                  defaultValue={p.model}
                  placeholder="sonnet"
                  onBlur={(e) => void updateProviderField(p.id, { model: e.target.value.trim() })}
                />
              </div>
              <div className="md:col-span-3">
                <label className="mb-1 flex items-center gap-1 text-[0.75rem] text-muted-foreground">
                  {p.authMode === 'oauth-mount' ? 'Host OAuth folder path' : 'API Key env var name'}
                  {p.authMode === 'oauth-mount' && (
                    <InfoTip text="Each job gets a copy of this login, owned by uid 1000, and the sandbox runs as uid 1000. A custom sandbox image needs its agent user at uid 1000, and Quietus must run as root or as uid 1000." />
                  )}
                </label>
                <Input
                  aria-label={`${p.authMode === 'oauth-mount' ? 'Host OAuth folder path' : 'API key env var name'} for ${p.provider}`}
                  key={`${p.id}-${p.authMode}`}
                  defaultValue={p.authPathOrEnv}
                  placeholder={p.authMode === 'oauth-mount' ? `$HOME/.${p.provider}` : 'ANTHROPIC_API_KEY'}
                  onBlur={(e) => void updateProviderField(p.id, { authPathOrEnv: e.target.value.trim() })}
                />
              </div>
              <div className="flex gap-1.5 md:col-span-3 md:pt-4">
                <Button
                  size="sm"
                  variant={p.authMode === 'api-key' ? 'default' : 'outline'}
                  onClick={() => void updateProviderField(p.id, { authMode: 'api-key' })}
                >
                  API Key
                </Button>
                <Button
                  size="sm"
                  variant={p.authMode === 'oauth-mount' ? 'default' : 'outline'}
                  onClick={() => void updateProviderField(p.id, { authMode: 'oauth-mount' })}
                >
                  OAuth Mount
                </Button>
              </div>
            </div>
          ))}
          <SavedTick state={saved} field="providerChain" />
        </CardContent>
      </Card>

      {/* Safety limits and sandbox */}
      <Card>
        <CardHeader>
          <CardTitle>Safety Limits & Sandbox</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Max Attempts / 24h
              <InfoTip text="Stops crash loops from burning tokens. After this many tries of one kind of job (health fix, major update) on one app in 24 hours, the next one waits in the queue as deferred until the window passes (a failing health check just queues no fix until then)." />
            </label>
            <Input
              type="number"
              aria-label="Max attempts per 24 hours"
              min={1}
              max={10}
              defaultValue={settings.maxAttemptsPer24h}
              onBlur={(e) => void onSave({ maxAttemptsPer24h: Number(e.target.value) || 1 })}
            />
            <SavedTick state={saved} field="maxAttemptsPer24h" />
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Max Turns / Run
              <InfoTip text="Hard stop on how many steps an agent can take on one job." />
            </label>
            <Input
              type="number"
              aria-label="Max turns per run"
              min={3}
              max={60}
              defaultValue={settings.maxTurnsPerAttempt}
              onBlur={(e) => void onSave({ maxTurnsPerAttempt: Number(e.target.value) || 20 })}
            />
            <SavedTick state={saved} field="maxTurnsPerAttempt" />
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              Sandbox Driver
              <InfoTip text="Runs each agent in a throwaway container with no host files and no docker.sock." />
            </label>
            <div className="flex gap-1.5 pt-0.5">
              <Button size="sm" variant="default">
                Sibling Container
              </Button>
              <Button size="sm" variant="outline" disabled aria-describedby="sbx-why" title="sbx is not available yet: planned for v0.2">
                sbx (v0.2)
              </Button>
            </div>
            <p id="sbx-why" className="text-xs text-muted-foreground">
              sbx is not available yet: it is planned for v0.2.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Editable system prompt */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>Editable Agent System Prompt</CardTitle>
            <InfoTip text="The standing instructions given to every agent when it starts a job." />
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea aria-label="Agent prompt" rows={8} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={() => void onSave({ systemPrompt: prompt })}>
              Save System Prompt
            </Button>
            <SavedTick state={saved} field="systemPrompt" />
          </div>
        </CardContent>
      </Card>

      {/* Editable L0-L3 API Tiers */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">What each level may do (L0–L3)</h2>
          <p className="text-xs text-muted-foreground">
            One switch per level and action. Turning one on asks first, because every agent and API key at that level gains it. Turning one off does not ask.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => void resetTiers()}>
          Reset to defaults
        </Button>
      </div>
      <SavedTick state={saved} field="apiTiers" />
      <div className="overflow-x-auto rounded-md border border-border" role="region" aria-label="Levels table, scrolls sideways" tabIndex={0}>
        <table className="w-full text-sm" aria-label="What each level may do">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th scope="col" className="px-2 py-2 font-medium sm:px-3">Action</th>
              {settings.apiTiers.map((t) => (
                <th key={t.tier} scope="col" className="px-1 py-2 text-center font-medium sm:px-3" title={t.description}>
                  {t.tier}{' '}
                  <span className="sr-only text-[0.7rem] font-normal sm:not-sr-only sm:block">{t.label.replace(/^L\d\s*/, '')}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ALL_ACTIONS.map((action) => (
              <tr key={action} className="border-b border-border last:border-0">
                <th scope="row" className="px-2 py-2 text-left font-normal sm:px-3" title={ACTION_WORDS[action]}>
                  <code className="break-all text-xs">{action}</code>
                  <span className="sr-only text-xs text-muted-foreground sm:not-sr-only sm:block">{ACTION_WORDS[action]}</span>
                </th>
                {settings.apiTiers.map((t) => (
                  <td key={t.tier} className="px-1 py-2 text-center sm:px-3">
                    <Switch
                      aria-label={`${t.tier} may ${action}`}
                      checked={t.allowedActions.includes(action)}
                      onCheckedChange={() => void toggleTierAction(t, action)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {settings.apiTiers.map((t) => (
          <li key={t.tier}>
            <strong>{t.tier}</strong>: {t.description}
          </li>
        ))}
      </ul>
      <div className="grid gap-4 lg:grid-cols-2">
        {settings.apiTiers.filter((t) => t.tier === 'L2' || t.tier === 'L3').map((t) => (
          <Card key={t.tier}>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Allowlisted commands</CardTitle>
                <Badge variant="default">{t.tier}</Badge>
              </div>
              <CardDescription>Commands {t.tier} may run inside a container. Adding one asks first.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {(t.tier === 'L2' || t.tier === 'L3') && (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="text-xs font-medium">Allowlisted Commands ({t.tier})</div>
                  <div className="flex flex-wrap gap-1.5">
                    {t.allowlistedCommands.map((cmd) => (
                      <Badge key={cmd} variant="secondary" className="gap-1.5">
                        <code>{cmd}</code>
                        <button
                          type="button"
                          onClick={() => void removeAllowlistedCommand(t, cmd)}
                          className="text-muted-foreground hover:text-danger cursor-pointer"
                          title="Remove command"
                        >
                          ×
                        </button>
                      </Badge>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <Input
                      aria-label={`Allowlisted command for ${t.tier}`}
                      value={newCmdByTier[t.tier] ?? ''}
                      onChange={(e) => setNewCmdByTier((prev) => ({ ...prev, [t.tier]: e.target.value }))}
                      placeholder="e.g. occ upgrade"
                    />
                    <Button size="sm" variant="secondary" onClick={() => void addAllowlistedCommand(t)}>
                      Add
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
