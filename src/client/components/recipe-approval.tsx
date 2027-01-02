/**
 * C04 step 7: a recipe's steps and costs, and the approval screen for an update whose recipe costs something (D5).
 * A costly recipe never runs unattended under the "wait" policy (or on a protected stack), and a click runs it only
 * with this screen's approval: the server answers the click with the recipe's id (409 needsApproval), this screen
 * shows that recipe, and Approve sends the id back (C04 UI review P1-1, P2-1).
 */
import { useEffect, useState } from 'react';
import { Badge } from '@/components/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { useApi } from '@/lib/machine';
import { formatRelative } from '@/lib/utils';
import { rehearsalBadge, rowForRecipe, stepText, type RecipeView, type RehearsalRowView } from '@/lib/rehearsal';
import type { PendingUpdate } from '@shared/types';

/** What the recipe costs (if anything), then its steps in order, in plain words. */
export function RecipeSteps({ recipe, id }: { recipe: RecipeView; id?: string }) {
  return (
    <div className="space-y-3" data-testid="recipe-steps">
      {recipe.costs.length > 0 && (
        <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2" data-testid="recipe-costs">
          <div className="mb-1 font-semibold text-warn">What will be lost</div>
          <ul className="list-disc space-y-0.5 pl-4">
            {recipe.costs.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      <ol className="space-y-1">
        {recipe.steps.map((s, i) => (
          <li key={i} className="flex gap-2 rounded-md border border-border px-2 py-1.5">
            <span className="w-5 shrink-0 text-right font-mono text-muted-foreground">{i + 1}.</span>
            <span className="min-w-0 break-words">{stepText(s)}</span>
          </li>
        ))}
      </ol>
      <div className="text-muted-foreground">
        {recipe.provenAgainst
          ? `Passed on a copy${recipe.provenAgainst.provenAt ? ` ${formatRelative(recipe.provenAgainst.provenAt)}` : ''}${id ? ` (recipe ${id.slice(0, 8)})` : ''}.`
          : 'A draft: no rehearsal has passed with these steps yet.'}
      </div>
    </div>
  );
}

export function RecipeApprovalDialog({
  stack,
  pending,
  recipeId,
  changed = false,
  onClose,
  onApprove,
}: {
  stack: string;
  pending: Pick<PendingUpdate, 'serviceName' | 'currentTag' | 'newTag'>;
  /** The recipe the server said this click must approve; Approve sends this id back. */
  recipeId: string;
  /** A newer version replaced the one approved before (P2-1). */
  changed?: boolean;
  onClose: () => void;
  onApprove: () => void;
}) {
  const api = useApi();
  // undefined: loading; null: the recipe is gone (404) or no longer parses.
  const [recipe, setRecipe] = useState<RecipeView | null | undefined>(undefined);
  const [row, setRow] = useState<RehearsalRowView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setRecipe(undefined);
    api.recipe(stack, recipeId).then(
      (r) => live && setRecipe(r.recipe),
      (e: unknown) => {
        if (!live) return;
        if ((e as { status?: number }).status === 404) setRecipe(null);
        else setError(e instanceof Error ? e.message : String(e));
      },
    );
    api.rehearsals(stack).then(
      (h) => live && setRow(rowForRecipe(h.rehearsals, recipeId)),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [stack, recipeId]);

  const badge = row ? rehearsalBadge(row) : { label: 'Not rehearsed', variant: 'secondary' as const };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={`Approve the update of ${pending.serviceName}?`}
        description={`${stack} · ${pending.currentTag} -> ${pending.newTag} · its recipe costs something, so it waits for you`}
        className="max-w-xl"
        data-testid="recipe-approval"
      >
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={badge.variant}>{badge.label}</Badge>
            {row?.finishedAt && <span className="text-muted-foreground">last rehearsal {formatRelative(row.finishedAt)}</span>}
          </div>
          {error && <p className="text-danger">Could not load the recipe: {error}</p>}
          {changed && <p className="text-warn" data-testid="approval-changed">A newer version of the recipe was proven since; this is the one that will run.</p>}
          {recipe === undefined && !error && <p className="text-muted-foreground">Loading the recipe...</p>}
          {recipe === null && !error && <p className="text-danger" data-testid="approval-gone">This recipe is gone; rehearse again.</p>}
          {recipe && <RecipeSteps recipe={recipe} id={recipeId} />}
          <div className="space-y-1 text-muted-foreground">
            <p>
              <span className="font-medium text-foreground">Approve:</span> Quietus takes a fresh backup, replays these steps on live, and puts everything back if live fails.
            </p>
            <p>
              <span className="font-medium text-foreground">Decline:</span> nothing changes. The update stays pending and never runs on its own while its recipe has a cost (while the policy is Wait; on a protected stack, always).
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" size="sm" onClick={onClose} data-testid="approval-decline">
              Decline
            </Button>
            <Button size="sm" disabled={!recipe} onClick={onApprove} data-testid="approval-approve">
              Approve and update
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
