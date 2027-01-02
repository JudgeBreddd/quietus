import type { ProviderEntry, QuietusSettings, StackRecord } from '../shared/types.js';
import { pendingFor, type QuietusDB } from './db.js';
import type { WorkQueueWorker } from './queue.js';
import { AGENT_COST, parseRecipe, type Recipe, type RecipeStore } from './rehearsal/recipe.js';
import type { CopySession, RehearsalRunner } from './rehearsal/runner.js';
import { runInEphemeralSandbox } from './sandbox.js';

/**
 * C05 part 2: an agent works on a rehearsal copy, never on live. The runner brings the copy up from the baseline and
 * keeps it for the session (RehearseRequest.session), the agent gets a rehearsal token for that copy only, and its
 * sandbox runs with the provider chain. A recipe it submits is replayed by Quietus on a FRESH copy from the baseline;
 * only a clean replay with a proof is stored. Everything ends in `finally`: the token is revoked, the copy is removed
 * by the runner's own `finally`, and a Quietus restart is the existing sweep (sandbox owner label, rehearsal sweep).
 */
export type SandboxRunner = typeof runInEphemeralSandbox;

export type SubmitResult = { ok: true; recipeId: string } | { ok: false; result?: string; reasons: string[] } | null;

interface Session {
  copy: CopySession;
  stack: string;
  attempts: number;
  recipeId: string | null;
  /** The replay in flight (one at a time); the session waits for it before it ends. */
  replaying: Promise<unknown> | null;
}

/** An agent provider that can run: enabled, and an api-key provider's key is set (a provider with no key is not asked). */
export function usableProviders(settings: QuietusSettings): ProviderEntry[] {
  return settings.providerChain.filter((p) => p.enabled && (p.authMode !== 'api-key' || !p.authPathOrEnv || !!process.env[p.authPathOrEnv]));
}

/** One line of at most 300 characters: a line break in it cannot start what reads as another cost line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 300);

/**
 * Review P3-2: a cost the agent declared, as the owner reads it: one line, in double quotes (its own are made
 * single), so "none; Quietus verified no data is lost" stays the agent's words.
 */
const agentCost = (declared: string): string => `the agent says this costs: "${oneLine(declared.replace(/"/g, "'"))}"`;

/** Review P3-3: how a note of the proving replay starts in the recipe's costs (a server line). */
const REPLAY_NOTE = 'the rehearsal that proved this recipe passed with a note: ';

function instructions(stack: string, service: string, copy: CopySession, api: string, maxAttempts: number): string {
  const base = `${api}/api/agent-rehearsal`;
  const u = copy.update;
  const candidate = u.newDigest?.slice(u.newDigest.indexOf('@') + 1);
  return [
    `# Quietus rehearsal session: ${stack}`,
    '',
    `The update of service \`${service}\` failed. You are working on a COPY of the stack (rehearsal \`${copy.id}\`), never on live.`,
    // p14 C: the rehearsal's own update, never the stack's pending one (which may be another service).
    candidate
      ? `The update: service \`${u.service}\` from \`${u.oldDigest}\` to \`${u.newDigest}\`. The copy runs the old image now. The digest for set-image is \`${candidate}\`; no other digest is accepted.`
      : `The update: service \`${u.service}\`, running \`${u.oldDigest}\`. Quietus has no new image digest for it, so a recipe cannot change the image and no submission can be proven in this session.`,
    `Copy containers: ${copy.services.map((s) => `\`${copy.copyName(s)}\``).join(', ')}.`,
    '',
    // p14 A: the stack file behind each path in a container. Paths only.
    'Bind mounts of the copy, as `path in the container` <- `file or folder, relative to the stack folder`:',
    ...copy.layout().flatMap((l) => [
      `- \`${l.service}\` (image \`${l.image}\`)${l.mounts.length ? ':' : ': no bind mounts'}`,
      ...l.mounts.map((m) => `  - \`${m.target}\` <- ${m.source === null ? 'outside the stack folder' : `\`${m.source}\``} (${m.kind}, ${m.editable ? 'editable' : 'not editable'})`),
    ]),
    '',
    `Every request needs \`Authorization: Bearer $QUIETUS_AGENT_TOKEN\` against \`${base}\`:`,
    '- `GET /context` (the update and the mounts above, as JSON), `GET /release-notes`, `GET /logs/<container>`',
    '- `POST /exec {container, command: [..]}`, `POST /restart {container}`',
    '- `POST /set-env {service, name, value}`, `POST /set-image {service, digest}` (recreate that service on the copy)',
    '- `GET /read-config?file=<path relative to the stack folder>`: an editable file, a file under an editable folder, or a file Compose reads (`.env`, an `env_file:` target), as the copy holds it now. Secret values come back masked.',
    '- `POST /edit-config {file, old, new}`: one line of such a file. `file` is the path relative to the stack folder (never the path in the container); `old` is the whole line exactly as read-config shows it.',
    '- `POST /reset`: puts back the baseline definition (images, env) and the copied files, and recreates the containers. It does NOT undo what you wrote into a database or into a container\'s own filesystem: do not count on it for a clean state.',
    `- \`POST /submit-recipe {v: 1, steps}\`: Quietus replays it on a fresh copy; only a clean replay is kept, and the owner approves it before it runs on live. At most ${maxAttempts} submissions.`,
    '',
    'Recipe steps: set-image {service, digest}, set-env {service, name, value}, edit-config-line {file, old, new}, exec {service, cmd}, wait-healthy {service, maxS}.',
    'If the recipe loses or resets anything of the owner\'s (data, a password, logged-in sessions), say so in `costs`: a list of plain sentences next to `steps`. The owner approves or refuses the recipe with those costs in front of them.',
    '',
    // p14 D: the real agent stopped with submissions left and asked the owner questions.
    'This session is unattended. Nobody will answer a question, now or later: do not ask one and do not wait.',
    'Stop once a submission passes. Otherwise use your submissions, and when you cannot go on, end with a final report of what blocked you.',
  ].join('\n');
}

export class AgentSessions {
  private readonly live = new Map<string, Session>();

  constructor(
    private readonly deps: {
      runner: Pick<RehearsalRunner, 'start'>;
      worker: Pick<WorkQueueWorker, 'issueRehearsalToken' | 'revokeRehearsalTokens'>;
      recipes: Pick<RecipeStore, 'save'>;
      db: Pick<QuietusDB, 'getSettings' | 'getStack'>;
      /** The agents that can run on this machine now (usableProviders). None on a helper. */
      providers: () => ProviderEntry[];
      /** What the sandbox calls Quietus (the worker's internal API URL). */
      apiBaseUrl: string;
      runSandbox?: SandboxRunner;
    },
  ) {}

  enabled(): boolean {
    return this.deps.providers().length > 0;
  }

  /** The running session on this rehearsal copy, for the rehearsal-mode routes. */
  get(rehearsalId: string): CopySession | null {
    return this.live.get(rehearsalId)?.copy ?? null;
  }

  /** Starts a session on a new copy; `done` is the stored recipe's id, or null when none passed. */
  start(req: { stack: string; service: string; newDigest?: string }): { id: string; done: Promise<string | null> } {
    const settings = this.deps.db.getSettings();
    const providers = this.deps.providers();
    if (!providers.length) throw new Error('no agent provider is enabled');
    const stack: StackRecord | undefined = this.deps.db.getStack(req.stack);
    if (!stack) throw new Error(`stack ${req.stack} not found`);
    const holder: { found: string | null } = { found: null };
    const { id, done } = this.deps.runner.start({
      stack: req.stack,
      service: req.service,
      ...(req.newDigest ? { newDigest: req.newDigest } : {}),
      session: async (copy) => {
        const s: Session = { copy, stack: req.stack, attempts: 0, recipeId: null, replaying: null };
        this.live.set(copy.id, s);
        const job = `agent-${copy.id}`;
        const token = this.deps.worker.issueRehearsalToken(req.stack, job, copy.id);
        const deadline = Date.now() + settings.agentMaxMinutes * 60_000;
        const run = this.deps.runSandbox ?? runInEphemeralSandbox;
        try {
          for (const provider of providers) {
            const left = deadline - Date.now();
            if (left <= 0 || copy.signal.aborted) break;
            const res = await run({
              settings, provider, stack, apiBaseUrl: this.deps.apiBaseUrl, agentToken: token, timeoutMs: left, signal: copy.signal,
              item: { id: job, prompt: `Quietus rehearsal ${copy.id}: find a recipe that makes the update of ${req.service} in "${req.stack}" pass on the copy.`, instructions: instructions(req.stack, req.service, copy, this.deps.apiBaseUrl, settings.agentMaxAttempts) },
            });
            // The next provider only when this one could not run at all (rate limit, no image); an agent that ran is the answer.
            if (s.recipeId || !res.providerError) break;
          }
        } finally {
          // No new submit once the token is gone; a replay already running is waited for (review P2), so it never
          // outlives the session that holds its lock and its result is this session's.
          this.deps.worker.revokeRehearsalTokens(job);
          await s.replaying?.catch(() => undefined);
          this.live.delete(copy.id);
          holder.found = s.recipeId;
        }
      },
    });
    return { id, done: done.then(() => holder.found) };
  }

  /**
   * The agent's recipe: validated (recipe.ts step types), pinned to the session's stack, replayed on a fresh copy,
   * stored with its provenAgainst only on a replay that passed (with or without notes) and proved it. Null when no session runs on this copy.
   */
  async submit(rehearsalId: string, body: unknown): Promise<SubmitResult> {
    const s = this.live.get(rehearsalId);
    if (!s) return null;
    let recipe: Recipe;
    try {
      // Review P1-1: the source and the first cost line are the server's. p14 D: what the agent declared follows,
      // marked as its own words and cut short; it changes nothing about the gate (an agent recipe always waits).
      const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const declared = (Array.isArray(b.costs) ? b.costs : []).filter((c): c is string => typeof c === 'string' && c.trim() !== '').slice(0, 5);
      recipe = parseRecipe({ ...b, stack: s.stack, provenAgainst: null, source: 'agent', costs: [AGENT_COST, ...declared.map(agentCost)] });
    } catch (e) {
      return { ok: false, reasons: [(e as Error).message] };
    }
    const max = this.deps.db.getSettings().agentMaxAttempts;
    if (s.attempts >= max) return { ok: false, reasons: [`attempt limit (${max}) reached for this session`] };
    // One replay at a time: the runner's session must not end while a replay still holds a copy.
    if (s.replaying) return { ok: false, reasons: ['a replay is already running'] };
    s.attempts += 1;
    const work = (async (): Promise<SubmitResult> => {
      const rep = await s.copy.replayFresh(recipe);
      // p14: "passed with notes" is a pass the runner proves too (the notes say how the copy was made).
      const pass = rep.result === 'passed' || rep.result === 'passed with notes';
      if (!pass || !rep.provenAgainst) {
        return { ok: false, result: rep.result, reasons: rep.reasons.length ? rep.reasons : [`the replay ${pass ? 'proved nothing (no new digest)' : rep.result}`] };
      }
      // Review P3-3: the owner approves from the recipe's costs, so the notes of the proving replay go there too.
      const notes = rep.result === 'passed with notes' ? rep.reasons.slice(0, 10).map((n) => `${REPLAY_NOTE}${oneLine(n)}`) : [];
      s.recipeId = this.deps.recipes.save({ ...recipe, costs: [...recipe.costs, ...notes], provenAgainst: rep.provenAgainst });
      return { ok: true, recipeId: s.recipeId };
    })();
    s.replaying = work;
    try {
      return await work;
    } finally {
      s.replaying = null;
    }
  }
}

/**
 * C05 step 4: the failure ladder's agent (updater.askAgent). Asked at each call (review P3): the setting
 * `agentOnFailedUpdate` (off by default) and a provider that can run; else undefined, and the ladder goes straight
 * to "get me". The owner's own start (the rehearsal route) is not gated by the setting. A session that cannot start
 * or throws (review P2: a rehearsal already running, Docker gone) is "found nothing", never a throw into the ladder.
 */
export function wireAskAgent(
  updater: { askAgent: ((stack: StackRecord, service: string) => Promise<Recipe | undefined>) | null },
  sessions: Pick<AgentSessions, 'enabled' | 'start'>,
  recipes: Pick<RecipeStore, 'get'>,
  db: Pick<QuietusDB, 'getSettings'>,
): void {
  updater.askAgent = async (stack, service) => {
    try {
      if (!db.getSettings().agentOnFailedUpdate || !sessions.enabled()) return undefined;
      const digest = pendingFor(stack, service)?.digest;
      const id = await sessions.start({ stack: stack.name, service, ...(digest ? { newDigest: digest } : {}) }).done;
      return id ? (recipes.get(id) ?? undefined) : undefined;
    } catch (e) {
      console.error(`[agent] no recipe for ${stack.name}/${service}: ${(e as Error).message}`);
      return undefined;
    }
  };
}
