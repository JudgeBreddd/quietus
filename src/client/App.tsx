import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, BookOpen, Bot, Eye, EyeOff, Layers, ListTodo, LogOut, Palette, Settings } from 'lucide-react';
import type { BackupRecord, OverviewMetrics, QueueItem, QuietusSettings, StackRecord, ThemeId, UpdateTier, WorkLogEntry } from '@shared/types';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ConfirmNameDialog } from '@/components/confirm-name-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { TooltipProvider } from '@/components/info-tip';
import { Input } from '@/components/inputs';
import { api, setSessionEndedHandler } from '@/lib/api';
import { forgetPush, turnOff, usePush } from '@/lib/push';
import { useRoute, type View } from '@/lib/route';
import { AgentsView } from '@/views/AgentsView';
import { DocsView } from '@/views/DocsView';
import { OverviewView } from '@/views/OverviewView';
import { QueueView } from '@/views/QueueView';
import { SettingsView } from '@/views/SettingsView';
import { StacksView } from '@/views/StacksView';
import quietusMark from './quietus-mark.png';

type NavTab = View;

function QuietusMark() {
  return <img src={quietusMark} alt="" aria-hidden="true" className="h-9 w-9 shrink-0 rounded-[22%]" />;
}

/** X04: the one "could not load" box (the first question, and the first load of the data): what happened, that nothing changed, and Retry. */
function LoadError({ message, onRetry, className = '' }: { message: string; onRetry: () => void; className?: string }) {
  return (
    <div role="alert" data-testid="load-error" className={`space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm ${className}`}>
      <p>{message}</p>
      <Button size="sm" onClick={onRetry}>Retry</Button>
    </div>
  );
}

export function App() {
  const [auth, setAuth] = useState<{ loading: boolean; setupRequired: boolean; authenticated: boolean; username: string | null }>({
    loading: true,
    setupRequired: false,
    authenticated: false,
    username: null,
  });
  // X08: the view lives in the URL hash, so a reload keeps it and Back goes back.
  const { route, go } = useRoute();
  const tab = route.view;
  const setTab = (view: NavTab) => go({ view });
  const [metrics, setMetrics] = useState<OverviewMetrics | null>(null);
  const [unassigned, setUnassigned] = useState<StackRecord[]>([]);
  const [stacks, setStacks] = useState<StackRecord[]>([]);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [workLogs, setWorkLogs] = useState<WorkLogEntry[]>([]);
  const [settings, setSettings] = useState<QuietusSettings | null>(null);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  /** X04: why the login page is showing when it is not the first visit ("Your session ended"). */
  const [notice, setNotice] = useState<string | null>(null);
  /** X04: the first load of the data: a skeleton while it runs, a Retry when it failed (the main area is never just empty). */
  const [load, setLoad] = useState<'loading' | 'error' | 'ready'>('loading');
  /** X04: the question "who am I" itself failed (server down): Retry instead of "Loading Quietus…" for ever. */
  const [meFailed, setMeFailed] = useState(false);
  const [meTry, setMeTry] = useState(0);
  const [uiScale, setUiScale] = useState<100 | 115 | 125>(() => {
    try {
      const saved = Number(localStorage.getItem('quietus_ui_scale'));
      if (saved === 115 || saved === 125) return saved;
    } catch {
      // ignore storage errors
    }
    return 100;
  });

  useEffect(() => {
    document.documentElement.style.fontSize = `${(16 * uiScale) / 100}px`;
    try {
      localStorage.setItem('quietus_ui_scale', String(uiScale));
    } catch {
      // ignore storage errors
    }
  }, [uiScale]);

  const applyTheme = useCallback((theme: ThemeId) => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme !== 'daylight');
    // The phone's status bar takes the page's own colour, so a light theme gets a light bar.
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(document.body).backgroundColor);
  }, []);

  usePush(auth.authenticated, route, stacks, queue);

  // A slower, older refresh must not overwrite a newer one (the undo of a tier change raced it).
  const refreshGen = useRef(0);
  const newestRefresh = useRef<Promise<void>>(Promise.resolve());
  const loadAll = useCallback(async () => {
    const mine = ++refreshGen.current;
    const [ov, st, qu, se] = await Promise.all([api.overview(), api.stacks(), api.queue(), api.settings()]);
    // Overtaken: done only when the newer one is, or a save would go on with the old stacks still on screen.
    if (mine !== refreshGen.current) return newestRefresh.current;
    setMetrics(ov.metrics);
    setUnassigned(ov.unassigned);
    setBackups(ov.backups);
    setStacks(st.stacks);
    setQueue(qu.queue);
    setWorkLogs(qu.workLogs);
    setSettings(se.settings);
    applyTheme(se.settings.theme);
  }, [applyTheme]);
  const refreshAll = useCallback(() => (newestRefresh.current = loadAll()), [loadAll]);

  const loadFirst = useCallback(async () => {
    setLoad('loading');
    try {
      await refreshAll();
      setLoad('ready');
    } catch {
      setLoad('error');
    }
  }, [refreshAll]);

  /** X04: signed out (a 401, or the logout button): nothing of the old session stays on screen, and the next sign-in loads afresh. */
  const clearSession = useCallback(() => {
    forgetPush();
    setAuth({ loading: false, setupRequired: false, authenticated: false, username: null });
    setMetrics(null);
    setUnassigned([]);
    setStacks([]);
    setBackups([]);
    setQueue([]);
    setWorkLogs([]);
    setSettings(null);
    go({ view: 'overview' }, { replace: true });
    setLoad('loading');
  }, [go]);

  useEffect(() => {
    setMeFailed(false);
    api
      .me()
      .then((res) => {
        setAuth({ loading: false, ...res });
        if (res.authenticated) void loadFirst();
      })
      .catch(() => setMeFailed(true));
  }, [loadFirst, meTry]);

  // X04: any call that comes back 401 means the session ended: back to the login page, with the reason.
  useEffect(() => {
    setSessionEndedHandler(() => {
      clearSession();
      setNotice('Your session ended. Sign in again to carry on.');
      setPassword('');
    });
    return () => setSessionEndedHandler(null);
  }, [clearSession]);

  useEffect(() => {
    if (!auth.authenticated) return;
    const es = new EventSource('/api/events', { withCredentials: true });
    const handler = () => void refreshAll().catch(() => undefined); // a 401 is handled in one place (lib/api.ts); other failures show on the next action
    es.addEventListener('state', handler);
    es.addEventListener('queue', handler);
    es.addEventListener('worklog', handler);
    return () => es.close();
  }, [auth.authenticated, refreshAll]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setNotice(null);
    if (auth.setupRequired && password !== confirmPassword) {
      setAuthError('Passwords do not match.');
      return;
    }
    try {
      const res = auth.setupRequired ? await api.setup(username.trim(), password) : await api.login(username.trim(), password);
      setAuth({ loading: false, setupRequired: false, authenticated: true, username: res.username });
      await loadFirst();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveSettings(patch: Partial<QuietusSettings>) {
    const res = await api.updateSettings(patch);
    setSettings(res.settings);
    applyTheme(res.settings.theme);
  }

  async function handleAssignTier(stackName: string, tier: UpdateTier) {
    await api.updateStack(stackName, { tier });
    await refreshAll();
  }

  if (auth.loading) {
    return meFailed ? (
      <div className="flex min-h-screen items-center justify-center p-4">
        <LoadError className="max-w-sm text-center" message="Could not reach Quietus. Check that it is running, then try again." onRetry={() => setMeTry((n) => n + 1)} />
      </div>
    ) : (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">Loading Quietus…</div>
    );
  }

  if (!auth.authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="items-center text-center">
            <QuietusMark />
            <CardTitle className="mt-2 text-xl tracking-[0.22em]">QUIETUS</CardTitle>
            <CardDescription>
              {auth.setupRequired
                ? 'Create your operator account (pick any username you like)'
                : 'The gateway to a stable stack. Silence is the baseline.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleAuthSubmit} className="space-y-3">
              {notice && (
                <p role="alert" data-testid="session-ended" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
                  {notice}
                </p>
              )}
              <div className="space-y-1">
                <label htmlFor="login-username" className="text-xs text-muted-foreground">Username</label>
                <Input id="login-username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="e.g. operator or admin" required />
              </div>
              <div className="space-y-1">
                <label htmlFor="login-password" className="text-xs text-muted-foreground">Password</label>
                <div className="relative">
                  <Input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={auth.setupRequired ? 'Min 8 characters' : 'Password'}
                    className="pr-9"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              {auth.setupRequired && (
                <div className="space-y-1">
                  <label htmlFor="login-confirm" className="text-xs text-muted-foreground">Confirm Password</label>
                  <Input
                    id="login-confirm"
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    required
                  />
                </div>
              )}
              {authError && <p className="text-xs text-danger">{authError}</p>}
              <Button type="submit" className="w-full">
                {auth.setupRequired ? 'Initialize Quietus' : 'Sign In'}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  const nav: Array<{ id: NavTab; label: string; short?: string; icon: typeof Activity }> = [
    { id: 'overview', label: 'Overview', icon: Activity },
    { id: 'stacks', label: 'Stacks', icon: Layers },
    { id: 'queue', label: 'Queue & Work Log', short: 'Queue', icon: ListTodo },
    { id: 'agents', label: 'Agents & API', short: 'Agents', icon: Bot },
    { id: 'settings', label: 'Settings', icon: Settings },
    { id: 'docs', label: 'Docs', icon: BookOpen },
  ];

  const themeOrder: ThemeId[] = ['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight'];

  return (
    <TooltipProvider>
      <ConfirmNameDialog />
      <ConfirmDialog />
      <div className="flex min-h-screen flex-col lg:flex-row">
        {/* X06: below lg the sidebar is a top bar: logo and actions on one row, the nav under them (short names; on a phone, under the icon). */}
        <aside className="flex w-full flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 p-3 lg:sticky lg:top-0 lg:h-screen lg:w-60 lg:shrink-0 lg:flex-col lg:items-stretch lg:overflow-y-auto lg:border-r lg:border-b-0 lg:p-4">
          <div className="contents lg:block">
            <div className="flex items-center gap-2.5 px-2 lg:pb-5">
              <QuietusMark />
              <div>
                <div className="text-sm font-semibold tracking-[0.2em]">QUIETUS</div>
                <div className="hidden text-[0.75rem] text-muted-foreground lg:block">Silence is the baseline.</div>
              </div>
            </div>
            <nav aria-label="Main" className="order-3 flex w-full flex-wrap justify-between gap-1 lg:block lg:space-y-1">
              {nav.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    aria-current={active ? 'page' : undefined}
                    aria-label={item.label}
                    className={`flex items-center justify-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors cursor-pointer max-sm:flex-col max-sm:gap-1 max-sm:px-1 max-sm:text-xs lg:w-full lg:justify-start ${
                      active ? 'bg-primary/15 text-primary font-medium' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span className="lg:hidden">{item.short ?? item.label}</span>
                    <span className="max-lg:hidden">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="order-2 flex items-center justify-between gap-1 lg:mt-6 lg:border-t lg:border-border lg:pt-3">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (!settings) return;
                const next = themeOrder[(themeOrder.indexOf(settings.theme) + 1) % themeOrder.length] ?? 'sisyphus';
                void handleSaveSettings({ theme: next });
              }}
              title="Switch DUWOP theme"
            >
              <Palette className="h-3.5 w-3.5" />
              <span className="capitalize">{settings?.theme ?? 'sisyphus'}</span>
            </Button>
            <div className="flex items-center gap-0.5">
              <Button
                size="sm"
                variant="ghost"
                className="px-2 text-xs font-mono"
                title="Per-device UI text scale (saved in this browser only)"
                onClick={() => setUiScale((cur) => (cur === 100 ? 115 : cur === 115 ? 125 : 100))}
              >
                {uiScale}%
              </Button>
              <Button
                size="icon"
                variant="ghost"
                title="Sign out"
                aria-label="Sign out"
                onClick={async () => {
                  try {
                    await turnOff(); // while the session can still say so; it never throws
                    await api.logout();
                  } finally {
                    clearSession(); // signed out here even when the server could not be told
                  }
                }}
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </aside>

        <main className="flex-1 overflow-auto p-5 lg:p-8">
          <div className="mx-auto max-w-[1600px]">
            {load === 'loading' && (
              <div role="status" data-testid="loading-skeleton" className="space-y-4">
                <span className="sr-only">Loading…</span>
                <div className="h-8 w-48 animate-pulse rounded bg-foreground/15" />
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="h-24 animate-pulse rounded-lg bg-foreground/15" />
                  ))}
                </div>
                <div className="h-64 animate-pulse rounded-lg bg-foreground/15" />
              </div>
            )}
            {load === 'error' && (
              <LoadError className="max-w-md" message="Could not load. Quietus did not answer, or answered with an error. Nothing was changed." onRetry={() => void loadFirst()} />
            )}
            {load === 'ready' && tab === 'overview' && metrics && (
              <OverviewView
                metrics={metrics}
                stacks={stacks}
                settings={settings}
                unassigned={unassigned}
                activeQueue={queue.filter((q) => q.status === 'pending' || q.status === 'running' || q.status === 'deferred' || q.status === 'escalated')}
                recentLogs={workLogs}
                backups={backups}
                onAssignTier={handleAssignTier}
                onNavigate={setTab}
                onRefresh={refreshAll}
                onSaveSettings={handleSaveSettings}
              />
            )}
            {load === 'ready' && tab === 'stacks' && <StacksView stacks={stacks} queue={queue} labelRules={settings?.labelRules ?? []} onRefresh={refreshAll} />}
            {load === 'ready' && tab === 'queue' && <QueueView queue={queue} workLogs={workLogs} onRefresh={refreshAll} />}
            {load === 'ready' && tab === 'agents' && settings && <AgentsView settings={settings} onSave={handleSaveSettings} />}
            {load === 'ready' && tab === 'settings' && settings && <SettingsView settings={settings} onSave={handleSaveSettings} />}
            {tab === 'docs' && <DocsView />}
          </div>
        </main>
      </div>
    </TooltipProvider>
  );
}
