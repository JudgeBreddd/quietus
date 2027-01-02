import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { ContainerWhy, StackRecord } from '@shared/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/inputs';
import { useApi } from '@/lib/machine';
import { describeFailure, isProtected, type Status } from './shared';
import { StatusBanner } from './StatusBanner';

/** One port in words: open, closed because something else holds it, or just closed. */
function portLine(p: ContainerWhy['ports'][number]): string {
  if (p.open) return `Port ${p.host} is open (to ${p.container} inside).`;
  if (p.heldBy) return `Port ${p.host} is not open: ${p.heldBy.container} (stack ${p.heldBy.stack}) already uses it. Change the port in the compose file, or stop that container.`;
  return `Port ${p.host} is not open (to ${p.container} inside).`;
}

function networkLine(c: ContainerWhy): string {
  if (c.sharesNetwork === 'none') return 'Network: none, by choice.';
  if (c.sharesNetwork) return `Network: shares ${c.sharesNetwork === 'host' ? "the server's own" : "another container's"}.`;
  return c.networks.length ? `Network: ${c.networks.join(', ')}` : 'Network: none.';
}

/** The owner's own repair tools: what Docker says about networks and ports now, and a command in a container. */
export function StackTools({ stack, busy }: { stack: StackRecord; busy: boolean }) {
  const api = useApi();
  const running = stack.containers.filter((c) => c.state === 'running');
  const locked = isProtected(stack);
  const [working, setWorking] = useState<'why' | 'exec' | null>(null);
  const [why, setWhy] = useState<ContainerWhy[] | null>(null);
  const [picked, setPicked] = useState('');
  const [command, setCommand] = useState('');
  const [result, setResult] = useState<{ where: string; exitCode: number | null; text: string } | null>(null);
  const [failure, setFailure] = useState<Status | null>(null);
  // The picked container may have stopped or gone since.
  const target = running.find((c) => c.name === picked)?.name ?? running[0]?.name ?? '';
  const off = locked ? 'This stack is protected, so nobody can run commands in it.' : !running.length ? 'No container of this stack is running.' : null;

  async function run(kind: 'why' | 'exec', work: () => Promise<void>, lead: string) {
    setWorking(kind);
    setFailure(null);
    try {
      await work();
    } catch (err) {
      setFailure({ kind: 'error', ...describeFailure(err, lead), stack: stack.name });
    } finally {
      setWorking(null);
    }
  }

  return (
    <section aria-label="Repair tools" className="space-y-3 rounded-md border border-border px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium">Networks and ports</div>
          <p className="text-muted-foreground">What each container has right now, and what holds a port it wants.</p>
        </div>
        <Button size="sm" variant="outline" disabled={busy || working !== null} onClick={() => void run('why', async () => setWhy((await api.stackWhy(stack.name)).containers), 'The check did not work')}>
          {working === 'why' && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
          {why ? 'Check again' : 'Check now'}
        </Button>
      </div>
      {why && (
        <ul data-testid="why-result" className="space-y-2">
          {why.length === 0 && <li>This stack has no containers. Press Start to make them.</li>}
          {why.map((c) => (
            <li key={c.name} className="break-words">
              <span className="font-mono font-medium">{c.name}</span> <span className="text-muted-foreground">({c.state})</span>
              {c.diagnosis && <p className="whitespace-pre-wrap text-danger">{c.diagnosis}</p>}
              <p>{networkLine(c)}</p>
              {c.ports.map((p) => (
                <p key={`${p.host}-${p.container}`} className={p.open ? '' : 'text-danger'}>
                  {portLine(p)}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}

      <form
        className="space-y-1.5 border-t border-border pt-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (off || !command.trim()) return;
          void run(
            'exec',
            async () => {
              setResult(null);
              const r = await api.containerExec(stack.name, target, command);
              setResult({ where: target, exitCode: r.exitCode, text: [r.stdout, r.stderr].filter((x) => x.trim()).join('\n') });
            },
            'The command did not run',
          );
        }}
      >
        <div className="font-medium">Run a command in a container</div>
        <p className="text-muted-foreground">{off ?? 'Runs once with sh, as if typed on the server, and waits up to 2 minutes. The work log keeps the command, not its output.'}</p>
        <div className="flex flex-wrap gap-1.5">
          <select
            aria-label="Container"
            className="h-8 max-w-full rounded-md border border-input bg-background px-2 text-xs"
            value={target}
            disabled={off !== null || working !== null}
            onChange={(e) => setPicked(e.target.value)}
          >
            {running.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <Input
            aria-label="Command"
            className="h-8 min-w-40 flex-1 font-mono text-xs"
            placeholder="ls -la /config"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={command}
            disabled={off !== null || working !== null}
            onChange={(e) => setCommand(e.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={off !== null || busy || working !== null || !command.trim()}>
            {working === 'exec' && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            Run
          </Button>
        </div>
      </form>
      {result && (
        <div data-testid="exec-result" role="status" className="space-y-1">
          <p className={result.exitCode === 0 ? '' : 'text-danger'}>
            {result.exitCode === null ? `No answer from ${result.where}.` : result.exitCode === 0 ? `Done in ${result.where}.` : `Failed in ${result.where} (exit code ${result.exitCode}).`}
          </p>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[11px]">{result.text || '(no output)'}</pre>
        </div>
      )}
      {failure && <StatusBanner status={failure} />}
    </section>
  );
}
