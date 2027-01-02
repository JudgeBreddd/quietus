import { useEffect, useState } from 'react';
import { PlugZap, Search, Server } from 'lucide-react';
import type { FleetResponse } from '@shared/api';
import { MACHINE_LEVEL_NAMES, type MachineApp, type MachineLook, type MachineView } from '@shared/machine-levels';
import { Badge } from '@/components/badge';
import { Input } from '@/components/inputs';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { api } from '@/lib/api';
import type { Route } from '@/lib/route';
import { MARKS } from '@/lib/update-mark';
import { formatRelative } from '@/lib/utils';
import { AddMachine, changeAddresses, ManageMachine } from '@/views/MachineForms';

/** What this Quietus calls itself among the other machines. */
const MAIN = 'Main';
const STATE: Record<MachineView['state'], { text: string; variant: 'success' | 'secondary' | 'warning' }> = {
  connected: { text: 'connected', variant: 'success' },
  off: { text: 'off', variant: 'warning' },
  waiting: { text: 'not joined yet', variant: 'secondary' },
  'key-expired': { text: 'key ended', variant: 'warning' },
};
const plural = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

/** The apps of every machine, asked again when something changed and every half minute while the page is looked at. */
function useFleet(news: number): { fleet: FleetResponse | null; error: string | null } {
  const [fleet, setFleet] = useState<FleetResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let left = false;
    const load = () =>
      api.fleet().then(
        (f) => {
          if (left) return;
          setFleet(f);
          setError(null);
        },
        (e: unknown) => !left && setError(e instanceof Error ? e.message : String(e)),
      );
    void load();
    const timer = setInterval(() => !document.hidden && void load(), 30_000);
    return () => {
      left = true;
      clearInterval(timer);
    };
  }, [news]);
  return { fleet, error };
}

/** Which machine the pages are about. Shown from the second machine on. */
export function MachinePicker({ machines, route, go }: { machines: MachineView[]; route: Route; go: (r: Partial<Route>) => void }) {
  const value = route.view === 'machines' ? 'all' : (route.machine ?? 'main');
  return (
    <label className="order-3 block w-full text-xs text-muted-foreground lg:mb-3">
      <span className="sr-only lg:not-sr-only lg:mb-1 lg:block lg:px-1">Machine</span>
      <select
        aria-label="Machine"
        className="h-9 w-full cursor-pointer rounded-md border border-border bg-background px-2 text-sm text-foreground"
        value={value}
        onChange={(e) => {
          const to = e.target.value;
          if (to === 'all') return go({ machine: null, view: 'machines' });
          const keep = ['stacks', 'queue', 'settings'].includes(route.view);
          go({ machine: to === 'main' ? null : to, view: keep ? route.view : 'overview', stack: null });
        }}
      >
        <option value="all">All machines</option>
        <option value="main">{MAIN}</option>
        {machines.map((m) => (
          <option key={m.id} value={m.id}>
            {m.state === 'connected' ? m.name : `${m.name} (${STATE[m.state].text})`}
          </option>
        ))}
        {route.machine && !machines.some((m) => m.id === route.machine) && <option value={route.machine}>Unknown machine</option>}
      </select>
    </label>
  );
}

/** On top of every page of another machine: which one it is, and what stands in the way of working on it. */
export function MachineBanner({ machine: m }: { machine: MachineView }) {
  return (
    <div data-testid="machine-banner" className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-card px-3 py-2 text-sm">
      <Server className="h-4 w-4 text-primary" aria-hidden />
      <span className="font-semibold">{m.name}</span>
      <Badge variant={STATE[m.state].variant}>{STATE[m.state].text}</Badge>
      {m.level !== 'everything' && (
        <span className="text-xs text-muted-foreground">
          Set to &quot;{MACHINE_LEVEL_NAMES[m.level]}&quot;: {m.level === 'watch' ? 'you can look here, and change nothing.' : 'you can start, stop, update and back up here, but not edit files or settings, restore or delete.'}
        </span>
      )}
      {m.state === 'off' && <span className="text-xs text-muted-foreground">Last seen {formatRelative(m.lastSeenAt)}. Nothing you press here can reach it now.</span>}
    </div>
  );
}

const APP: Record<MachineApp['status'], { text: string; variant: 'success' | 'secondary' | 'destructive' }> = {
  ok: { text: 'ok', variant: 'success' },
  issue: { text: 'issue', variant: 'destructive' },
  down: { text: 'down', variant: 'secondary' },
  loose: { text: 'loose', variant: 'secondary' },
};

interface Row {
  app: MachineApp;
  /** Null: this Quietus itself. */
  machine: MachineView | null;
  /** Set for a machine that is off: what is shown is this old. */
  since: string | null;
}

/** Apps of one or more machines. Without `onOpen` the lines are only to read. */
function AppTable({ rows, onOpen }: { rows: Row[]; onOpen?: (r: Row) => void }) {
  return (
    <Card className="min-w-0 overflow-hidden py-0">
      <table className="w-full table-fixed text-left text-xs">
        <caption className="sr-only">Apps</caption>
        <thead className="border-b border-border text-muted-foreground">
          <tr>
            <th scope="col" className="w-[42%] px-3 py-2 font-medium sm:w-[30%]">App</th>
            {onOpen && <th scope="col" className="hidden px-2 py-2 font-medium sm:table-cell sm:w-[18%]">Machine</th>}
            <th scope="col" className="w-[22%] px-2 py-2 font-medium sm:w-[14%]">State</th>
            <th scope="col" className="w-[36%] px-2 py-2 font-medium sm:w-[20%]">Update</th>
            <th scope="col" className="hidden px-2 py-2 font-medium md:table-cell">Image</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const { app: a, machine: m, since } = r;
            const name = m?.name ?? MAIN;
            return (
              <tr key={`${m?.id ?? ''}/${a.name}`} data-testid="app-row" onClick={onOpen && (() => onOpen(r))} className={`border-b border-border last:border-0 ${onOpen ? 'cursor-pointer hover:bg-accent/40' : ''}`}>
                <td className="px-3 py-2 align-top">
                  {onOpen ? (
                    <button type="button" aria-label={`${a.name} on ${name}`} className="block w-full cursor-pointer truncate text-left text-sm font-medium">{a.name}</button>
                  ) : (
                    <span className="block truncate text-sm font-medium">{a.name}</span>
                  )}
                  {onOpen && <div className="break-words text-muted-foreground sm:hidden">{name}</div>}
                </td>
                {onOpen && <td className="hidden break-words px-2 py-2 align-top sm:table-cell">{name}</td>}
                <td className="px-2 py-2 align-top">
                  <Badge variant={a.hold ? 'destructive' : APP[a.status].variant} className="px-1.5 text-[0.6875rem]">{a.hold ? 'on hold' : APP[a.status].text}</Badge>
                  {since && <div className="mt-0.5 text-muted-foreground">{formatRelative(since)}</div>}
                </td>
                <td className="px-2 py-2 align-top">
                  {a.biggest ? (
                    <>
                      <Badge variant={MARKS[a.biggest.kind].variant} className="px-1.5 text-[0.6875rem]">{MARKS[a.biggest.kind].label}</Badge>
                      <div className="mt-0.5 break-all">
                        {a.biggest.version}
                        {a.updates > 1 && <span className="text-muted-foreground"> +{a.updates - 1} more</span>}
                      </div>
                    </>
                  ) : (
                    <span className="text-muted-foreground">None waiting</span>
                  )}
                </td>
                <td className="hidden break-all px-2 py-2 align-top font-mono text-muted-foreground md:table-cell">{a.image ?? 'no container'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}

/** What a machine is not telling now, and why. */
function awayText(m: MachineView): string {
  if (m.state === 'waiting') return 'It has not joined yet. It shows up here by itself once its command was run there.';
  if (m.state === 'key-expired') return 'It never joined, and its key has ended: a key works for 24 hours.';
  return `Last seen ${formatRelative(m.lastSeenAt)}. Its apps go on by themselves, by the rules you gave them.`;
}

function MachineCard({ machine: m, look, onOpen, onManage }: { machine: MachineView | null; look: MachineLook; onOpen: () => void; onManage: () => void }) {
  const name = m?.name ?? MAIN;
  const state = STATE[m?.state ?? 'connected'];
  const issues = look.apps.filter((a) => a.status === 'issue').length + look.escalated;
  const updates = look.apps.filter((a) => a.updates > 0).length;
  return (
    <Card data-testid="machine-card" className="gap-3 p-4">
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 break-words text-base font-semibold">{name}</h2>
        <Badge variant={state.variant}>{m ? state.text : 'this one'}</Badge>
      </div>
      <p className="text-sm">
        {look.at === null ? 'Nothing is known of its apps yet.' : (
          <>
            {plural(look.apps.length, 'app')}
            {issues > 0 && <span className="font-medium text-danger"> · {issues} need{issues === 1 ? 's' : ''} a look</span>}
            {updates > 0 && <span> · {plural(updates, 'app has', 'apps have')} an update</span>}
            {issues === 0 && updates === 0 && ' · all quiet'}
          </>
        )}
      </p>
      {m && m.state !== 'connected' && (
        <p className="text-xs text-muted-foreground">
          {awayText(m)}
          {look.at && ` What you see is from ${formatRelative(look.at)}.`}
        </p>
      )}
      <div className="mt-auto flex gap-2">
        <Button size="sm" variant="outline" aria-label={`Open ${name}`} onClick={onOpen}>Open</Button>
        {m && <Button size="sm" variant="ghost" aria-label={`Manage ${name}`} onClick={onManage}>Manage</Button>}
      </div>
    </Card>
  );
}

/** The first page once there is more than one machine: how each one is, and every app with its machine's name. */
export function AllMachines({ news, onOpen }: { news: number; onOpen: (to: Partial<Route>) => void }) {
  const { fleet, error } = useFleet(news);
  const [search, setSearch] = useState('');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [managed, setManaged] = useState<MachineView | null>(null);
  const all: Array<{ machine: MachineView | null; look: MachineLook }> = fleet ? [{ machine: null, look: fleet.main }, ...fleet.machines.map((m) => ({ machine: m, look: m.look }))] : [];
  const rows: Row[] = all.flatMap(({ machine, look }) => look.apps.map((app) => ({ app, machine, since: machine && machine.state !== 'connected' ? look.at : null })));
  const want = search.trim().toLowerCase();
  const shown = rows
    .filter((r) => (!onlyIssues || r.app.status === 'issue') && (!want || r.app.name.toLowerCase().includes(want) || (r.machine?.name ?? MAIN).toLowerCase().includes(want)))
    .sort((a, b) => Number(b.app.status === 'issue') - Number(a.app.status === 'issue') || a.app.name.localeCompare(b.app.name) || (a.machine?.name ?? '').localeCompare(b.machine?.name ?? ''));
  return (
    <div className="space-y-5">
      {managed && <ManageMachine key={managed.id} machine={managed} onClose={() => setManaged(null)} />}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
        <h1 className="text-2xl font-semibold tracking-tight">All machines</h1>
        <p className="text-sm text-muted-foreground">{fleet ? `${plural(rows.length, 'app')} on ${plural(all.length, 'machine')}.` : 'Asking every machine…'}</p>
        </div>
        <div className="flex gap-2">
          {fleet && fleet.machines.length > 0 && <Button size="sm" variant="outline" onClick={() => void changeAddresses()}>Addresses</Button>}
          <AddMachine />
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-danger">The list could not be loaded: {error}</p>}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {all.map(({ machine, look }) => (
          <MachineCard key={machine?.id ?? 'main'} machine={machine} look={look} onOpen={() => onOpen({ machine: machine?.id ?? null, view: 'overview' })} onManage={() => setManaged(machine)} />
        ))}
      </div>
      {fleet && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input className="pl-8" aria-label="Find an app or a machine" placeholder="Find an app or a machine" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <Button size="sm" variant={onlyIssues ? 'default' : 'outline'} aria-pressed={onlyIssues} onClick={() => setOnlyIssues((v) => !v)}>
              Only what needs a look
            </Button>
          </div>
          {shown.length ? (
            <AppTable rows={shown} onOpen={(r) => onOpen({ machine: r.machine?.id ?? null, view: 'stacks', stack: r.app.name })} />
          ) : (
            <Card role="status" className="p-8 text-center text-sm text-muted-foreground">{rows.length ? 'No app matches.' : 'No apps yet.'}</Card>
          )}
        </>
      )}
    </div>
  );
}

/** The page of a machine that is not connected: why, and the last that was known of its apps. */
export function MachineAway({ machine: m, news }: { machine: MachineView; news: number }) {
  const { fleet } = useFleet(news);
  const look = fleet?.machines.find((x) => x.id === m.id)?.look;
  return (
    <div data-testid="machine-away" className="space-y-4">
      <div className="flex items-start gap-3">
        <PlugZap className="mt-1 h-5 w-5 shrink-0 text-warn" aria-hidden />
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{m.state === 'off' ? `${m.name} is off or out of reach` : `${m.name} is not here yet`}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{awayText(m)} This page opens by itself when it connects.</p>
        </div>
      </div>
      {look?.at && (
        <>
          <h2 className="text-sm font-semibold">Its apps as they were {formatRelative(look.at)}</h2>
          <AppTable rows={look.apps.map((app) => ({ app, machine: m, since: null }))} />
        </>
      )}
    </div>
  );
}
