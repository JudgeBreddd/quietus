/**
 * The Rehearse button, result badge and report drawer on a pending update row (spec-phase-13 § a10, C01 branch 6).
 * A rehearsal runs on a sealed copy of the stack, never on live; this only starts one, polls it, and shows its report.
 */
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { useApi } from '@/lib/machine';
import { formatRelative } from '@/lib/utils';
import { heldBadge, imageLines, latestFor, notRehearsedWhy, pendingHoldText, pollStep, recipeHoldText, rehearsalBadge, rehearseRequest, type RecipeView, type RehearsalRowView } from '@/lib/rehearsal';
import { RecipeSteps } from '@/components/recipe-approval';
import type { PendingUpdate } from '@shared/types';

const POLL_MS = 3000;

export function RehearsalControls({ stack, pending, disabled }: { stack: string; pending: Pick<PendingUpdate, 'serviceName' | 'digest' | 'recipeHold' | 'heldReason'>; disabled?: boolean }) {
  const api = useApi();
  const held = recipeHoldText(pending.recipeHold);
  // The row's hold line: the recipe hold, or a registry pending update's reason (C03, same badge).
  const holdLine = pendingHoldText(pending);
  const [row, setRow] = useState<RehearsalRowView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [recipe, setRecipe] = useState<RecipeView | null>(null);
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const req = rehearseRequest(pending);

  const load = useCallback(async () => {
    try {
      const r = await api.rehearsals(stack);
      setRow(latestFor(r.rehearsals, pending.serviceName));
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [stack, pending.serviceName]);

  // C04 step 7: the drawer lists the steps of the recipe the run replayed.
  const recipeId = open ? (row?.report?.recipeId ?? null) : null;
  useEffect(() => {
    if (!recipeId) return;
    let live = true;
    api.recipe(stack, recipeId).then(
      (r) => live && setRecipe(r.recipe),
      () => live && setRecipe(null),
    );
    return () => {
      live = false;
    };
  }, [stack, recipeId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll the one running rehearsal until it finishes; the full row (with its report) replaces the list entry.
  const runningId = row && !row.finishedAt ? row.id : null;
  useEffect(() => {
    if (!runningId) return;
    let fails = 0;
    const t = setInterval(() => {
      api.rehearsal(stack, runningId).then(
        (r) => {
          fails = pollStep(fails, null).fails;
          setRow(r);
        },
        (e: unknown) => {
          const s = pollStep(fails, e);
          fails = s.fails;
          if (!s.lost) return;
          setRow(null);
          setError(s.lost);
        },
      );
    }, POLL_MS);
    return () => clearInterval(t);
  }, [stack, runningId]);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const { id } = await api.rehearse(stack, req.body);
      setRow(await api.rehearsal(stack, id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Another tab's run (409) or one that started before the error: show what is there without a reload.
      void load();
    } finally {
      setStarting(false);
    }
  };

  const badge = row ? (held ? heldBadge(row, pending.digest) : rehearsalBadge(row)) : null;
  const images = row ? imageLines(row.oldDigest, row.newDigest) : null;
  const rep = row?.report ?? null;
  const why = notRehearsedWhy(row);
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="w-full"
        data-testid="rehearse-button"
        disabled={disabled || starting || runningId !== null}
        title={
          req.dryRun
            ? 'The watcher sent no digest for this tag: a dry run starts a copy of the current image only, and never counts toward an auto-update.'
            : 'Start a sealed copy of this stack on the new image and compare it with the current one. Live containers are not touched.'
        }
        onClick={() => void start()}
      >
        {starting ? 'Starting...' : req.dryRun ? 'Test a copy' : 'Try it on a copy'}
      </Button>
      {badge && row && (
        <button type="button" className="max-w-full cursor-pointer" data-testid="rehearsal-badge" title="Open the rehearsal report" onClick={() => setOpen(true)}>
          {/* Wraps: under a hold the label is wider than a phone's row, and would push the whole row past its card. */}
          <Badge variant={badge.variant} className="h-auto max-w-full whitespace-normal text-left">
            {badge.label}
          </Badge>
        </button>
      )}
      {loaded && !row && (
        <Badge
          variant="secondary"
          data-testid="rehearsal-none"
          title="No rehearsal of this service yet. An update replays a recipe on live only after a rehearsal of exactly this update passed on a copy."
        >
          Not tried yet
        </Badge>
      )}
      {why && (
        <Badge variant="outline" className="h-auto w-full whitespace-normal break-words text-left" data-testid="rehearsal-why">
          {why}
        </Badge>
      )}
      {holdLine && (
        // Wraps instead of truncating: the way out is at the end of the line and must stay readable.
        <Badge
          variant="warning"
          className="h-auto w-full whitespace-normal break-words text-left"
          title={holdLine}
          data-testid={held ? 'recipe-hold' : 'update-hold'}
        >
          {holdLine}
        </Badge>
      )}
      {error && (
        // Wraps, not truncated: the whole message must be readable by touch at 390 px, not only in a hover title.
        <Badge variant="destructive" className="h-auto w-full whitespace-normal break-words text-left" data-testid="rehearse-error">
          Rehearse: {error}
        </Badge>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        {row && (
          <DialogContent
            title={`Rehearsal of ${row.service}`}
            description={`${stack} · started ${formatRelative(row.startedAt)} · network ${row.network}`}
            className="top-0 right-0 left-auto h-full max-h-none w-full max-w-xl translate-x-0 translate-y-0 rounded-none border-y-0 border-r-0 sm:w-[36rem]"
            data-testid="rehearsal-drawer"
          >
            <div className="space-y-4 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
                {rep && <Badge variant="outline">data: {rep.data ?? 'not proven'}</Badge>}
                {rep?.countsForAutoUpdate &&
                  (recipe?.costs.length ? (
                    <Badge variant="warning">counts for update (waits for you: it costs something)</Badge>
                  ) : (
                    <Badge variant="success">counts for auto-update</Badge>
                  ))}
                {runningId && (
                  <Button size="sm" variant="outline" className="h-6 px-2 text-[0.75rem]" onClick={() => void api.cancelRehearsal(stack, runningId).catch((e: unknown) => setError(String(e)))}>
                    Cancel
                  </Button>
                )}
              </div>
              <Section title="Images">
                <div className="break-all font-mono">{images?.old}</div>
                <div className="break-all font-mono">{images?.new}</div>
                {images?.same && <div className="break-all" data-testid="rehearsal-same-image">{images.same}</div>}
              </Section>
              {row.reasons.length > 0 && (
                <Section title="Reasons">
                  <ul className="list-disc space-y-0.5 pl-4">{row.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
                </Section>
              )}
              {rep?.services && rep.services.length > 0 && (
                <Section title="Services">
                  {rep.services.map((s) => (
                    <div key={s.service} className="rounded-md border border-border px-2 py-1">
                      <div>
                        <span className="font-medium">{s.service}</span> · settled {s.settleS === null ? 'no' : `${s.settleS} s`} · restarts {s.restarts}
                      </div>
                      {s.newErrors.length > 0 && (
                        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-danger">{s.newErrors.join('\n')}</pre>
                      )}
                    </div>
                  ))}
                </Section>
              )}
              {rep?.mounts && rep.mounts.length > 0 && (
                <Section title="Mounts">
                  {rep.mounts.map((m, i) => (
                    <div key={i} className="break-all font-mono">
                      {m.svc}:{m.target} = {m.cls}
                    </div>
                  ))}
                </Section>
              )}
              {rep?.dropped && rep.dropped.length > 0 && <Section title="Dropped in the copy">{rep.dropped.join(', ')}</Section>}
              {rep?.refusedHosts && rep.refusedHosts.length > 0 && <Section title="Refused hosts">{rep.refusedHosts.join(', ')}</Section>}
              {rep?.recipeId && (
                <Section title="Recipe">
                  {recipe ? <RecipeSteps recipe={recipe} id={rep.recipeId} /> : <div className="break-all font-mono">{rep.recipeId}</div>}
                  {rep.provenAgainst && <div className="mt-1 break-all font-mono text-muted-foreground">proven against {rep.provenAgainst.newDigest}</div>}
                </Section>
              )}
              {rep?.log && rep.log.length > 0 && (
                <Section title="Log">
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md bg-background/60 p-2 font-mono">{rep.log.join('\n')}</pre>
                </Section>
              )}
              {!row.finishedAt && <p className="text-muted-foreground">Still running; this updates every few seconds.</p>}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 font-semibold text-muted-foreground uppercase tracking-wide text-[0.7rem]">{title}</div>
      {children}
    </div>
  );
}
