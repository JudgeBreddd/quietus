/**
 * C04: the failure ladder of a live update that replays a rehearsed recipe. The state machine
 * runs on injected deps, so the tests drive it with fakes; the updater supplies the real ones (StackUpdater.ladder).
 *
 * First failure -> restore -> one more try, unless the failure's log matches a stop pattern. Then the agent (C05):
 * its recipe gets one live apply, unless the apply gate refuses it (it then waits for the owner, uncounted). No recipe, or it fails too -> the old version stays and exactly one alert goes
 * out; the caller records the failed version (R02), so nothing tries it again on its own. Every restore is checked:
 * a restore that is not healthy, or whose data is not equal to before, is its own alert and the ladder stops there.
 */
import type { Recipe } from './rehearsal/recipe.js';

/**
 * Log lines that mean a second try cannot help (C04 step 5): matched case-insensitively against the new container's
 * log only, never the failure message (it names stacks and services). `migrat` also matches "Running migrations...
 * done"; kept as a default because a false stop costs one retry and ends in the one alert, never a loop.
 */
export const DEFAULT_LADDER_STOP_PATTERNS = ['migrat', 'schema.?version', 'no longer supported', 'permission denied|EACCES'];

/** The words the one give-up alert carries (the row's text). */
export const GET_ME = 'If it still cannot be updated, then get me.';

/** One live apply with its own restore on failure, and the check of that restore. */
export interface Attempt {
  ok: boolean;
  message: string;
  /** The new container's last log lines, for the stop patterns (not the message: review P3-9). */
  logTail: string;
  /** After a failure: the old version came back healthy. false = a broken restore. */
  restoreHealthy: boolean;
  /** Data restored from a backup, compared with before it: true equal, false not, null not proven. Unset: no data was restored. */
  dataEqual?: boolean | null;
  dataDetail?: string;
  /** The updater has already alerted for this failure (a restore that failed holds the stack and escalates). */
  alerted?: boolean;
  /** The try stopped before it changed anything (no compose file, the edit refused): another try refuses the same way. */
  untouched?: boolean;
  /** Only the download failed, for a reason that passes: nothing was changed, and the updater tries again later. */
  later?: boolean;
  /** An agent's recipe the apply gate refused (it waits for the owner): nothing ran on live, so it is not a try. */
  refused?: boolean;
}

export interface LadderDeps {
  /** Who and what, for the alert and log lines: `stack/service to tag`. */
  subject: string;
  /** No recipe = the rehearsed recipe again; a recipe = the agent's. */
  attempt(recipe?: Recipe): Promise<Attempt>;
  stopPatterns: string[];
  /** C05: the agent's recipe, already replayed clean on a fresh copy; undefined = none, or the agent is off. */
  askAgent?: () => Promise<Recipe | undefined>;
  alert(text: string): Promise<void>;
  log(line: string): void;
}

export interface LadderResult {
  state: 'done' | 'gave-up' | 'restore-broken';
  attempts: number;
  last: Attempt;
}

/** The first stop pattern the log matches; a pattern that does not compile is skipped with one log line. */
export function stopPatternHit(logTail: string, patterns: string[], log: (line: string) => void): string | null {
  for (const p of patterns) {
    let re: RegExp;
    try {
      re = new RegExp(p, 'i');
    } catch (e) {
      log(`ladder stop pattern ${JSON.stringify(p)} ignored: ${(e as Error).message}`);
      continue;
    }
    if (re.test(logTail)) return p;
  }
  return null;
}

export async function runLadder(deps: LadderDeps): Promise<LadderResult> {
  const { subject } = deps;
  const notProven: string[] = [];
  let attempts = 0;
  /** Why the agent's recipe was not applied (the apply gate's words), when it was refused. */
  let waiting = '';
  /** null = go on; else the result: a broken restore ends the ladder with its own alert. */
  const checked = async (a: Attempt): Promise<LadderResult | null> => {
    if (!a.ok && a.later) {
      deps.log('ladder: the download failed, nothing was changed; tried again later');
      return { state: 'gave-up', attempts, last: a };
    }
    if (!a.ok && a.untouched) {
      await deps.alert(`Update of ${subject} was not applied: ${a.message.replace(/\.$/, '')}. Nothing was changed by this try; the stack stays on the old version.${dataLine()} Quietus will not try this version again on its own. ${GET_ME}`);
      deps.log('ladder: the try changed nothing and would refuse again; stopped');
      return { state: 'gave-up', attempts, last: a };
    }
    if (!a.ok && !a.restoreHealthy) {
      if (!a.alerted) await deps.alert(`Update of ${subject} failed and the restore did not come back healthy: ${a.message}. Nothing else is tried.`);
      deps.log(`ladder: restore did not come back healthy; stopped`);
      return { state: 'restore-broken', attempts, last: a };
    }
    if (!a.ok && a.dataEqual === false) {
      await deps.alert(`Update of ${subject} failed and the restore did not bring the data back equal (${a.dataDetail ?? 'no detail'}): ${a.message}. Nothing else is tried.`);
      deps.log(`ladder: the restored data is not equal to before; stopped`);
      return { state: 'restore-broken', attempts, last: a };
    }
    if (!a.ok && a.dataEqual === null) notProven.push(a.dataDetail ?? 'no data check for this stack');
    return null;
  };
  const tryOnce = async (recipe?: Recipe): Promise<Attempt> => {
    attempts += 1;
    return deps.attempt(recipe);
  };
  const dataLine = () => (notProven.length ? ` Data: not proven after the restore (${[...new Set(notProven)].join('; ')}).` : '');

  let a = await tryOnce();
  if (a.ok) return { state: 'done', attempts, last: a };
  const first = await checked(a);
  if (first) return first;
  const hit = stopPatternHit(a.logTail, deps.stopPatterns, deps.log);
  if (hit) deps.log(`ladder: the log matches stop pattern ${JSON.stringify(hit)}; no second try`);
  else {
    deps.log('ladder: restored; trying once more');
    a = await tryOnce();
    const again = a.ok ? null : await checked(a);
    if (again) return again;
  }
  if (!a.ok) {
    const recipe = deps.askAgent ? await deps.askAgent() : undefined;
    if (!recipe) deps.log('ladder: no agent recipe');
    else {
      const r = await deps.attempt(recipe);
      if (r.refused) {
        // Review P3: nothing ran on live. `a` stays the last live try; the count stays the live tries.
        waiting = r.message.replace(/^the agent's recipe was not applied: /, '');
        deps.log(`ladder: the agent's recipe waits for the owner's approval; not applied on live, not counted as a try (${waiting})`);
      } else {
        attempts += 1;
        deps.log('ladder: the agent found a recipe; one live apply');
        a = r;
        const agent = a.ok ? null : await checked(a);
        if (agent) return agent;
      }
    }
  }
  if (a.ok) {
    // A restore before this success whose data could not be checked still says so, once.
    if (notProven.length) await deps.alert(`Update of ${subject} worked on try ${attempts}.${dataLine()}`);
    return { state: 'done', attempts, last: a };
  }
  await deps.alert(`Update of ${subject} failed ${attempts} time${attempts === 1 ? '' : 's'} and is back on the old version: ${a.message}.${waiting ? ` The agent's recipe was not tried on live and waits for your approval (${waiting}).` : ''}${dataLine()} Quietus will not try this version again on its own. ${GET_ME}`);
  deps.log('ladder: gave up; on the old version');
  return { state: 'gave-up', attempts, last: a };
}
