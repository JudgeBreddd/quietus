import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, BookOpen, Bot, Eye, EyeOff, Layers, ListTodo, LogOut, Palette, Settings } from 'lucide-react';
import type { MachineView } from '@shared/machine-levels';
import type { BackupRecord, OverviewMetrics, QueueItem, QuietusSettings, SettingsPatch, StackRecord, ThemeId, UpdateTier, WorkLogEntry } from '@shared/types';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ConfirmNameDialog } from '@/components/confirm-name-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { TooltipProvider } from '@/components/info-tip';
import { Input } from '@/components/inputs';
import { api, apiFor, apiRoot, setSessionEndedHandler } from '@/lib/api';
import { ApiContext, MachineContext, MachinesContext } from '@/lib/machine';
import { forgetPush, turnOff, usePush } from '@/lib/push';
import { useRoute, type View } from '@/lib/route';
import { AgentsView } from '@/views/AgentsView';
import { AllMachines, MachineAway, MachineBanner, MachinePicker } from '@/views/MachinesView';
import { DocsView } from '@/views/DocsView';
import { OverviewView } from '@/views/OverviewView';
import { QueueView } from '@/views/QueueView';
import { SettingsView } from '@/views/SettingsView';
import { StacksView } from '@/views/StacksView';
import quietusMark from './quietus-mark.png';

type NavTab = View;
const themeOrder: ThemeId[] = ['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight'];

function QuietusMark() {
  return <img src={quietusMark} alt="" aria-hidden="true" className="h-9 w-9 shrink-0 rounded-[22%]" />;
}

/** X04: the one "could not load" box (the first question, and the first load of the data): what happened, that nothing changed, and Retry. */
function LoadError({ message, onRetry, className = '', action = 'Retry' }: { message: string; onRetry: () => void; className?: string; action?: string }) {
  return (
    <div role="alert" data-testid="load-error" className={`space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm ${className}`}>
      <p>{message}</p>
      <Button size="sm" onClick={onRetry}>{action}</Button>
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
  // 0.4.0: the machine this screen is about, null for this Quietus itself. Its calls come from one object (apiFor), so
  // an answer that is late can only ever belong to the machine it was asked of.
  const at = route.machine;
  const here = apiFor(at);
  const nowAt = useRef(at);
  nowAt.current = at;
  const [machines, setMachines] = useState<MachineView[]>([]);
  const machine = machines.find((m) => m.id === at) ?? null;
  /** The machine the data below is of; undefined before the first. */
  const [dataOf, setDataOf] = useState<string | null | undefined>(undefined);
  /** Counts what the server said changed (the list of all machines asks again), and how often a refused live line was made anew. */
  const [news, setNews] = useState({ any: 0, line: 0 });
  /** With other machines, the first page is the list of them all, unless the address asked for a place. */
  const landing = useRef(['', '#', '#/'].includes(window.location.hash));
  const [theme, setTheme] = useState<ThemeId>('sisyphus');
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
    setTheme(theme);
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
    if (nowAt.current !== at) return; // work that began on another machine ended: this screen is not about it
    const mine = ++refreshGen.current;
    const [ov, st, qu, se] = await Promise.all([here.overview(), here.stacks(), here.queue(), here.settings()]);
    if (nowAt.current !== at) return;
    // Overtaken: done only when the newer one is, or a save would go on with the old stacks still on screen.
    if (mine !== refreshGen.current) return newestRefresh.current;
    setMetrics(ov.metrics);
    setUnassigned(ov.unassigned);
    setBackups(ov.backups);
    setStacks(st.stacks);
    setQueue(qu.queue);
    setWorkLogs(qu.workLogs);
    setSettings(se.settings);
    setDataOf(at);
    if (at === null) applyTheme(se.settings.theme);
  }, [applyTheme, at, here]);
  const refreshAll = useCallback(() => (newestRefresh.current = loadAll()), [loadAll]);

  const loadMachines = useCallback(async () => {
    const { machines: list } = await api.machines();
    setMachines(list);
    return list;
  }, []);

  const loadFirst = useCallback(async () => {
    setLoad('loading');
    try {
      // On another machine's page its settings are that machine's; the look of this page is not.
      if (at !== null) void api.settings().then((r) => applyTheme(r.settings.theme)).catch(() => undefined);
      const list = await loadMachines();
      if (landing.current && list.length) go({ view: 'machines' }, { replace: true });
      landing.current = false;
      await refreshAll();
      if (nowAt.current === at) setLoad('ready');
    } catch {
      if (nowAt.current === at) setLoad('error');
    }
  }, [applyTheme, at, go, loadMachines, refreshAll]);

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
    setDataOf(undefined);
    setMachines([]);
    landing.current = true;
    go({ machine: null, view: 'overview' }, { replace: true });
    setLoad('loading');
  }, [go]);

  useEffect(() => {
    setMeFailed(false);
    api
      .me()
      .then((res) => setAuth({ loading: false, ...res }))
      .catch(() => setMeFailed(true));
  }, [meTry]);

  // Signed in, and again for each machine that is chosen.
  useEffect(() => {
    if (auth.authenticated) void loadFirst();
  }, [auth.authenticated, loadFirst]);

  // X04: any call that comes back 401 means the session ended: back to the login page, with the reason.
  useEffect(() => {
    setSessionEndedHandler(() => {
      clearSession();
      setNotice('Your session ended. Sign in again to carry on.');
      setPassword('');
    });
    return () => setSessionEndedHandler(null);
  }, [clearSession]);

  // What changed, live, over one connection: a browser allows six to one address, for all its tabs together. This Quietus's own
  // line also says which machines come and go. The line of another machine ends when that one goes off, is removed or gets a
  // new key, and that is when the list is asked again; while it is away this Quietus's own line says when it is back.
  const there = at !== null && machine?.state === 'connected';
  useEffect(() => {
    if (!auth.authenticated) return;
    const es = new EventSource(`${apiRoot(there ? at : null)}/events`, { withCredentials: true });
    let again: ReturnType<typeof setTimeout> | undefined;
    const list = () => void loadMachines().catch(() => undefined);
    const handler = () => {
      setNews((n) => ({ ...n, any: n.any + 1 }));
      if (!there && at !== null) return;
      if (there) list();
      void refreshAll().catch(() => undefined); // a 401 is handled in one place (lib/api.ts); other failures show on the next action
    };
    for (const e of ['state', 'queue', 'worklog']) es.addEventListener(e, handler);
    es.addEventListener('machines', () => {
      setNews((n) => ({ ...n, any: n.any + 1 }));
      list();
    });
    if (there)
      es.addEventListener('error', () => {
        list();
        // Refused, the browser does not try again by itself.
        if (es.readyState === EventSource.CLOSED) again = setTimeout(() => setNews((n) => ({ ...n, line: n.line + 1 })), 3_000);
      });
    return () => {
      clearTimeout(again);
      es.close();
    };
  }, [auth.authenticated, refreshAll, loadMachines, at, there, news.line]);

  // The machine on screen came back: its page is loaded, or brought up to date.
  const state = machine?.state;
  useEffect(() => {
    if (state !== 'connected') return;
    if (load === 'error') void loadFirst();
    else if (load === 'ready') void refreshAll().catch(() => undefined);
  }, [state]);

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
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveSettings(patch: SettingsPatch) {
    const res = await here.updateSettings(patch);
    if (nowAt.current !== at) return;
    setSettings(res.settings);
    if (at === null) applyTheme(res.settings.theme);
  }

  /** The look of this page is a setting of this Quietus, whichever machine is on screen. */
  async function nextTheme() {
    const next = themeOrder[(themeOrder.indexOf(theme) + 1) % themeOrder.length] ?? 'sisyphus';
    const res = await api.updateSettings({ theme: next });
    if (nowAt.current === null) setSettings(res.settings);
    applyTheme(res.settings.theme);
  }

  async function handleAssignTier(stackName: string, tier: UpdateTier) {
    await here.updateStack(stackName, { tier });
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

  // The list of all machines has no app pages of its own, and agents run on this Quietus only.
  const shownNav = tab === 'machines' ? nav.filter((n) => ['agents', 'settings', 'docs'].includes(n.id)) : at ? nav.filter((n) => n.id !== 'agents') : nav;
  const gone = at !== null && load !== 'loading' && !machine;
  // A machine that left the list takes its pages along.
  const ready = load === 'ready' && dataOf === at && !gone;

  return (
    <TooltipProvider>
      <ConfirmNameDialog machines={machines} />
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
            {machines.length > 0 && <MachinePicker machines={machines} route={route} go={go} />}
            <nav aria-label="Main" className="order-3 flex w-full flex-wrap justify-between gap-1 lg:block lg:space-y-1">
              {shownNav.map((item) => {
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
                if (dataOf !== undefined) void nextTheme();
              }}
              title="Switch DUWOP theme"
            >
              <Palette className="h-3.5 w-3.5" />
              <span className="capitalize">{theme}</span>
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
          <MachinesContext.Provider value={machines}>
          <ApiContext.Provider value={here}>
          <MachineContext.Provider value={machine}>
          {/* A new machine is a new page: nothing typed, opened or under way on one is carried to another. */}
          <div key={at ?? 'here'} className="mx-auto max-w-[1600px]">
            {machine && <MachineBanner machine={machine} />}
            {(load === 'loading' || (load === 'ready' && !ready && !gone)) && (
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
            {gone && <LoadError className="max-w-md" message="This machine is not in the list any more. It may have been removed, or the link is wrong." onRetry={() => go({ machine: null, view: 'machines' })} action="All machines" />}
            {load === 'error' && machine && machine.state !== 'connected' && <MachineAway machine={machine} news={news.any} />}
            {load === 'error' && !gone && (!machine || machine.state === 'connected') && (
              <LoadError className="max-w-md" message="Could not load. Quietus did not answer, or answered with an error. Nothing was changed." onRetry={() => void loadFirst()} />
            )}
            {ready && tab === 'overview' && metrics && (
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
            {ready && tab === 'stacks' && <StacksView stacks={stacks} queue={queue} labelRules={settings?.labelRules ?? []} onRefresh={refreshAll} />}
            {ready && tab === 'queue' && <QueueView queue={queue} workLogs={workLogs} onRefresh={refreshAll} />}
            {ready && tab === 'agents' && settings && <AgentsView settings={settings} onSave={handleSaveSettings} />}
            {ready && tab === 'settings' && settings && <SettingsView settings={settings} onSave={handleSaveSettings} />}
            {ready && tab === 'machines' && <AllMachines news={news.any} onOpen={(to) => go(to)} />}
            {tab === 'docs' && <DocsView />}
          </div>
          </MachineContext.Provider>
          </ApiContext.Provider>
          </MachinesContext.Provider>
        </main>
      </div>
    </TooltipProvider>
  );
}
