import fs from 'node:fs';
import path from 'node:path';
import { activeSkip, withoutApplied } from './skips.js';
import { manualMoveFor, manualMoveLine, moveCovers } from '../shared/manual-move.js';
import { DOWNLOAD_RETRY_HOURS, findFailedUpdate, heldMessage, INTERRUPTED, INTERRUPTED_REPORTED, isFailedUpdate, isPassingDownloadError, type UpdateTarget } from '../shared/failed-update.js';
import { type Attempt, DEFAULT_LADDER_STOP_PATTERNS, runLadder } from './apply.js';
import { compareData, type DataCheck } from './data-check.js';
import { guardStack, isProtected } from './guard.js';
import { holdSentence } from '../shared/recipe-hold.js';
import type { ContainerRecord, FailedUpdate, PendingUpdate, RecipeWayOut, StackRecord } from '../shared/types.js';
import { type BackupManager, detectBackupDriver, pinRestartPolicy } from './backups.js';
import { ComposeNotStartedError, type ComposeTarget, composeArgs, RecipeUpRefusedError, stackComposeTarget, UPDATER_UP, updaterUp } from './compose-args.js';
import { backUpOnce, type ComposeEditResult, discardComposeEdit, editServiceImageTagChecked, ImageTagNotEditableError, readJailedStackFile, repoKey, resolveJailedStackFile, resolveStackComposePath, restoreComposeBackup, restoreComposeEdit, setServiceEnv, writeJailedStackFile } from './compose.js';
import { pendingFor, type QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import { OperationConflictError, OperationLockManager } from './locks.js';
import { type EscalationPayload, sendEscalationNotification } from './notify.js';
import type { PushAlerts, PushWord } from './push.js';
import { redactSecrets } from './redact.js';
import { isFloatingTag, noContainerReason, registryUpdateHeld } from './registry.js';
import { diffServiceShapes, RedeployDriftError, type ServiceShapes } from './redeploy-guard.js';
import { composeReads } from './rehearsal/recipe-copy.js';
import { containerDbKind, imageDbKind } from './rehearsal/mounts.js';
import { bare, type CostlyRecipePolicy, liveUnsupported, namedServices, type Recipe, recipeEnvNames, recipeSecrets, type RecipeStore, type ReplayDeps, replay, replayGate, staleReason } from './rehearsal/recipe.js';
import { redact } from './rehearsal/runner.js';
import { AWAKE_SESSION, isUp, requestSession, sablierGroups, UPDATE_SESSION, usesSablier } from './sablier.js';
import { runShadowDryRun, type ShadowDryRunResult } from './shadow.js';
import { decideUpdateAction, isWithinUpdateWindow } from './watchers.js';
import { NO_NETWORK } from './why.js';

export interface UpdateExecutionResult {
  ok: boolean;
  rolledBack: boolean;
  backupId: string | null;
  message: string;
  /** Set when the recipe gate held the update: nothing ran, no failure is recorded, the pending update stays. */
  held?: string;
  /** C04: the new container's last log lines (masked), for the ladder's stop patterns; not the message (P3-9). */
  logTail?: string;
  /** C04: a backup was restored over the data (restoreBackup ran and worked); unset = nothing was restored. */
  restored?: boolean;
  /** A rollback whose restore failed: applyUpdate held the stack and sent the escalation itself. */
  escalated?: boolean;
  /** C04: the ladder gave up or found a broken restore and sent its one alert; nothing else may follow it. */
  alerted?: boolean;
  /** C04 UI review P1-1: a click on a recipe with a cost that the owner has not approved (this recipe's id); nothing ran. */
  needsApproval?: string;
  /** C04 UI review P3: what the restored backup did not save ("not restored: /conf of app (reason)"), for the alerts. */
  skippedNote?: string;
  /** R33 review P2-3: the items of `skippedNote`, one per folder, so the ladder can collect them across tries. */
  notRestored?: string[];
  /**
   * c04-ui round 2 P2: applyUpdate stopped before it changed anything (no compose file, or the checked edit refused and
   * put the files back): no backup, no container touched, nothing rolled back. rolledBack stays false (no rollback ran).
   */
  untouched?: boolean;
  /** 0.2.2: only the download failed, for a reason that passes (rate limit, timeout, registry down); no container was touched. */
  passing?: boolean;
  /** Set with `passing` while tries are left: Quietus may try again by itself from this time. */
  retryAt?: string;
  /** 0.2.2: the other services on the same image that this update moved (or tried to move) with it. */
  movedToo?: string[];
}

/**
 * C04 review P1-1: the one place a failed update queues its health-fix item (the scheduler, the watcher webhook, the
 * WUD sync). Nothing is queued for a recipe hold, after the ladder's alert, or after applyUpdate's own escalation:
 * the agent queue would escalate a second time, or run an agent on a stack that is healthy on the old version. Nor for a
 * download Quietus tries again later.
 */
export function enqueueUpdateFix(db: Pick<QuietusDB, 'enqueue'>, res: UpdateExecutionResult, item: Parameters<QuietusDB['enqueue']>[0]): void {
  if (res.ok || res.held || res.alerted || res.escalated || res.retryAt) return;
  db.enqueue(item);
}

/** Who asked for the update: an owner click releases the D5 wait; every automatic path leaves it unset. */
export interface UpdateRequest {
  clicked?: boolean;
  /**
   * C04 UI review P1-1/P2-1: the recipe the owner saw and approved on the approval screen. A click replays a recipe with
   * a cost only when this is its id; another id (a newer version proven meanwhile) asks again with the new one.
   */
  approvedRecipeId?: string;
}

/** R30: what was read before a pull by tag: the tag pulled, the image it pointed at locally (null: no such tag), and the fallback image (see applyUpdate). */
interface TagBefore {
  ref: string;
  id: string | null;
  ran: string | null;
  /** Set when the tag could not be read (not "no such image"): why. `id` is then unknown, not absent. */
  unread?: string;
}

export type ShadowRunnerFn = (
  docker: DockerApi,
  stack: StackRecord,
  serviceName: string,
  newImage: string,
) => Promise<ShadowDryRunResult>;

/** What the updater needs to replay a stack's recipe on an auto-update (spec § a9); not set = recipes are ignored. */
export interface RecipeHooks {
  store: Pick<RecipeStore, 'forService' | 'has'>;
  /** The live service's running digest and compose config hash, read as a rehearsal reads them (runner.ts liveProof). */
  liveProof(stack: StackRecord, service: string, from: { imageId: string; ref: string }): Promise<{ oldDigest: string | null; composeHash: string; secrets?: string[] }>;
  policy(): CostlyRecipePolicy;
  /** C04: the stack's data counts (data-check.ts), taken before the backup and after a restore; unset = "not proven". */
  dataCheck?(stack: StackRecord): Promise<DataCheck>;
}

/** A recipe cleared to run on this update (with the stack's secrets to mask), why the update waits, or a note that it was already applied. */
export type RecipePlan = { recipe: Recipe; notice: string | null; secrets: string[] } | { hold: string; wayOut: RecipeWayOut[]; fromImage?: true } | { applied: string } | { needsApproval: string };

/** The image a service's data matches (StackUpdater.fromImage): one running image, several (mixed), or null = unknown. */
export type FromImage = { imageId: string; ref: string; live: boolean } | { mixed: string[] } | null;

/** Why no recipe can be planned or skipped for a service whose from-image is unknown or mixed (Claude, 2026-12-10). */
export function fromImageProblem(service: string, from: FromImage): string {
  return from && 'mixed' in from
    ? `${service} runs on more than one image (${from.mixed.map((i) => i.slice(0, 19)).join(', ')}); stop the extra containers so one image is left, or remove the recipe`
    : `Quietus does not know which image ${service} last ran; remove the recipe in Quietus, or start ${service} once on the host (docker compose up) on the image its data matches`;
}

/** ponytail: "serves DNS" = publishes host port 53; a DNS server on the host network is not seen. */
const servesDns = (stack: StackRecord): boolean => stack.containers.some((c) => c.ports.some((p) => p.startsWith('53->')));

/** U09: fixed words (no numbers that change), so a hold that lasts is said once. */
const NO_ROOM = 'the disk that holds the backups does not have room for this update (it needs twice the size of the last backup, or 1 GB when there is none)';
const heldKey = (stackName: string, service: string, reason: string) => `${stackName}\n${service}\n${reason}`;
/** ponytail: U06, the longest any container may stay in Docker's `starting`; a healthcheck that needs more is a setting away. */
const STARTING_CAP_SEC = 30 * 60;

export class StackUpdater {
  private windowTimer: NodeJS.Timeout | null = null;
  private windowRunning = false;
  /** The UI address put in escalations; index.ts sets it from the config. */
  publicUrl = '';
  /** R05: how a rollback that could not restore its backup reaches a person (Discord / webhook). Tests replace it. */
  escalate: (payload: EscalationPayload, word: PushWord) => Promise<void> = (payload, word) => {
    void this.push?.raise(word, payload.stackName);
    return sendEscalationNotification(this.db.getSettings(), payload, { db: this.db });
  };
  /** Alerts to a phone or browser; createApp sets it. */
  push: Pick<PushAlerts, 'raise'> | null = null;
  private recipes: RecipeHooks | null = null;
  /** C05 plugs the agent in here: its recipe for a failed unattended update, already replayed clean on a fresh copy. */
  askAgent: ((stack: StackRecord, service: string) => Promise<Recipe | undefined>) | null = null;
  /** Holds already written to the work log (stack, recipe version, reason); one note each per process. */
  private readonly heldNoted = new Set<string>();

  /** Turns recipes on, and with them the choke point every `up` asks (upGate) on the client the routes share. */
  useRecipes(hooks: RecipeHooks): void {
    this.recipes = hooks;
    this.docker.upGate = (target, service) => this.upGate(target, service);
  }

  /**
   * The recipe gate (spec § a9), asked by executeUpdate on every update: the stack's latest recipe decides. null = no
   * recipe for this service, update as before. A recipe proven for another service is not this update's; one whose
   * target the live service already runs was applied by an earlier update (the update goes ahead without it). The
   * update waits on the D5 cost gate (a protected stack always waits; an owner click
   * releases it), a step the live stack cannot take, a draft or stale recipe (provenAgainst must match the live
   * digest, the target digest and the live compose config), a recipe that no longer parses, or a live stack that
   * cannot be read.
   */
  async recipePlan(stack: StackRecord, service: string, digest: string | undefined, clicked = false, approvedRecipeId?: string): Promise<RecipePlan | null> {
    // P2-3: the newest version about THIS service; a newer recipe for another service never hides it.
    const found = this.recipes?.store.forService(stack.name, service);
    if (!this.recipes || !found) return null;
    const { recipe } = found;
    if (!recipe) return { hold: `recipe ${found.id} no longer parses`, wayOut: ['delete'] };
    // Round 5 P1-1: the one from-image decision (fromImage). Unknown or mixed refuses; it is never read as "retired".
    const from = await this.fromImage(stack, service);
    if (!from || 'mixed' in from) return { hold: fromImageProblem(service, from), wayOut: [], fromImage: true }; // its reason names the way out (host steps)
    const proven = recipe.provenAgainst;
    // C01-ui final: a proof from a run that compared an image with itself (old = new) proves nothing about a step, and
    // would read as "already applied" on that digest. The runner no longer writes one; one stored before still holds.
    if (proven && proven.oldDigest === proven.newDigest) {
      return { hold: `recipe ${found.id} was proven by a rehearsal that compared the image with itself (${proven.newDigest}), which proves nothing about an update`, wayOut: ['rehearse', 'delete'] };
    }
    let live:Awaited<ReturnType<RecipeHooks['liveProof']>> | null = null;
    if (proven) {
      try {
        live = await this.recipes.liveProof(stack, service, from);
      } catch (e) {
        // Round 4 P3-3: compose config errors can quote the stack's env; mask before it lands in recipeHold.reason.
        const msg = redactSecrets(redact(e instanceof Error ? e.message : String(e), recipeSecrets(recipe)));
        return { hold: `recipe: the live stack could not be read to check the recipe (${msg})`, wayOut: ['delete'] };
      }
      // P2-1: the recipe is about the step from its old digest to its new one. Live on the new one: already applied.
      // Live on neither: retired (P3-3: an image with no registry digest is neither). Both run without it, with a note.
      // Computed on each update, nothing is written to the store: a live service moved back to the old digest replays it.
      const now = live.oldDigest ? bare(live.oldDigest) : null;
      if (now === proven.newDigest) {
        return { applied: `recipe ${found.id} was already applied (${service} runs ${proven.newDigest}); this update runs without it` };
      }
      if (now !== proven.oldDigest) {
        return {
          applied: `recipe ${found.id} is retired: ${service} runs ${now ?? 'an image with no registry digest'}, neither the ${proven.oldDigest} it was proven from nor ${proven.newDigest}; this update runs without it`,
        };
      }
    }
    if (!proven) {
      const named = namedServices(recipe);
      const which = named.length ? `it names ${named.join(', ')}` : 'it names no service, so it holds every service of the stack';
      return { hold: `recipe is a draft no rehearsal has proven yet (${which})`, wayOut: ['rehearse', 'delete'] };
    }
    const gate = this.replayChecks(stack, service, recipe, digest, live, clicked);
    if ('hold' in gate) return gate;
    // C04 UI review P1-1: the server decides. A click replays a recipe with a cost only once the owner approved THIS
    // version on the approval screen, protected stack or not, recipeHold or not (P2-1: a newer one asks again).
    // Review P1-1 (C05): a recipe an agent wrote needs the same approval, whatever its cost list holds.
    if (clicked && (recipe.costs.length > 0 || recipe.source === 'agent') && approvedRecipeId !== found.id) return { needsApproval: found.id };
    return { recipe, notice: gate.notice, secrets: [...(live?.secrets ?? []), ...recipeSecrets(recipe)] };
  }

  /** The checks a proven recipe passes before it touches the live stack: recipePlan's, and (C04 P3-8) the agent's recipe's. */
  private replayChecks(
    stack: StackRecord,
    service: string,
    recipe: Recipe,
    digest: string | undefined,
    live: { oldDigest: string | null; composeHash: string } | null,
    clicked: boolean,
  ): { hold: string; wayOut: RecipeWayOut[] } | { notice: string | null } {
    const policy = this.recipes?.policy() ?? 'wait';
    const gate = replayGate(recipe, { policy, autoUpdate: { ok: !isProtected(stack) }, clicked });
    if (!gate.go) return { hold: `recipe ${gate.reason}`, wayOut: ['click', 'delete'] };
    if (!digest) {
      // P3-4: a click on a tag that is not the pending update, or a change outside Update.
      return {
        hold: 'recipe: this update is not the pending update the watcher reported, so there is no digest to match the recipe against until the watcher reports it',
        wayOut: ['delete'],
      };
    }
    const unsupported = liveUnsupported(recipe, service, digest);
    if (unsupported) return { hold: `recipe ${unsupported}`, wayOut: ['delete'] };
    const stale = staleReason(
      recipe,
      { oldDigest: live?.oldDigest ?? '', newDigest: digest, composeHash: live?.composeHash ?? '' },
      { now: new Date(), maxAgeH: this.db.getSettings().rehearsalMaxAgeH ?? 24 },
    );
    if (stale) return { hold: stale, wayOut: ['rehearse', 'delete'] };
    return { notice: gate.notice };
  }

  /** C04 P3-8: why the agent's recipe may not be applied live (the same checks as a stored recipe), or null. */
  private async agentRecipeRefusal(stack: StackRecord, service: string, recipe: Recipe, digest: string | undefined): Promise<string | null> {
    if (!this.recipes) return 'recipes are not on';
    const from = await this.fromImage(stack, service);
    if (!from || 'mixed' in from) return fromImageProblem(service, from);
    const live = await this.recipes.liveProof(stack, service, from).catch((e: unknown) => e as Error);
    if (live instanceof Error) return `the live stack could not be read to check the recipe (${live.message})`;
    const gate = this.replayChecks(stack, service, recipe, digest, live, false);
    return 'hold' in gate ? gate.hold.replace(/^recipe /, '') : null;
  }

  /**
   * Why an image change outside executeUpdate must not run: a recipe that would apply to this service (any hold, or a
   * cleared replay). null = no such recipe, or one already applied or retired.
   */
  /** C04 UI review P1-1: the recipe id a click must approve first (the route asks before the typed name), or null. */
  async approvalNeeded(stack: StackRecord, service: string, digest: string | undefined, approvedRecipeId: string | undefined): Promise<string | null> {
    const plan = await this.recipePlan(stack, service, digest, true, approvedRecipeId);
    return plan && 'needsApproval' in plan ? plan.needsApproval : null;
  }

  /** c04-ui round 2 P3: the recipe an update of `service` replays has a cost (the stacks list's label flag). */
  recipeCosts(stackName: string, service: string): boolean {
    return !!this.recipes?.store.forService(stackName, service)?.recipe?.costs.length;
  }

  async recipeBlocksOutsideUpdate(stack: StackRecord, service: string): Promise<string | null> {
    const plan = await this.recipePlan(stack, service, undefined, true);
    if (!plan || 'applied' in plan) return null;
    if ('hold' in plan && plan.fromImage) return plan.hold;
    return `${stack.name} has a rehearsal recipe for ${service}: change its image with Update so the recipe replays`;
  }

  /** The images the service's running containers run now, inspected: image id -> the reference it was started with. Read-only. */
  private async runningImages(stack: StackRecord, service: string): Promise<Map<string, string>> {
    const seen = new Map<string, string>();
    for (const c of stack.containers.filter((x) => x.serviceName === service)) {
      const i = await Promise.resolve()
        .then(() => this.docker.inspectContainer(c.name))
        .catch(() => null);
      if (i?.Image && i.State?.Status === 'running') seen.set(i.Image, i.Config?.Image ?? c.image);
    }
    return seen;
  }

  /**
   * Round 5 root cause: the image this service's DATA matches, decided here and nowhere else (upGate, recipePlan and
   * applyUpdate's rollback ask it; liveProof is handed its answer). The running containers of the service, inspected
   * now (and recorded); else service_images; else null, unknown. Running containers of one service on different image
   * ids are "mixed": no single answer. An exited container says nothing about the data (its update may have failed).
   * `noInspect`: the record only, no Docker call (applyUpdate for a service with no recipe). C01-ui P3-5: upGate also
   * runs outside the stack lock (file save or bulk label recreate, stack deploy, operator ups), so the record is
   * written stamped with the time before the inspect and never over a newer one (an update's own write, or a sync).
   */
  async fromImage(stack: StackRecord, service: string, opts: { noInspect?: boolean } = {}): Promise<FromImage> {
    const inspectedAt = new Date().toISOString();
    const seen = opts.noInspect ? new Map<string, string>() : await this.runningImages(stack, service);
    if (seen.size > 1) return { mixed: [...seen.keys()] };
    const [live] = [...seen];
    if (live) {
      this.db.setServiceImage(stack.name, service, live[0], live[1], inspectedAt);
      return { imageId: live[0], ref: live[1], live: true };
    }
    const stored = this.db.serviceImage(stack.name, service);
    return stored ? { ...stored, live: false } : null;
  }

  /**
   * C01 round 3, the recipe choke point (DockerClient.upGate, asked before every `up`). For each service the up would
   * recreate (one with --no-deps, else all) that has a recipe which applies (recipeBlocksOutsideUpdate), the image the
   * up would run (`compose config`, then its local image id) must be the one the container runs now; otherwise it is
   * refused and nothing starts. Covers pull-then-up, a tag edit in the compose file or a ${TAG} in .env, and the
   * agent's compose.up. The updater's own up (updaterUp) passes. A stack with no recipe row costs one SELECT and no
   * Docker call. The image it runs now is fromImage's answer (running, else the record kept through a down); unknown
   * or mixed is refused with recipePlan's words (fail closed). P2-3: the recipe is only planned when the image would change.
   */
  async upGate(target: ComposeTarget, service?: string): Promise<void> {
    if (target[UPDATER_UP] || !this.recipes?.store.has(target.stackName)) return;
    const stack = this.db.getStack(target.stackName);
    if (!stack) return;
    const images = await this.docker.composeServiceImages(target);
    for (const svc of service ? [service] : Object.keys(images)) {
      const ref = images[svc];
      // No recipe about this service: nothing to protect, no Docker call.
      if (!ref || !this.recipes?.store.forService(stack.name, svc)) continue;
      const from = await this.fromImage(stack, svc);
      const have = from && !('mixed' in from) ? from : null;
      const want = await this.docker.imageId(ref);
      if (have && want === have.imageId) continue;
      // Unknown or mixed: the same refusal recipePlan gives an Update click (fromImageProblem).
      const why = have ? await this.recipeBlocksOutsideUpdate(stack, svc) : fromImageProblem(svc, from);
      if (!why) continue;
      const now = have
        ? `the image it ${have.live ? 'runs now' : 'last ran'} (${have.imageId.slice(0, 19)})`
        : from
          ? 'one image (it runs several)'
          : 'an image Quietus has a record of (none was ever seen running)';
      throw new RecipeUpRefusedError(`Refusing to start ${stack.name}: ${svc} would run ${ref} (${want ? `image ${want.slice(0, 19)}` : 'not on the host yet'}), not ${now}. ${why}.`);
    }
  }

  /**
   * U09: why the update must not start, or null. Its backup needs room before anything is stopped: twice the size of the
   * stack's last backup, 1 GiB when it has none. A stack that takes no backup (driver none, blue/green) is not held.
   * ponytail: only the disk backups are written to; Docker's own image disk is not visible from inside the container.
   */
  private noRoom(stack: StackRecord): string | null {
    if (stack.tags.includes('blue-green') && !stack.tags.includes('protected')) return null;
    if (detectBackupDriver(stack).driver === 'none') return null;
    const last = this.db.listBackups(stack.name)[0];
    return this.backups.hasRoom(last ? last.sizeBytes * 2 : 1024 ** 3) ? null : NO_ROOM;
  }

  /** One work-log note per hold; true when this is the first time it is said. */
  private noteHeld(stack: StackRecord, service: string, reason: string): boolean {
    const key = heldKey(stack.name, service, reason);
    if (this.heldNoted.has(key)) return false;
    this.heldNoted.add(key);
    this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `Auto-update of ${service} waits: ${reason}`, details: null });
    return true;
  }

  constructor(
    private readonly db: QuietusDB,
    private readonly docker: DockerApi,
    private readonly backups: BackupManager,
    readonly stacksDir: string,
    private readonly shadowRunner: ShadowRunnerFn = runShadowDryRun,
    // ponytail: the default lock manager is private to this updater; the server passes the one its routes use (index.ts).
    private readonly locks: OperationLockManager = new OperationLockManager(),
  ) {}

  /** Round 2 P2-A: true while an operation (an update and its ladder, a restore) holds the stack's lock. */
  isStackBusy(stackName: string): boolean {
    return this.locks.isStackLocked(stackName) !== null;
  }

  startWindowScheduler(onChanged?: () => void, everyMs = 15 * 60_000): void {
    void this.resumeBackupStops(onChanged);
    this.windowTimer = setInterval(() => {
      void this.resumeBackupStops(onChanged);
      // A report the queue turned away at boot (a pending item for the stack) is retried here, not only at the next boot.
      if (this.reportInterruptedUpdates() > 0) onChanged?.();
      void this.runDueWindowedUpdates(onChanged);
    }, everyMs);
  }

  /**
   * R12: starts what a Quietus stop left stopped between "stop for the backup" and "start again". At boot and on every
   * scheduler tick, watch-only or not: it only undoes Quietus's own stop. A stack in use waits for the next tick; a
   * held stack and a container the owner stopped stay down. One try: a failure is logged and the record dropped.
   */
  async resumeBackupStops(onChanged?: () => void): Promise<void> {
    for (const name of Object.keys(this.db.backupStops())) {
      if (this.locks.isStackLocked(name)) continue;
      try {
        await this.locks.withStackLock(name, 'start-after-backup', async () => {
          const stack = this.db.getStack(name);
          const names = (this.db.backupStops()[name] ?? []).filter((n) => !stack?.operatorStopped?.[n]);
          const failed = stack && !stack.hold ? await this.startStopped(names) : [];
          this.db.setBackupStops(name, []);
          if (!stack || stack.hold || !names.length) return;
          this.db.addWorkLog({
            queueId: null,
            stackName: name,
            actor: 'quietus',
            provider: null,
            outcome: failed.length ? 'error' : 'info',
            summary: failed.length ? `Quietus stopped ${name} for a backup and could not start all of it again` : `Started ${name} again: Quietus had stopped it for a backup and was cut off`,
            details: failed.length ? failed.map((f) => `${f.name}: ${f.error}`).join('\n') : names.join(', '),
          });
          onChanged?.();
        });
      } catch (err) {
        console.warn(`[quietus] ${name}: starting it again after a backup: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async startStopped(names: readonly string[]): Promise<Array<{ name: string; error: string }>> {
    const failed: Array<{ name: string; error: string }> = [];
    for (const name of names) {
      await this.docker.containerLifecycle(name, 'start').catch((e: unknown) => void failed.push({ name, error: e instanceof Error ? e.message : String(e) }));
    }
    return failed;
  }

  /**
   * R12: the running containers to stop so an update's backup is one moment in time. None when nothing is saved, when
   * a custom command does it (it may need the app up), for the stack that serves the host's DNS (never
   * stopped) and for Quietus itself. A database that is dumped must be up for it, and another engine's files are not
   * saved at all, so those stay up.
   */
  private async toStopForBackup(stack: StackRecord): Promise<ContainerRecord[]> {
    const { driver, targetContainer } = detectBackupDriver(stack);
    if (driver === 'none' || driver === 'custom' || servesDns(stack)) return [];
    if (stack.name === 'quietus' || stack.containers.some((c) => c.name === 'quietus')) return [];
    const dumped = driver === 'postgres' || driver === 'mysql';
    return (await this.docker.listContainers()).filter(
      (c) => c.stackName === stack.name && (c.state === 'running' || c.state === 'restarting') && !(dumped && (c.name === targetContainer?.name || containerDbKind(c))),
    );
  }

  /** The stack's containers as Docker lists them now, and its Sablier groups without what the owner stopped. */
  private async sablierNow(stackName: string): Promise<{ containers: ContainerRecord[]; groups: ContainerRecord[][] }> {
    const containers = (await this.docker.listContainers()).filter((c) => c.stackName === stackName);
    const marks = this.db.getStack(stackName)?.operatorStopped ?? {};
    return { containers, groups: sablierGroups(containers.filter((c) => !marks[c.name])) };
  }

  /** Starts a whole Sablier group on one timer and waits until it is ready; without Sablier's help, through Docker. */
  private async wakeGroup(stack: StackRecord, group: readonly ContainerRecord[], duration: string): Promise<void> {
    const url = this.db.getSettings().sablierUrl;
    let why = '';
    if (url) {
      try {
        return await requestSession(url, group.map((c) => c.name), { duration, wait: true });
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
    }
    const down = (await this.docker.listContainers()).filter((c) => !isUp(c) && group.some((g) => g.name === c.name));
    const failed = await this.startStopped(down.map((c) => c.name));
    for (const f of failed) why += `${why ? '; ' : ''}${f.name}: ${f.error}`;
    if (why) this.sablierNote(stack.name, `Waking ${stack.name}: ${url ? 'Sablier did not do it, so Quietus started it through Docker' : 'not all of it started'}`, why);
    if (down.length > failed.length) await this.waitForHealthy(stack, '', stack.startupGraceSec);
  }

  private sablierNote(stackName: string, summary: string, details: string | null = null): void {
    this.db.addWorkLog({ queueId: null, stackName, actor: 'quietus', provider: null, outcome: 'info', summary, details });
  }

  /**
   * 0.2.3: runs an update with the Sablier group of its services awake, then hands the group back. A recreated container
   * loses its Sablier timer while its siblings keep theirs, so the database would go to sleep alone under a running app:
   * one new session for all of them after the update puts them back on one timer. A group that slept gets Sablier's
   * default session, one that was awake AWAKE_SESSION. A single container that was awake is left as it was: nothing says
   * it had a timer at all, and a new one would stop a game server somebody is playing on.
   */
  private async whileAwake<T>(stack: StackRecord, services: readonly string[], run: (stack: StackRecord) => Promise<T>): Promise<T> {
    if (!stack.containers.some(usesSablier)) return run(stack);
    const groups = (await this.sablierNow(stack.name)).groups
      .filter((g) => g.some((c) => services.includes(c.serviceName)))
      .map((members) => ({ members, slept: !members.some(isUp) }))
      .filter((g) => g.slept || g.members.length > 1);
    if (!groups.length) return run(stack);
    this.locks.note(stack.name, { step: 'waking the app' });
    for (const g of groups) await this.wakeGroup(stack, g.members, UPDATE_SESSION);
    try {
      // The record too: the ladder reads the stack from it. No sleep mark is left, or a new version that crashes reads as asleep.
      this.db.clearAsleep(stack.name, groups.flatMap((g) => g.members.map((c) => c.name)));
      this.db.upsertDiscoveredContainers(await this.docker.listContainers());
      return await run(this.db.getStack(stack.name) ?? stack);
    } finally {
      // Never the update's outcome: it is over, and what is wrong here is only said.
      await this.handBack(stack.name, groups).catch((err: unknown) => this.sablierNote(stack.name, `Giving ${stack.name} back to Sablier failed`, err instanceof Error ? err.message : String(err)));
    }
  }

  private async handBack(stackName: string, groups: ReadonlyArray<{ members: ContainerRecord[]; slept: boolean }>): Promise<void> {
    // Held after a failed restore: a session would start what was left stopped on purpose.
    if (this.db.getStack(stackName)?.hold) return;
    const url = this.db.getSettings().sablierUrl;
    for (const { members, slept } of groups) {
      const names = members.map((c) => c.name);
      let why: string | null = null;
      if (url) {
        try {
          await requestSession(url, names, slept ? {} : { duration: AWAKE_SESSION });
          this.sablierNote(stackName, slept ? `${names.join(', ')} slept before the update; Sablier puts them back to sleep` : `${names.join(', ')} share one Sablier timer again after the update`);
          continue;
        } catch (err) {
          why = err instanceof Error ? err.message : String(err);
        }
      }
      if (slept) {
        // The apps first, their database last.
        const dbLast = [...members].sort((a, b) => Number(Boolean(containerDbKind(a))) - Number(Boolean(containerDbKind(b))));
        for (const c of dbLast) await this.docker.containerLifecycle(c.name, 'stop');
        this.db.markAsleep(stackName, names);
        this.sablierNote(stackName, `${names.join(', ')} slept before the update; Quietus put them back to sleep`, why);
      } else if (why) this.sablierNote(stackName, `${names.join(', ')} may not go to sleep together until the next visit`, why);
    }
  }

  /** The Sablier groups with a part asleep while another part is up. */
  halfAsleep(containers: readonly ContainerRecord[]): ContainerRecord[][] {
    return sablierGroups(containers).filter((g) => g.some((c) => !isUp(c)) && g.some(isUp));
  }

  /**
   * 0.2.3: an app that fails while a part of its Sablier group (its database) sleeps needs that part, not an agent.
   * True when the group was woken. False leaves the failure to the usual path: nothing sleeps, watch-only is on, or it
   * was already woken less than an hour ago and that did not last.
   */
  async wakeHalfAsleep(stack: StackRecord): Promise<boolean> {
    if (!stack.containers.some(usesSablier) || this.db.getSettings().watchOnly) return false;
    if (Date.now() - (this.wokenAt.get(stack.name) ?? 0) < 3600_000) return false;
    try {
      return await this.locks.withStackLock(stack.name, 'wake', async () => {
        const half = this.halfAsleep((await this.sablierNow(stack.name)).groups.flat());
        if (!half.length) return false;
        this.wokenAt.set(stack.name, Date.now());
        for (const g of half) {
          await this.wakeGroup(stack, g, AWAKE_SESSION);
          const up = g.filter(isUp).map((c) => c.name).join(', ');
          this.sablierNote(stack.name, `Woke ${g.filter((c) => !isUp(c)).map((c) => c.name).join(', ')}: it slept while ${up} was running and failing without it`);
        }
        return true;
      });
    } catch (err) {
      if (!(err instanceof OperationConflictError)) this.sablierNote(stack.name, `Waking ${stack.name} failed`, err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private readonly wokenAt = new Map<string, number>();

  stopWindowScheduler(): void {
    if (this.windowTimer) clearInterval(this.windowTimer);
  }

  /**
   * Run at boot, before anything can start an update, and on every scheduler tick: a record still 'interrupted' on a
   * stack no operation holds was cut off by a Quietus stop (a running update holds the stack lock). Queues one
   * health-fix item per stack naming every such service, and marks the records reported (they still block an
   * automatic retry), so they are not queued again. When the queue hands back a different item (one already pending
   * for the stack, or the 24 h limit), the records stay 'interrupted' and the next tick tries again. Returns how many
   * items it queued.
   */
  reportInterruptedUpdates(): number {
    let queued = 0;
    for (const stack of this.db.listStacks()) {
      if (this.locks.isStackLocked(stack.name)) continue;
      if (stack.hold) continue; // R05: the hold is the report; these are queued once it is cleared
      if (stack.operatorStopped) continue; // R11: an agent fix could start a stack the owner stopped; reported once it starts
      const failed = stack.failedUpdates ?? [];
      const cut = failed.filter((f) => f.message === INTERRUPTED);
      if (cut.length === 0) continue;
      const list = cut.map((f) => `${f.serviceName} to ${f.tag}`).join(', ');
      const baks = this.leftoverEditBackups(stack, cut);
      const summary =
        `Update of ${list} was cut off by a Quietus stop; check ${cut.length === 1 ? 'the service' : 'these services'}. Quietus will not try ${cut.length === 1 ? 'that tag' : 'those tags'} again on its own.` +
        (baks.length ? ` The tag edit may still be in place; its backup beside the compose file is ${baks.join(', ')} (restore it by hand if so, then delete it: it can hold secrets).` : '');
      const item = this.db.enqueue({
        stackName: stack.name,
        containerName: cut.length === 1 ? (stack.containers.find((c) => c.serviceName === cut[0]!.serviceName)?.name ?? null) : null,
        kind: 'health-fix',
        summary,
        payload: { interrupted: cut },
      });
      if (item?.summary !== summary) continue;
      queued += 1;
      this.db.updateStack(stack.name, {
        failedUpdates: failed.map((f) => (f.message === INTERRUPTED ? { ...f, message: INTERRUPTED_REPORTED } : f)),
      });
    }
    return queued;
  }

  /**
   * R05 P3: the .bak files of the compose file and .env written since the cut-off update started (a crash between the
   * tag edit and its end leaves one). Named, not restored: the crash may have come after the container was recreated
   * on the new tag, and the same .bak pattern is used by operator file edits.
   */
  private leftoverEditBackups(stack: StackRecord, cut: Array<{ failedAt: string }>): string[] {
    const composePath = resolveStackComposePath(this.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return [];
    const dir = path.dirname(composePath);
    // Only the exact names updateServiceImageTag writes (<compose file or .env>.<ISO stamp>.bak), stamped between the
    // start of the cut-off update and this process's start: a .bak written after the restart is an operator's save.
    const since = Math.min(...cut.map((f) => Date.parse(f.failedAt))) - 1000;
    const bootedAt = Date.now() - process.uptime() * 1000;
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = new RegExp(`^(?:${esc(path.basename(composePath))}|\\.env)\\.(\\d{4}-\\d{2}-\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})-(\\d{3})Z\\.bak$`);
    try {
      return fs
        .readdirSync(dir)
        .filter((n) => {
          const m = name.exec(n);
          const at = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
          return at >= since && at <= bootedAt;
        })
        .sort();
    } catch {
      return [];
    }
  }

  async runDueWindowedUpdates(onChanged?: () => void, now = new Date()): Promise<number> {
    if (this.windowRunning) return 0;
    this.windowRunning = true;
    let ran = 0;
    try {
      // R14: every service's pending update, one at a time; the stack is read again before each (the last one changed it).
      const due = this.db.listStacks().flatMap((s) => (s.pendingUpdates ?? []).map((p) => [s.name, p.serviceName] as const));
      for (const [name, serviceName] of due) {
        const stack = this.db.getStack(name);
        const pending = pendingFor(stack, serviceName);
        if (!stack || !pending) continue;
        const decision = decideUpdateAction(stack, {
          containerName: pending.containerName,
          image: '',
          currentTag: pending.currentTag,
          newTag: pending.newTag,
          semverDiff: pending.semverDiff,
          watcher: pending.watcher,
        });
        if (decision !== 'auto-update') continue;
        // C02: a protected stack's update waits for a human; refused (and logged) once when it arrived, skipped quietly here.
        if (!guardStack(stack, 'auto-update', 'scheduler').ok) continue;
        const win = isWithinUpdateWindow(stack.tags, now);
        if (!win.allowed) continue;
        // R02: a tag that already failed is never tried again automatically (a newer tag or a manual update is the retry),
        // except a download that failed for a passing reason, once its wait is over.
        if (isFailedUpdate(stack, { serviceName: pending.serviceName, tag: pending.newTag, digest: pending.digest })) continue;

        let res: UpdateExecutionResult;
        try {
          res = await this.locks.withStackLock(stack.name, 'scheduled-update', () => this.executeUpdate(stack, pending.serviceName, pending.newTag, pending.digest));
          // The recipe gate held it (one work-log note, written by executeUpdate): the pending update waits for the owner.
          if (res.held) continue;
        } catch (err) {
          // Another operation holds the stack: leave the pending update for the next tick.
          if (err instanceof OperationConflictError) continue;
          res = { ok: false, rolledBack: false, backupId: null, message: err instanceof Error ? err.message : String(err) };
        }
        ran += 1;
        enqueueUpdateFix(this.db, res, {
          stackName: stack.name,
          containerName: pending.containerName,
          kind: 'health-fix',
          summary: `Scheduled-window auto-update ${pending.currentTag} -> ${pending.newTag} failed: ${res.message}. Quietus will not try ${pending.newTag} again on its own.`,
          payload: { ...pending, error: res.message },
        });
      }
      if (ran > 0 && onChanged) onChanged();
    } finally {
      this.windowRunning = false;
    }
    return ran;
  }

  /**
   * Updates one service and rolls back on failure; the one way any caller updates an image (scheduler, webhook, WUD
   * sync, the owner's Update click). First the recipe gate (recipePlan): a hold returns `held` before anything is
   * touched or recorded (automatic callers get one work-log note; a click gets the reason back), and a cleared recipe
   * is replayed around the recreate. The update is then recorded as failed ('interrupted') before it starts, so a
   * Quietus restart mid-update is never retried on its own; a failure (returned or thrown) replaces that with its
   * message and prunes backups to the retention count; a success removes this service's record (R02).
   */
  async executeUpdate(stack: StackRecord, serviceName: string, newTag: string, digest?: string, req: UpdateRequest = {}): Promise<UpdateExecutionResult> {
    // A stack hold (R05) beats a recipe: nothing is planned, replayed or noted on a held stack.
    const hold = this.db.getStack(stack.name)?.hold;
    if (hold) return { ok: false, rolledBack: false, backupId: null, message: heldMessage(stack.name, hold) };
    // The service's own container gives the tag it runs; another service's is never borrowed. Held when other services
    // run but this one has no container: the reason goes on the pending row (and one work-log note), the scheduler skips
    // it quietly, nothing is recorded. A stack that is down (no containers at all) updates; applyUpdate decides the pin
    // without a container, and the recipe gate compares with the image it last ran.
    if (stack.containers.length && !stack.containers.some((c) => c.serviceName === serviceName)) {
      const why = noContainerReason(serviceName, stack.name);
      // Quietus's own registry row for a service that is gone is dropped, not held: held, it would sit on the stack for
      // good (nothing clears it while the service is gone). The check makes it again
      // if the service runs again. Only a watcher's row is held.
      const own = pendingFor(this.db.getStack(stack.name), serviceName);
      if (own?.watcher === 'registry') {
        this.db.clearPendingUpdate(stack.name, serviceName);
        this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `${why}; its registry pending update was dropped`, details: null });
        return { ok: false, rolledBack: false, backupId: null, message: why, held: why };
      }
      if (!req.clicked) this.noteHeld(stack, serviceName, why);
      this.setRecipeHold(stack.name, serviceName, { reason: why, wayOut: [] });
      return { ok: false, rolledBack: false, backupId: null, message: why, held: why };
    }
    // C03, the one choke point for every caller (scheduler, webhook, WUD sync, the owner's click): a pending update from
    // Quietus's own registry check is applied only with its digest (applyUpdate pins it and pulls repo@digest, so the
    // local tag never moves and a rollback starts the old image). A caller with no digest (a webhook for the same tag)
    // takes the pending one; with none at all, updating would pull by tag: held. Nothing is recorded, so the next tick
    // asks again quietly.
    const pending = pendingFor(this.db.getStack(stack.name), serviceName);
    if (!digest && pending?.watcher === 'registry' && pending.newTag === newTag) {
      digest = pending.digest;
      if (!digest) {
        const why = registryUpdateHeld(newTag);
        return { ok: false, rolledBack: false, backupId: null, message: why, held: why };
      }
    }
    const target: UpdateTarget = { serviceName, tag: newTag, digest };
    // What moves with this service must be free to move: its owner's skip or a data move by hand counts here too.
    const mates = await this.mates(stack, serviceName);
    const blocked = this.mateBlock(stack.name, target, mates, req.clicked === true);
    if (blocked) {
      if (!req.clicked) this.noteHeld(stack, serviceName, blocked);
      this.setRecipeHold(stack.name, serviceName, { reason: blocked, wayOut: [] });
      return { ok: false, rolledBack: false, backupId: null, message: blocked, held: blocked };
    }
    const plan = await this.recipePlan(stack, serviceName, digest, req.clicked === true, req.approvedRecipeId);
    if (plan && 'hold' in plan) {
      // C01-ui P3-6: the reason and its way out, said once (the UI's hold line is the same sentence).
      const said = holdSentence(plan.hold, plan.wayOut);
      const first = !req.clicked && this.noteHeld(stack, serviceName, said);
      this.setRecipeHold(stack.name, serviceName, { reason: plan.hold, wayOut: plan.wayOut });
      const waits = () => Boolean(this.db.getStack(stack.name)?.pendingUpdates?.some((p) => p.serviceName === serviceName && p.recipeHold?.wayOut.includes('click')));
      if (first && plan.wayOut.includes('click')) void this.push?.raise('approval', stack.name, waits);
      return { ok: false, rolledBack: false, backupId: null, message: said, held: said };
    }
    if (plan && 'needsApproval' in plan) {
      // Not a hold: nothing is written; the owner's approval screen shows this recipe and its costs.
      const said = `recipe ${plan.needsApproval} has a cost: approve it on the approval screen to run it`;
      return { ok: false, rolledBack: false, backupId: null, message: said, held: said, needsApproval: plan.needsApproval };
    }
    // U02: every unclicked update (webhook, WUD sync, scheduler) ends here in watch-only; nothing is recorded, so it runs once acting is on.
    if (!req.clicked && this.db.getSettings().watchOnly) {
      this.setRecipeHold(stack.name, serviceName, null);
      this.db.wouldHave(stack.name, `updated ${serviceName} to ${newTag}${digest ? ` (${digest.replace(/^sha256:/, '').slice(0, 12)})` : ''}`, 'The update stays pending. Click Update to install it now, or let Quietus act by itself on the Overview page.', null);
      const why = 'watch-only is on, so Quietus does not update by itself';
      return { ok: false, rolledBack: false, backupId: null, message: why, held: why };
    }
    const noRoom = this.noRoom(stack);
    if (noRoom) {
      this.setRecipeHold(stack.name, serviceName, { reason: noRoom, wayOut: [] });
      if (!req.clicked && this.noteHeld(stack, serviceName, noRoom)) {
        await this.escalate({ stackName: stack.name, tier: stack.tier, apiTier: stack.apiTier, reason: `The update of ${serviceName} to ${newTag} waits: ${noRoom}. Nothing was stopped; it runs by itself once there is room.`, uiUrl: this.publicUrl }, 'no-room').catch(() => undefined);
      }
      return { ok: false, rolledBack: false, backupId: null, message: noRoom, held: noRoom };
    }
    this.heldNoted.delete(heldKey(stack.name, serviceName, NO_ROOM)); // the next time the disk fills is news again
    this.setRecipeHold(stack.name, serviceName, null);
    if (plan && 'applied' in plan) {
      this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `Update of ${serviceName}: ${plan.applied}`, details: null });
    }
    // 0.2.2: a download that failed for a passing reason is tried again by itself, a few times. A click is not counted.
    const tries = (findFailedUpdate(this.db.getStack(stack.name) ?? stack, target)?.tries ?? 0) + (req.clicked ? 0 : 1);
    const waitHours = DOWNLOAD_RETRY_HOURS[Math.max(tries - 1, 0)];
    // What moves with it is recorded with it: cut off or thrown, its own row must not start the same update again.
    const matesBefore = (this.db.getStack(stack.name)?.failedUpdates ?? []).filter((f) => mates.includes(f.serviceName));
    for (const s of [serviceName, ...mates]) this.setFailedUpdate(stack.name, { ...target, serviceName: s }, INTERRUPTED);
    let res: UpdateExecutionResult;
    // What moved with it shares the outcome: a failed version is not tried again through the other service's row.
    const others = (): UpdateTarget[] => (res.movedToo ?? []).map((s) => ({ ...target, serviceName: s }));
    try {
      const replays = plan && 'recipe' in plan ? plan : undefined;
      // C04: an unattended update that replays a rehearsed recipe climbs the failure ladder; an owner click is one try.
      res = await this.whileAwake(stack, [serviceName, ...mates], (awake) =>
        replays && !req.clicked ? this.ladder(awake, serviceName, newTag, digest, replays, waitHours !== undefined) : this.applyUpdate(awake, serviceName, newTag, digest, replays, !req.clicked),
      );
      // R33: outside the ladder (whose alert appends it) the failure itself names what the restored backup did not hold:
      // this message is the failed-update record, the click's answer and the queued fix's summary.
      if (!res.alerted && res.skippedNote && !(replays && !req.clicked)) res = { ...res, message: `${res.message}. Backup: ${res.skippedNote}.` };
    } catch (err) {
      const said = err instanceof Error ? err.message : String(err);
      for (const s of mates) this.setFailedUpdate(stack.name, { ...target, serviceName: s }, said);
      await this.recordFailedUpdate(stack, target, said);
      await this.tellProtected(stack, target, said, req);
      throw err;
    }
    // One that did not move after all keeps the records it had.
    const stayed = mates.filter((s) => !res.movedToo?.includes(s));
    if (stayed.length) {
      const now = this.db.getStack(stack.name)?.failedUpdates ?? [];
      this.db.updateStack(stack.name, { failedUpdates: [...now.filter((f) => !stayed.includes(f.serviceName)), ...matesBefore.filter((f) => stayed.includes(f.serviceName))] });
    }
    if (res.ok) {
      try {
        for (const t of [target, ...others()]) this.setFailedUpdate(stack.name, t, null);
      } catch (err) {
        // The update is live and healthy; only its record could not be cleared (it stays 'interrupted').
        console.error(`[quietus] ${stack.name}: clearing the update record of ${serviceName} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (res.passing && waitHours !== undefined) {
      const inTime = `about ${waitHours} hour${waitHours === 1 ? '' : 's'}`;
      const said = `${res.message.trim().replace(/\.$/, '')}. Nothing was changed.`;
      res = { ...res, message: req.clicked ? said : `${said} Quietus tries again in ${inTime}.`, retryAt: new Date(Date.now() + waitHours * 3600_000).toISOString() };
      for (const t of [target, ...others()]) this.setFailedUpdate(stack.name, t, res.message, { retryAt: res.retryAt, tries });
      // A click's failure is logged by the route; an automatic one is only said here.
      if (!req.clicked) {
        this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `Could not download ${serviceName} ${newTag}; nothing was changed. Quietus tries again in ${inTime}.`, details: res.message });
      }
    } else {
      const move = manualMoveLine(res.logTail ?? '');
      if (move) res = { ...res, message: `${res.message.trim().replace(/\.$/, '')}. It needs a manual move first: ${move}` };
      for (const t of others()) this.setFailedUpdate(stack.name, t, res.message, move ? { manualMove: move } : {});
      await this.recordFailedUpdate(stack, target, res.message, move);
      if (!res.alerted && !res.escalated && (await this.tellProtected(stack, target, res.message, req))) res = { ...res, alerted: true };
    }
    return res;
  }

  /** 0.3.1: no agent looks at a protected stack, so the owner hears of an update Quietus tried by itself and that failed. */
  private async tellProtected(stack: StackRecord, target: UpdateTarget, message: string, req: UpdateRequest): Promise<boolean> {
    if (req.clicked || !isProtected(stack)) return false;
    const reason = redactSecrets(`The update of ${target.serviceName} to ${target.tag} failed: ${message.trim().replace(/\.$/, '')}. Quietus does not try this version again by itself.`);
    this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'error', summary: reason, details: null }); // also with no alert channel set
    await this.escalate({ stackName: stack.name, tier: stack.tier, apiTier: stack.apiTier, reason, uiUrl: this.publicUrl }, 'update-failed').catch(() => undefined);
    return true;
  }

  /**
   * C04 steps 4 and 5: applyUpdate under the ladder (apply.ts). Each try restores on failure; the restore is then
   * checked here: the old version healthy, and when a backup was restored, the data counts equal to before the backup.
   * The agent (C05) is not wired yet. Returns the last try's result; executeUpdate records a failure (R02) as before.
   */
  private async ladder(stack: StackRecord, serviceName: string, newTag: string, digest: string | undefined, plan: { recipe: Recipe; notice: string | null; secrets: string[] }, retriesDownload = false): Promise<UpdateExecutionResult> {
    const subject = `${stack.name}/${serviceName} to ${newTag}`;
    const fresh = () => this.db.getStack(stack.name) ?? stack;
    const note = (summary: string, details: string | null = null) =>
      this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary, details: details && redactSecrets(redact(details, plan.secrets)) });
    // The same rule applyUpdate uses: a blue/green stack takes no backup, so no data is restored and none is counted.
    const backsUp = !(stack.tags.includes('blue-green') && !stack.tags.includes('protected'));
    const check = async (): Promise<DataCheck> => {
      const hook = this.recipes?.dataCheck;
      if (!hook) return { notProven: 'no data check is set up' };
      return hook.call(this.recipes, fresh()).catch((e: unknown) => ({ notProven: `the data check could not run (${e instanceof Error ? e.message : String(e)})` }));
    };
    let res: UpdateExecutionResult = { ok: false, rolledBack: false, backupId: null, message: 'not tried' };
    // R33 review P2-3: what any try's rollback left unrestored, each folder once; a later try that fails before a
    // restore (or throws) has no note of its own, and the alert and the result still name these.
    const leftOut = new Set<string>();
    const withLeftOut = (r: UpdateExecutionResult): UpdateExecutionResult =>
      r.ok || !leftOut.size ? r : { ...r, notRestored: [...leftOut], skippedNote: `not restored: ${[...leftOut].join('; ')}` };
    const grace = stack.startupGraceSec;
    /**
     * Round 2 P2-B, C04 UI review P2-3: the old version is not healthy (or a try threw, or the rollback did not put it
     * all back). Held BEFORE runLadder's alert, so the monitor queues no health-fix after the grace window, and the
     * alert carries the returned line: held, why it may be fine, and Clear hold as the way back. Never cleared on its
     * own. A failed restore already set its own hold (with the restart pins); that one is kept.
     */
    const holdBroken = (why: string, slow: boolean): string => {
      if (this.db.getStack(stack.name)?.hold) return '';
      const way = slow
        ? `It may only be slow to start (it was given ${grace} s): check it, then Clear hold to let Quietus act on this stack again`
        : 'Check it, then Clear hold to let Quietus act on this stack again';
      const reason = redactSecrets(redact(`Update of ${subject} failed and the restore did not come back healthy: ${why}. ${way}.`, plan.secrets));
      try {
        this.db.setStackHold(stack.name, { reason, since: new Date().toISOString() });
      } catch (e) {
        note(`Update of ${subject}: holding the stack failed: ${e instanceof Error ? e.message : String(e)}`);
        return '';
      }
      return `. The stack is held. ${way}`;
    };
    const tryOnce = async (recipe: Recipe | undefined): Promise<Attempt> => {
      // P3-10: each try reads the stack record again (the rollback before it changed its containers).
      const now = fresh();
      if (recipe) {
        // P3-8: the agent's recipe passes the same gate as a stored one (cost, live support, age, compose hash).
        const why = await this.agentRecipeRefusal(now, serviceName, recipe, digest);
        // p14 review P2-1: `res` stays the last live try's (its message, backup id and skipped note are what gets
        // returned, recorded as the failed version and alerted); nothing ran here.
        if (why) return { ok: false, message: `the agent's recipe was not applied: ${why}`, logTail: '', restoreHealthy: true, refused: true };
      }
      const before = backsUp ? await check() : null;
      res = await this.applyUpdate(now, serviceName, newTag, digest, recipe ? { recipe, notice: null, secrets: [...plan.secrets, ...recipeSecrets(recipe)] } : plan, true);
      for (const item of res.notRestored ?? (res.skippedNote ? [res.skippedNote.replace(/^not restored: /, '')] : [])) leftOut.add(item);
      if (res.ok) return { ok: true, message: res.message, logTail: '', restoreHealthy: true };
      const a: Attempt = { ok: false, message: res.message, logTail: res.logTail ?? '', restoreHealthy: res.rolledBack };
      // c04-ui round 2 P2: nothing was changed, so nothing to hold or restore; the ladder ends with "nothing was changed".
      if (res.untouched) return { ...a, restoreHealthy: true, untouched: true };
      if (res.passing && retriesDownload) return { ...a, restoreHealthy: true, later: true };
      // Not rolled back: the restore failed (applyUpdate held the stack and escalated: P3-7) or did not put everything back.
      if (!res.rolledBack) return res.escalated ? { ...a, alerted: true } : { ...a, message: a.message + holdBroken(a.message, false) };
      if (!(await this.waitForHealthy(fresh(), serviceName, grace))) return { ...a, restoreHealthy: false, message: a.message + holdBroken(a.message, true) };
      // P2-2: compared only when a backup was restored; a failure before the container was touched restored nothing.
      if (!res.restored || !before) return a;
      const after = 'data' in before ? await check() : before;
      if (!('data' in before) || 'notProven' in after) {
        const why = 'notProven' in after ? after.notProven : 'no data check';
        note(`Data check after the restore of ${serviceName}: not proven`, why);
        return { ...a, dataEqual: null, dataDetail: why };
      }
      const cmp = compareData(before.data, after.data);
      if (cmp.equal === null) {
        // P2-3: only file counts differ.
        // ponytail: the counts are taken after the rollback's up and health wait, so an app that writes on boot (logs,
        // pid or lock files, SQLite -wal) differs; that is "not proven", never "not equal". Ceiling: count right after
        // restoreBackup while the service is still stopped, against counts read from the backup itself.
        const why = `file counts changed, which an app that writes on boot also does: ${cmp.detail}`;
        note(`Data check after the restore of ${serviceName}: not proven`, why);
        return { ...a, dataEqual: null, dataDetail: why };
      }
      note(`Data check after the restore of ${serviceName}: ${cmp.equal ? 'equal to before' : 'NOT equal to before'}`, cmp.detail);
      return { ...a, dataEqual: cmp.equal, dataDetail: cmp.detail };
    };
    const ask = this.askAgent;
    const result = await runLadder({
      subject,
      stopPatterns: this.db.getSettings().ladderStopPatterns ?? DEFAULT_LADDER_STOP_PATTERNS,
      attempt: async (recipe): Promise<Attempt> => {
        try {
          return await tryOnce(recipe);
        } catch (e) {
          // P2-4: a try that throws (the backup, the record) leaves the stack in a state nobody checked: stop, one alert.
          const msg = `the try stopped with an error, the stack was not checked after it: ${e instanceof Error ? e.message : String(e)}`;
          res = { ok: false, rolledBack: false, backupId: null, message: msg };
          return { ok: false, message: msg + holdBroken(msg, false), logTail: '', restoreHealthy: false };
        }
      },
      ...(ask ? { askAgent: () => ask(fresh(), serviceName) } : {}),
      alert: async (text) => {
        // P2-6: res.message can quote the stack's env (compose errors, pull errors): masked like every recipe line.
        // C04 UI review P3: what the restored backup did not save is said in the alert (backup.skipped).
        const said = withLeftOut(res).skippedNote;
        const t = redactSecrets(redact(said ? `${text} Backup: ${said}.` : text, plan.secrets));
        note(`Alert: ${t}`);
        await this.escalate({ stackName: stack.name, tier: stack.tier, apiTier: stack.apiTier, reason: t, uiUrl: this.publicUrl }, 'update-failed').catch(() => undefined);
      },
      log: (line) => note(`Update of ${subject}: ${line}`),
    });
    // P1-1: a give-up or a broken restore has had its one alert. The callers queue nothing after it (enqueueUpdateFix),
    // and the monitor queues nothing during it (the stack lock) or after a broken one (the hold above, or applyUpdate's).
    return result.state === 'done' ? withLeftOut(res) : { ...withLeftOut(res), alerted: true };
  }

  /**
   * C01 round 3: the hold reason on the stack's pending update (the API state the UI reads), so a hold is visible for as
   * long as it lasts, not only as a work-log note. Only on the pending update of this service; null clears it.
   */
  private setRecipeHold(stackName: string, serviceName: string, hold: { reason: string; wayOut: RecipeWayOut[] } | null): void {
    const pending = pendingFor(this.db.getStack(stackName), serviceName);
    if (!pending) return;
    if (!hold && !pending.recipeHold) return;
    if (hold && pending.recipeHold?.reason === hold.reason && JSON.stringify(pending.recipeHold.wayOut) === JSON.stringify(hold.wayOut)) return;
    const next: PendingUpdate = { ...pending };
    delete next.recipeHold;
    // The same reason keeps its first time, so the UI can say since when it waits.
    if (hold) next.recipeHold = { ...hold, at: pending.recipeHold?.reason === hold.reason ? pending.recipeHold.at : new Date().toISOString() };
    this.db.updateStack(stackName, { pendingUpdate: next });
  }

  /**
   * Replaces this service's failed-update record (null removes it), leaving other services' records alone. A manual move
   * stays until an update it stands before has worked: a fix of the old line, or a try of a newer version, does not end it.
   */
  private setFailedUpdate(stackName: string, target: UpdateTarget, message: string | null, more: Pick<FailedUpdate, 'retryAt' | 'tries' | 'manualMove'> = {}): void {
    const all = this.db.getStack(stackName)?.failedUpdates ?? [];
    const others = all.filter((f) => f.serviceName !== target.serviceName || (f.manualMove && !(message === null ? moveCovers(f, target.serviceName, target.tag) : f.tag === target.tag)));
    const move = all.find((f) => f.serviceName === target.serviceName && f.tag === target.tag)?.manualMove;
    const mine = message === null ? [] : [{ serviceName: target.serviceName, tag: target.tag, ...(target.digest ? { digest: target.digest } : {}), failedAt: new Date().toISOString(), message, ...(move ? { manualMove: move } : {}), ...more }];
    this.db.updateStack(stackName, { failedUpdates: [...others, ...mine] });
  }

  /** An agent's report on an update it did not make: when it says the data has to be moved by hand, that is kept like a failed try. */
  noteManualMove(stackName: string, target: UpdateTarget, report: string): void {
    const move = manualMoveLine(report);
    const stack = this.db.getStack(stackName);
    if (!move || !stack) return;
    this.setFailedUpdate(stackName, target, findFailedUpdate(stack, target)?.message ?? `Not installed: ${move}`, { manualMove: move });
  }

  /** A worker or a one-time migration on the app's own image belongs to the same version. A database keeps its own (its data decides), and so does a service with its own recipe. */
  private movesAlong(stack: StackRecord, serviceName: string, image: string): boolean {
    return !imageDbKind(image) && !stack.containers.some((c) => c.serviceName === serviceName && containerDbKind(c)) && !this.recipes?.store.forService(stack.name, serviceName);
  }

  /** The services an update of this one moves with it, read from the compose files before anything is written. */
  private async mates(stack: StackRecord, serviceName: string): Promise<string[]> {
    if (!stack.containers.some((c) => c.serviceName !== serviceName)) return [];
    const composePath = resolveStackComposePath(this.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) return [];
    // Unreadable: the edit asks Compose again and refuses by itself.
    const images = await this.docker.composeServiceImages(stackComposeTarget(this.stacksDir, stack, composePath)).catch((): Record<string, string> => ({}));
    return Object.keys(images).filter((s) => s !== serviceName && images[s] === images[serviceName] && this.movesAlong(stack, s, images[s]!));
  }

  /** Why a service on the same image may not move to this tag, if one may not. The owner's click on a service that waits for the same manual move goes on: that click is the way to say the data was moved. */
  private mateBlock(stackName: string, target: UpdateTarget, mates: string[], clicked: boolean): string | null {
    const stack = this.db.getStack(stackName);
    if (!stack) return null;
    const ownMove = clicked && manualMoveFor(stack, target.serviceName, target.tag);
    for (const s of mates) {
      const along = `${s} runs the same image, so it moves to ${target.tag} together with ${target.serviceName}`;
      if (activeSkip(stack, s, target.tag)) return `${along}, and that version is skipped for ${s}. Offer it again there first`;
      const move = ownMove ? undefined : manualMoveFor(stack, s, target.tag);
      if (move) return `${along}, and ${s} needs a manual move first: ${move.manualMove}`;
    }
    return null;
  }

  private async recordFailedUpdate(stack: StackRecord, target: UpdateTarget, message: string, manualMove?: string | null): Promise<void> {
    this.setFailedUpdate(stack.name, target, message, manualMove ? { manualMove } : {});
    await this.backups.pruneRetention(stack);
  }

  private async applyUpdate(stack: StackRecord, serviceName: string, newTag: string, digest?: string, plan?: { recipe: Recipe; notice: string | null; secrets: string[] }, byItself = false): Promise<UpdateExecutionResult> {
    const composePath = resolveStackComposePath(this.stacksDir, stack.name, stack.composeFile, stack.composeOverride);
    if (!composePath) {
      return { ok: false, rolledBack: false, untouched: true, backupId: null, message: `Compose file not found for stack "${stack.name}"` };
    }
    const target = stackComposeTarget(this.stacksDir, stack, composePath);

    // Round 5 P2-1: the updater writes service_images itself: the new image once its up ran, this one again when a
    // rollback puts the old compose (and the backup's data) back, so a sync that saw the new container during the
    // health wait cannot leave "already applied" behind on old data. A service with no recipe is not inspected (no
    // Docker call an update without a recipe never made); its record is still kept right for a recipe added later.
    const fromBefore = await this.fromImage(stack, serviceName, { noInspect: !this.recipes?.store.forService(stack.name, serviceName) });
    /** The other services on the same image that move with this one (set once the edit is kept), and what they ran. */
    let others: Array<{ service: string; from: FromImage; previous: string | null; ran: string | null }> = [];
    // R22 round 1: the image this service runs now becomes its previous image once the new one is up (a fact recorded
    // here, never guessed from backups); a rollback puts the old previous back, so a failed image is never kept as one.
    const previousBefore = this.db.previousImage(stack.name, serviceName);
    const recordFrom = () => {
      if (fromBefore && !('mixed' in fromBefore)) this.db.setServiceImage(stack.name, serviceName, fromBefore.imageId, fromBefore.ref);
      else this.db.forgetServiceImage(stack.name, serviceName);
      this.db.setPreviousImage(stack.name, serviceName, previousBefore);
      for (const o of others) {
        if (o.from && !('mixed' in o.from)) this.db.setServiceImage(stack.name, o.service, o.from.imageId, o.from.ref);
        else this.db.forgetServiceImage(stack.name, o.service);
        this.db.setPreviousImage(stack.name, o.service, o.previous);
      }
    };
    const targetContainer = stack.containers.find((c) => c.serviceName === serviceName);
    const ranBefore = (fromBefore && !('mixed' in fromBefore) ? fromBefore.imageId : null) ?? targetContainer?.imageId ?? null;
    const currentTag = targetContainer?.currentTag ?? 'unknown';
    const isBlueGreen = stack.tags.includes('blue-green') && !stack.tags.includes('protected');
    // C03: pin only a digest-only update (same tag, new image) of a floating tag, by the one shared rule, so the pinned
    // ref still floats (imageFloats) and is checked again. A version bump, or a version tag rebuilt under the same name,
    // writes the plain tag and pulls by tag even when the watcher sent a digest, and drops a digest already pinned.
    // currentTag has any @sha256 stripped (DockerClient.listContainers). No container (a stack that is down) is not "no
    // pin": a floating tag with a digest still pins, else the pull by tag moves the local tag and a rollback restarts the
    // image that just failed. ponytail: without a container the compose file's own tag is not read (a ${VAR} tag needs
    // the .env plan), so a digest-carrying bump to a floating tag pins too; that ref floats and is checked again.
    // A digest from Quietus's own registry pending update for this tag pins whatever the floating list says now: the owner
    // may have taken the tag off the list since the check, and a pull by tag would move the local tag. That one ref can
    // then read 'pinned' (imageFloats false) until it is put back on the list: the owner's change, not this rule's.
    const pending = pendingFor(this.db.getStack(stack.name), serviceName);
    const fromRegistry = !!digest && pending?.watcher === 'registry' && pending.newTag === newTag && pending.digest === digest;
    const sameTag = targetContainer ? currentTag === newTag : true;
    const pin = digest && sameTag && (fromRegistry || isFloatingTag(newTag, this.db.getSettings().floatingTags)) ? digest : undefined;

    // 1. R04: edit compose/.env (one .bak), kept only when Compose resolves the service to <its repo>:<newTag> and no
    // other service moved. A refusal (or `compose config` failing) restores the files before any backup is taken;
    // the scheduled path queues it for a person or the agent.
    let edit: Awaited<ReturnType<typeof editServiceImageTagChecked>>;
    try {
      edit = await editServiceImageTagChecked(composePath, serviceName, newTag, () => this.docker.composeServiceImages(target), {
        ...(pin ? { digest: pin } : {}),
        together: (s, image) => this.movesAlong(stack, s, image),
      });
    } catch (err) {
      if (!(err instanceof ImageTagNotEditableError) && !(err instanceof ComposeNotStartedError)) throw err;
      return { ok: false, rolledBack: false, untouched: true, backupId: null, message: err.message };
    }
    const movedToo = edit.movedToo;
    for (const s of movedToo) {
      others.push({ service: s, from: await this.fromImage(stack, s, { noInspect: true }), previous: this.db.previousImage(stack.name, s), ran: stack.containers.find((c) => c.serviceName === s)?.imageId ?? null });
    }
    // R30: an update with no pin pulls by tag, and that pull can move a local tag: with a floating tag, the very tag
    // the old compose file names. Read here, once the edit is kept (a refused edit asks Docker nothing) and before any
    // pull: where the tag about to be pulled points now, and the one image the service runs. Whatever fails after the
    // pull, pointTagBack undoes only what the pull did to that tag. Read-only: nothing is recorded, fromBefore is not
    // changed. `ran` is only the fallback for a tag that did not exist locally, and only when the old compose file
    // names the same tag (nothing running, or replicas on different images: none).
    let tagBefore: TagBefore | null = null;
    if (!pin) {
      const runningNow = await this.runningImages(stack, serviceName);
      tagBefore = { ref: edit.pullRef, id: null, ran: sameTag && runningNow.size === 1 ? ([...runningNow.keys()][0] ?? null) : null };
      // imageId answers null only for Docker's "no such image". Any other error leaves where the tag pointed unknown:
      // it is then never re-tagged (it may be one the owner moved by hand), and the rollback says so.
      try {
        tagBefore.id = await this.docker.imageId(edit.pullRef);
      } catch (err) {
        tagBefore.unread = err instanceof Error ? err.message : String(err);
      }
    }
    // C03: the digest the service ran before a pinned update, for the work log: once the old tag has moved, a rollback
    // by hand pulls repo@<this digest>. Read-only; a failed read only leaves it out.
    const previousDigest =
      pin && targetContainer
        ? ((await this.docker.imageRepoDigests(targetContainer.name).catch(() => [])).find((d) => repoKey(d) === repoKey(edit.newImage)) ?? null)
        : null;

    let backupId: string | null = null;

    const valid = await this.docker.composeConfigValidate(target);
    if (!valid.ok) {
      restoreComposeEdit(edit);
      return {
        ok: false,
        rolledBack: true,
        backupId,
        movedToo,
        message: `Compose validation failed after editing ${serviceName} -> ${newTag}: ${valid.error}`,
      };
    }

    // 2. Pull new image before touching the live container
    this.locks.note(stack.name, { step: 'downloading the new version' });
    try {
      await this.docker.pullImage(edit.pullRef);
    } catch (err) {
      restoreComposeEdit(edit);
      const why = err instanceof Error ? err.message : String(err);
      // `killed`: the pull ran into its own time limit (DockerClient.pullImage).
      const passing = (err as { killed?: boolean } | null)?.killed === true || isPassingDownloadError(why, edit.pullRef);
      return {
        ok: false,
        rolledBack: true,
        backupId,
        movedToo,
        message: `Image pull failed for ${edit.pullRef}: ${why}`,
        ...(passing ? { passing } : {}),
      };
    }

    // 2b. Optional shadow dry-run: boot newImage in an isolated network before touching live containers
    if (stack.tags.includes('shadow-dry-run')) {
      this.locks.note(stack.name, { step: 'trying the new version on its own first' });
      const shadow = await this.shadowRunner(this.docker, stack, serviceName, edit.newImage);
      // R30: the dry run's pull moved the local tag too; the live container is untouched, but its next `up` would not be.
      const tagBack = shadow.ok ? null : await this.pointTagBack(tagBefore, serviceName);
      const tagNote = tagBack?.failed ?? tagBack?.done;
      this.db.addWorkLog({
        queueId: null,
        stackName: stack.name,
        actor: 'quietus',
        provider: null,
        outcome: shadow.ok ? 'info' : 'error',
        summary: shadow.summary,
        details: [shadow.logs ? shadow.logs.slice(0, 3000) : '', tagNote ?? ''].filter(Boolean).join('\n') || null,
      });
      if (!shadow.ok) {
        restoreComposeEdit(edit);
        return {
          ok: false,
          rolledBack: !tagBack?.failed,
          backupId,
          movedToo,
          message: tagBack?.failed
            ? `Shadow dry-run failed; the live container is untouched, but ${tagBack.failed}: ${shadow.summary}`
            : `Shadow dry-run failed; live stack untouched: ${shadow.summary}`,
        };
      }
    }

    // 4. Recreate service, check it kept its settings (R03b), verify health
    // `touched`: the services a composeUp got past its own refusals for. While it is empty the live containers are
    // untouched, so a failure here must not restore data over them (data written since the backup would be lost).
    const touched: string[] = [];
    let project = stack.name;
    let before: ServiceShapes = new Map();
    // Read while the service still runs as it did (the stop below would mark every replica stopped). A failed read is
    // thrown inside the try below, with nothing stopped and no backup taken.
    let shapeErr: { err: unknown } | null = null;
    const ports = new Map<string, number[]>();
    const readPorts = async (service: string, list: ContainerRecord[]) => {
      const live = list.find((c) => c.serviceName === service && c.state === 'running');
      ports.set(service, live ? await this.docker.listeningPorts(live.name).catch(() => []) : []);
    };
    await readPorts(serviceName, stack.containers);
    /** What this update recreates, in order: one-time jobs (a migration) first, then the service, then its workers. */
    let order = [serviceName];
    let jobs: string[] = [];
    const workers = new Map<string, ServiceShapes>();
    try {
      project = composeArgs(target)[1] ?? stack.name;
      before = await this.docker.serviceShape(project, serviceName);
      if (movedToo.length) {
        const now = (await this.docker.listContainers()).filter((c) => c.stackName === stack.name);
        const running = (s: string) => now.some((c) => c.serviceName === s && (c.state === 'running' || c.state === 'restarting'));
        for (const s of [serviceName, ...movedToo]) if (await this.isOneTimeJob(stack.name, now.filter((c) => c.serviceName === s))) jobs.push(s);
        for (const s of movedToo.filter(running)) {
          await readPorts(s, now);
          workers.set(s, await this.docker.serviceShape(project, s));
        }
        // One that is stopped, asleep or was never started gets the new version in the file and is not started here.
        order = [...jobs, ...(jobs.includes(serviceName) ? [] : [serviceName]), ...workers.keys()];
      }
    } catch (err) {
      shapeErr = { err };
    }

    // 3. Pre-update backup for stateful stacks. R12: the apps are stopped first, so the backup is one moment in time and
    // nothing written after it is lost by a rollback. The pull and the dry run are done: the stop lasts only as long as
    // the backup and the swap. `stopped`: what this update still has to start again, kept in the database too.
    let stopped: ContainerRecord[] = [];
    const startAgain = async (list: ContainerRecord[]): Promise<Array<{ name: string; error: string }>> => {
      const failed = await this.startStopped(list.map((c) => c.name));
      stopped = stopped.filter((c) => !list.includes(c) || failed.some((f) => f.name === c.name));
      this.db.setBackupStops(stack.name, stopped.map((c) => c.name));
      return failed;
    };
    if (!isBlueGreen && !shapeErr) {
      try {
        stopped = await this.toStopForBackup(stack);
        this.locks.note(stack.name, { step: 'backing up the data', stopped: stopped.map((c) => c.name) });
        if (stopped.length) this.db.setBackupStops(stack.name, stopped.map((c) => c.name)); // before the first stop
        for (const c of stopped) await this.docker.containerLifecycle(c.name, 'stop');
        backupId = (await this.backups.createBackup(stack, currentTag))?.id ?? null;
        // 0.3.1: nobody watches this one, so without a way back it does not start.
        if (!backupId && byItself && isProtected(stack)) throw new Error(`${stack.name} is protected and no backup of it was made, so Quietus does not update it by itself`);
      } catch (err) {
        restoreComposeEdit(edit);
        const tagBack = await this.pointTagBack(tagBefore, serviceName);
        const down = stopped.length ? await startAgain(stopped) : [];
        // Tried and said here: the record is for a stop Quietus did not live to undo.
        this.db.setBackupStops(stack.name, []);
        const also = [...(tagBack?.failed ? [tagBack.failed] : []), ...down.map((f) => `${f.name} was stopped for the backup and did not start again: ${f.error}`)];
        if (!also.length) throw err;
        throw new Error(`${err instanceof Error ? err.message : String(err)}; ${also.join('; ')}`, { cause: err });
      }
    }

    // A recipe (recipePlan cleared it): its file steps change the live stack folder just before the recreate, its
    // exec and wait-healthy steps run once the service is healthy. Any failure rolls back, the edited files included.
    // Review P1-1: each file's bytes from before sit once in `edit.backups` (the tag edit may hold the same `.env`); this
    // maps each file name a recipe step edited to the backup that step added (null: the edit held one already).
    const recipeFiles = new Map<string, string | null>();
    /** Exec steps that ran on live: a rollback cannot undo them, so its note names them. */
    const execsRan: string[] = [];
    let stackDir = '';
    // Every recipe line and reason: the stack's own env secrets (as a rehearsal masks them), then credential pairs.
    const mask = (l: string): string => redactSecrets(redact(l, plan?.secrets ?? []));
    const runRecipe = async (phase: 'before-up' | 'after-up'): Promise<void> => {
      if (!plan) return;
      const lines: string[] = [];
      const setEnv = (name: string, value: string) => setServiceEnv(composePath, serviceName, name, value, edit);
      const r = await replay(plan.recipe, null, this.liveRecipeDeps(stack, stackDir, edit, recipeFiles, execsRan, mask, lines, plan.recipe, setEnv), (l) => lines.push(mask(l)), phase);
      // A step's reason can quote its command line: masked like the exec output.
      const reason = r.ok ? '' : mask(r.reason);
      if (!r.ok) lines.push(reason);
      if (lines.length) {
        this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: r.ok ? 'info' : 'error', summary: `Recipe ${phase} steps on ${serviceName}: ${r.ok ? 'done' : 'failed'}`, details: lines.join('\n').slice(-3000) });
      }
      if (!r.ok) throw new Error(`Recipe failed, update rolled back: ${reason}`);
    };
    try {
      if (shapeErr) throw shapeErr.err;
      this.locks.note(stack.name, { step: 'starting the new version' });
      // The rest of the stack is up before the new version starts, as it always was. One that cannot start yet (it
      // shares the network of the updated service) is tried again below.
      await startAgain(stopped.filter((c) => !order.includes(c.serviceName)));
      if (plan) {
        const args = composeArgs(target);
        const i = args.indexOf('--project-directory');
        stackDir = i >= 0 ? (args[i + 1] as string) : path.join(this.stacksDir, stack.name);
        if (plan.notice) this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `Recipe for ${serviceName}: ${plan.notice}`, details: null });
        await runRecipe('before-up');
      }
      // The before-shape's image is the image the data matches. A stopped replica (the exited leftover a failed rollback
      // up left) takes a running replica's image (C01-ui P3-3); when none runs, fromImage's answer (the record); with
      // neither, its own ref stays, the only evidence there is (P3-4).
      const runningImage = [...before.values()].find((s) => !s.stopped)?.image;
      const known = runningImage ?? (fromBefore && !('mixed' in fromBefore) ? fromBefore.ref : undefined);
      if (known) for (const s of before.values()) if (s.stopped) s.image = known;
      for (const s of order) {
        touched.push(s);
        try {
          await this.docker.composeUp(updaterUp(target), s);
        } catch (err) {
          if (err instanceof ComposeNotStartedError) touched.pop();
          throw err;
        }
        stopped = stopped.filter((c) => c.serviceName !== s); // its containers are the new ones now
        if (jobs.includes(s)) {
          this.locks.note(stack.name, { step: `waiting for ${s} to finish` });
          await this.waitForJob(stack, s);
          this.locks.note(stack.name, { step: 'starting the new version' });
        }
      }
      const sidecars = [...stopped];
      for (const f of await startAgain(sidecars)) {
        // Its network was the replaced container's: only a recreate brings it back.
        const c = sidecars.find((x) => x.name === f.name)!;
        await this.docker.composeUp(updaterUp(target), c.serviceName).catch((e: unknown) => {
          throw new Error(`${c.name} was stopped for the backup and did not start again: ${f.error}; ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        });
        stopped = stopped.filter((x) => x !== c);
        this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'info', summary: `Recreated ${c.serviceName}: it could not start again after the backup`, details: f.error });
      }
      this.db.setBackupStops(stack.name, []);
      // Bookkeeping: a failed image lookup never fails the update (the sync records the new container once it runs).
      const newId = await Promise.resolve()
        .then(() => this.docker.imageId(edit.newImage))
        .catch(() => null);
      if (newId) this.db.setServiceImage(stack.name, serviceName, newId, edit.newImage);
      if (ranBefore && ranBefore !== newId) this.db.setPreviousImage(stack.name, serviceName, ranBefore);
      for (const o of others.filter((x) => order.includes(x.service))) {
        if (newId) this.db.setServiceImage(stack.name, o.service, newId, edit.newImage);
        if (o.ran && o.ran !== newId) this.db.setPreviousImage(stack.name, o.service, o.ran);
      }
      // Nothing to compare when the service had no containers yet.
      // R31: a variable the recipe itself sets (or renames in an env file) was asked for; any other name is still drift.
      const envFile = (rel: string): boolean => {
        try {
          return composeReads(composeArgs(target), stackDir, rel, serviceName);
        } catch {
          return false;
        }
      };
      const asked = plan ? recipeEnvNames(plan.recipe, serviceName, envFile) : new Set<string>();
      const unasked = (m: ServiceShapes): ServiceShapes => new Map([...m].map(([k, s]) => [k, { ...s, envNames: s.envNames.filter((n) => !asked.has(n)) }]));
      const drift = before.size ? diffServiceShapes(unasked(before), unasked(await this.docker.serviceShape(project, serviceName)), { ignoreImage: true }) : [];
      for (const [s, was] of workers) if (was.size) drift.push(...diffServiceShapes(was, await this.docker.serviceShape(project, s), { ignoreImage: true }).map((d) => `${s}: ${d}`));
      if (drift.length) {
        throw new RedeployDriftError(`Recreating ${stack.name}/${serviceName} changed settings the update did not ask for: ${drift.join('; ')}`);
      }
      this.locks.note(stack.name, { step: 'checking that the new version is healthy' });
      for (const s of [serviceName, ...workers.keys()]) {
        const healthy = await this.waitForHealthy(stack, s, stack.startupGraceSec, undefined, ports.get(s));
        if (!healthy) throw new Error(`Health check failed for ${stack.name}/${s} after updating to ${newTag}`);
      }
      await runRecipe('after-up');
    } catch (err) {
      // 5. Rollback compose + recipe file edits + backup
      this.locks.note(stack.name, { step: 'it failed; putting the old version back' });
      const unrestored = this.restoreEdits(stack.name, edit, recipeFiles);
      const msg = (err instanceof Error ? err.message : String(err)) + (unrestored.length ? `; recipe edits NOT undone in ${unrestored.join(', ')}` : '');
      const recreated = touched.length > 0;
      // R30: before any `up` of the old compose file (the plain rollback, blue/green, the database-first one, or a later
      // `up` by anyone when the container was never touched), the pulled tag points where it did before the pull.
      const tagBack = await this.pointTagBack(tagBefore, serviceName);
      // C04: the new container's last lines, read before the rollback replaces it (the ladder's stop patterns).
      const newName = (this.db.getStack(stack.name) ?? stack).containers.find((c) => c.serviceName === serviceName)?.name;
      // P3-9: the log only; the message names the stack, service and steps, which a stop pattern must not match.
      const logTail =
        recreated && newName
          ? mask(
              await Promise.resolve()
                .then(() => this.docker.getContainerLogs(newName, 100))
                .catch(() => ''),
            )
          : '';
      if (!recreated) {
        const down = await startAgain(stopped);
        this.db.setBackupStops(stack.name, []);
        if (down.length) {
          const text = down.map((f) => `${f.name}: ${f.error}`).join('; ');
          this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'error', summary: `${stack.name} was stopped for a backup and did not start again`, details: text });
          return { ok: false, rolledBack: false, backupId, message: `${msg} (rollback incomplete: stopped for the backup and not started again: ${text})`, movedToo };
        }
        this.db.addWorkLog({
          queueId: null,
          stackName: stack.name,
          actor: 'quietus',
          provider: null,
          outcome: tagBack?.failed ? 'error' : 'rolled-back',
          summary: tagBack?.failed
            ? `Update of ${serviceName} to ${newTag} refused before the container was touched; compose file restored, but the pulled image tag was NOT put back`
            : `Update of ${serviceName} to ${newTag} refused before the container was touched; compose file restored`,
          details: msg + (tagBack ? `\n${tagBack.failed ?? tagBack.done}` : ''),
        });
        return { ok: false, rolledBack: !tagBack?.failed, backupId, movedToo, message: tagBack?.failed ? `${msg} (rollback incomplete: ${tagBack.failed})` : msg };
      }
      // r01b P2-C: the failed update may have removed the only container that mounted another project's volume
      // (allowed until now because a container of ours mounted it). The rollback puts back what ran before, so the
      // volumes this service mounted before the update count as confirmed for this one `up`; nothing is stored.
      const mountedBefore = [before, ...workers.values()].flatMap((m) => [...m.values()]).flatMap((s) => s.mounts.flatMap((m) => /^volume:(.+) -> /.exec(m)?.slice(1, 2) ?? []));
      const rollbackTarget = mountedBefore.length ? { ...target, confirmedVolumes: [...(target.confirmedVolumes ?? []), ...mountedBefore] } : target;
      // What the rollback could not put back: exec steps act on data, a restore is the only undo.
      const execNote = (dataNote: string) => (plan ? `\nRecipe exec steps that ran and were NOT undone: ${execsRan.length ? execsRan.join('; ') : 'none'}; ${dataNote}` : '');
      const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
      let upErr: string | null | undefined; // undefined: the old image is not up yet
      // Back on the old image, in the same order: what the update recreated, and the service itself.
      const back = order.filter((s) => s === serviceName || touched.includes(s));
      const upOld = async (): Promise<string | null> => {
        // One that fails (the old migration, run again) does not keep the others down.
        const down: string[] = [];
        for (const s of back) {
          const failed = await this.docker
            .composeUp(updaterUp(rollbackTarget), s)
            .then(() => (jobs.includes(s) ? this.waitForJob(stack, s) : undefined))
            .then(() => null, errText);
          if (failed) down.push(back.length > 1 ? `${s}: ${failed}` : failed);
        }
        return down.join('; ') || null;
      };
      let restored = false;
      let skippedNote: string | undefined;
      let dataNotRestored: string[] = []; // review P2-3: the items of skippedNote
      let left: string[] = []; // R33: folders the restore check refused, left as they are
      const noteLeft = (l: string[] | void) => ((left = l ?? []), null);
      if (backupId) {
        // R05: a restore that failed leaves data partly old, partly new. Never start the stack on it: stop it and say so.
        // Usually the updated service stays stopped during the restore and the `up` below recreates it on the old image.
        // When that service is the database the dump goes into, it is recreated on the old image FIRST, so the dump is
        // loaded into the old version, never into the new one that is about to be thrown away.
        const backup = this.db.listBackups(stack.name).find((b) => b.id === backupId);
        const dbService =
          backup && (backup.driver === 'postgres' || backup.driver === 'mysql')
            ? (backup.target?.service ?? detectBackupDriver(stack).targetContainer?.serviceName)
            : undefined;
        let restoreErr: string | null;
        if (dbService === serviceName) {
          upErr = await this.docker.composeUp(updaterUp(rollbackTarget), serviceName).then(() => null, errText);
          if (upErr) restoreErr = `recreating ${serviceName} on ${currentTag} before loading the dump failed: ${upErr}`;
          else {
            restoreErr = (await this.waitForHealthy(stack, serviceName, stack.startupGraceSec))
              ? await this.backups.restoreBackup(stack, backupId, { leaveRefused: true }).then(noteLeft, errText)
              : `${serviceName} on the old image ${currentTag} did not become healthy, so the dump was not loaded into it`;
          }
        } else {
          restoreErr = await this.backups.restoreBackup(stack, backupId, { leaveStopped: back, leaveRefused: true }).then(noteLeft, errText);
        }
        if (restoreErr) {
          this.db.setBackupStops(stack.name, []); // held below: nothing of it is started again on its own
          // The stack that serves the host's DNS is never stopped: stopping it cut the server's DNS and
          // with it the alert below. It is brought up on the old image instead, held and escalated.
          const dns = servesDns(stack);
          let state: string;
          if (dns) {
            if (upErr === undefined) upErr = await upOld();
            state = upErr
              ? `the stack serves DNS, so it was not stopped, but starting ${serviceName} on ${currentTag} failed: ${upErr}`
              : `the stack serves DNS, so it was left running on ${currentTag} (its data may be partly from ${newTag}); check it`;
          } else {
            const stopErr = await this.docker.composeStop(target).then(
              () => null,
              (e: unknown) => (e instanceof Error ? e.message : String(e)),
            );
            state = stopErr ? `stopping the stack failed too: ${stopErr}` : 'the stack is stopped, not started on mixed data';
          }
          recordFrom();
          const summary = `Rollback of ${serviceName} after failed update to ${newTag} FAILED: backup ${backupId.slice(0, 8)} did not restore; ${state}`;
          const details = `${msg}\nRestore: ${restoreErr}` + (tagBack?.failed ? `\nAlso: ${tagBack.failed}` : '') + execNote(`data NOT restored from backup ${backupId}`);
          this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'rollback-failed', summary, details });
          // The hold keeps every automatic path (updates, the agent, the queue) off the stack until an operator clears it;
          // the escalation below is the alert, and no agent item is queued for it.
          // P2-3: the restart policies the restore pinned stay in the hold, and every container the stop above left
          // stopped is pinned too, so a Docker restart does not start the stack on mixed data.
          // The containers come from the project label with `docker ps -a`, not from the last scan, so none is missed. One
          // still running with a restart policy, or a pin that failed, is said loudly: a Docker restart may start it.
          const policies = { ...(this.db.getStack(stack.name)?.hold?.restartPolicies ?? {}) };
          const since = new Date().toISOString();
          let holdReason = summary;
          const writeHold = () => this.db.setStackHold(stack.name, { reason: holdReason, since, restartPolicies: { ...policies } });
          const pinProblems: string[] = [];
          try {
            writeHold();
            // A DNS stack is meant to keep running: nothing is pinned.
            for (const c of dns ? [] : await this.docker.composeProjectMembers(project)) {
              if (c.state === 'running' || c.state === 'restarting') {
                const policy = await this.docker.restartPolicy(c.name).catch(() => 'unknown');
                if (policy !== 'no') pinProblems.push(`${c.name} is still ${c.state} with restart policy ${policy}`);
                continue;
              }
              await pinRestartPolicy(this.docker, c.name, policies, writeHold).catch((e: unknown) => void pinProblems.push(`setting the restart policy of ${c.name} to no failed: ${errText(e)}`));
            }
          } catch (err) {
            pinProblems.push(`setting the hold or listing the containers of project ${project} failed: ${errText(err)}`);
          }
          if (pinProblems.length) {
            const pinMsg = `The stack is held, but Docker may still start it on mixed data: ${pinProblems.join('; ')}. Stop these containers by hand.`;
            console.error(`[quietus] ${stack.name}: ${pinMsg}`);
            holdReason = `${summary}. ${pinMsg}`;
            try {
              writeHold();
            } catch {
              // the work-log row below still says it
            }
            this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'error', summary: `Hold after failed rollback of ${serviceName} is incomplete`, details: pinMsg });
          }
          // One escalation, whoever started the update; a failed send must not hide the result.
          await this.escalate({ stackName: stack.name, tier: stack.tier, apiTier: stack.apiTier, reason: summary, workLogSummary: summary, workLogDetails: details, uiUrl: this.publicUrl }, 'rollback-failed').catch(
            () => undefined,
          );
          return { ok: false, rolledBack: false, backupId, logTail, movedToo, escalated: true, message: `${msg} (rollback failed: backup ${backupId.slice(0, 8)} did not restore: ${restoreErr}; ${state})` };
        }
        restored = true;
        dataNotRestored = [...(backup?.skipped ?? []).map((k) => `${k.destination} of ${k.service} (${k.reason})`), ...left];
        if (dataNotRestored.length) skippedNote = `not restored: ${dataNotRestored.join('; ')}`;
      }
      const recipeNote = execNote(backupId ? `data restored from backup ${backupId}` : `no backup was taken${isBlueGreen ? ' (blue/green)' : ''}, data not restored`);
      if (upErr === undefined) upErr = await upOld();
      // After the rollback's up (failed or not): a sync listing from here on sees the old container or none.
      recordFrom();
      // "Rolled back" is only said once the container matches its before-shape again (image included).
      const notRestored = upErr
        ? [`rollback up failed: ${upErr}`]
        : before.size
          ? diffServiceShapes(before, await this.docker.serviceShape(project, serviceName).catch(() => new Map()), { ignoreImage: false })
          : [];
      if (!upErr) {
        for (const [s, was] of workers) {
          if (was.size && touched.includes(s)) notRestored.push(...diffServiceShapes(was, await this.docker.serviceShape(project, s).catch(() => new Map()), { ignoreImage: false }).map((d) => `${s}: ${d}`));
        }
      }
      // R30: the shape compares image references, and the reference is the same whichever image the tag points at.
      if (tagBack?.failed) notRestored.push(tagBack.failed);
      // R12: what was stopped for the backup and is still down; the updated service itself came back with the `up` above.
      const rest = stopped.filter((c) => !back.includes(c.serviceName));
      if (rest.length) notRestored.push(...(await startAgain(rest)).map((f) => `${f.name} was stopped for the backup and did not start again: ${f.error}`));
      this.db.setBackupStops(stack.name, []);
      this.db.addWorkLog({
        queueId: null,
        stackName: stack.name,
        actor: 'quietus',
        provider: null,
        outcome: notRestored.length ? 'rollback-failed' : 'rolled-back',
        summary: notRestored.length
          ? `Rollback of ${serviceName} to ${currentTag} after failed update to ${newTag} did NOT restore everything`
          : `Rolled back ${serviceName} to ${currentTag} after failed update to ${newTag}`,
        details: (notRestored.length ? `${msg}\nNot restored: ${notRestored.join('; ')}` : msg) + (tagBack?.done ? `\n${tagBack.done}` : '') + recipeNote,
      });
      return {
        ok: false,
        rolledBack: notRestored.length === 0,
        backupId,
        logTail,
        movedToo,
        restored,
        ...(skippedNote ? { skippedNote, notRestored: dataNotRestored } : {}),
        message: notRestored.length ? `${msg} (rollback incomplete: ${notRestored.join('; ')})` : msg,
      };
    }
    // R05 P3: the update is healthy. Bookkeeping stays out of the rollback above (a good update is never rolled back
    // or recorded as failed for it): the success is written first, a failed prune is its own error in the work log,
    // and the edit's .bak goes last, even when the database write throws.
    // A throw here would reach executeUpdate's catch and record this healthy, live update as a failed tag: each step
    // is caught and logged instead (to the console when the work log itself is what fails).
    const step = async (what: string, fn: () => unknown) => {
      try {
        await fn();
      } catch (err) {
        const details = err instanceof Error ? err.message : String(err);
        try {
          this.db.addWorkLog({ queueId: null, stackName: stack.name, actor: 'quietus', provider: null, outcome: 'error', summary: `${what} after the update of ${serviceName} to ${newTag} failed`, details });
        } catch {
          console.error(`[quietus] ${stack.name}: ${what} after the update of ${serviceName} to ${newTag} failed: ${details}`);
        }
      }
    };
    await step('Clearing the pending update', () => {
      this.db.clearPendingUpdate(stack.name, serviceName);
      // Another service's row goes only when it names what was just installed: a newer version stays offered.
      for (const s of movedToo) if (pendingFor(this.db.getStack(stack.name), s)?.newTag === newTag) this.db.clearPendingUpdate(stack.name, s);
    });
    await step('Clearing the skipped updates it passed', () => {
      const list = this.db.getStack(stack.name)?.skippedUpdates ?? [];
      const rest = [serviceName, ...movedToo].reduce((l, s) => withoutApplied(l, s, currentTag, newTag), list);
      if (rest.length !== list.length) this.db.updateStack(stack.name, { skippedUpdates: rest });
    });
    await step('Writing the update to the work log', () =>
      this.db.addWorkLog({
        queueId: null,
        stackName: stack.name,
        actor: 'quietus',
        provider: null,
        outcome: 'updated',
        summary: `Updated ${serviceName} from ${currentTag} to ${newTag} (${isBlueGreen ? 'blue/green' : 'backup-swap'})`,
        details:
          [
            backupId ? `Backup: ${backupId}` : '',
            movedToo.length ? `On the same image, so updated together: ${movedToo.map((s) => (jobs.includes(s) ? `${s} (ran and finished)` : workers.has(s) ? s : `${s} (not running; gets it at its next start)`)).join(', ')}` : '',
            pin ? `Pinned:${edit.newImage}. Previous image: ${previousDigest ?? 'digest unknown (built locally or not readable)'}` : '',
          ]
            .filter(Boolean)
            .join('\n') || null,
      }),
    );
    void this.push?.raise('updated', stack.name);
    await step(`Pruning old backups of ${stack.name}`, () => this.backups.pruneRetention(stack));
    await step('Removing the compose edit backup', () => discardComposeEdit(edit));
    return { ok: true, rolledBack: false, backupId, movedToo, message: `Updated ${[serviceName, ...movedToo].join(', ')} to ${newTag}` };
  }

  /**
   * `portsBefore`: the ports the service listened on before its update. A container with no healthcheck of its own that
   * opened none of them yet is still starting (0.2.2: Nextcloud was called done a minute before its own upgrade ended).
   */
  async checkStackHealth(stack: StackRecord, serviceName?: string, portsBefore: number[] = []): Promise<{ healthy: boolean; starting?: boolean; reason: string }> {
    const fresh = await this.docker.listContainers();
    // R11: a container the owner stopped is not judged, by anyone (the monitor, a job's wait, the agent's health.check).
    const marks = this.db.getStack(stack.name)?.operatorStopped ?? {};
    const asleep = this.db.asleep(stack.name);
    const targets = fresh.filter((c) => c.stackName === stack.name && (!serviceName || c.serviceName === serviceName) && !marks[c.name]);
    if (targets.length === 0) return { healthy: false, reason: 'No matching containers found' };

    let anyRunning = false;
    let starting: string | undefined;
    let closed: string | undefined;
    for (const c of targets) {
      // One-shot migration/init containers that exited cleanly (exit code 0) are healthy
      if (c.state === 'exited' && c.exitCode === 0) continue;
      // Sablier scale-to-zero containers stopped via SIGTERM (exit 143) or created-not-yet-started (exit 0) are intentionally sleeping
      if (
        c.health === 'sleeping' ||
        (c.state === 'exited' && asleep.includes(c.name)) ||
        (c.labels?.['sablier.enable'] === 'true' &&
          ((c.state === 'exited' && c.exitCode === 143) || (c.state === 'created' && (c.exitCode === 0 || c.exitCode === null))))
      ) {
        continue;
      }
      if (c.state !== 'running') return { healthy: false, reason: `${c.name} state is ${c.state} (exit ${c.exitCode ?? '?'})` };
      if (c.health === 'unhealthy') return { healthy: false, reason: c.diagnosis?.startsWith(NO_NETWORK) ? `${c.name}: ${c.diagnosis}` : `${c.name} Docker health is unhealthy` };
      if (c.health === 'starting') starting ??= c.name;
      else if (portsBefore.length && c.health !== 'healthy') {
        // One is enough: a new version may drop a side port. Ports that cannot be read say nothing.
        const open = await this.docker.listeningPorts(c.name).catch(() => null);
        if (open && !open.some((p) => portsBefore.includes(p))) closed ??= c.name;
      }
      anyRunning = true;
    }
    // R16: a healthcheck still starting (a migration running) is "not yet": not healthy, and not a failure either.
    if (starting) return { healthy: false, starting: true, reason: `${starting} Docker health is still starting` };
    if (closed) return { healthy: false, starting: true, reason: `${closed} does not answer on port ${portsBefore.join(' or ')} yet, as it did before the update` };

    if (stack.httpProbeUrl && anyRunning) {
      try {
        const res = await fetch(stack.httpProbeUrl, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return { healthy: false, reason: `HTTP probe ${stack.httpProbeUrl} returned ${res.status}` };
      } catch (err) {
        return { healthy: false, reason: `HTTP probe failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    return { healthy: true, reason: 'ok' };
  }

  /** A service whose containers all ran once and ended well, and that Docker does not start again: a migration, an init job. */
  private async isOneTimeJob(stackName: string, containers: ContainerRecord[]): Promise<boolean> {
    if (!containers.length) return false;
    const marks = this.db.getStack(stackName)?.operatorStopped ?? {};
    for (const c of containers) {
      // A worker the owner stopped looks the same. Stopping the whole stack marks a finished job too: that one had
      // ended long before. ponytail: 10 minutes; a job that ended just before the owner's stop is left alone.
      const mark = marks[c.name];
      if (mark) {
        const ended = await this.docker.finishedAt(c.name).catch(() => null);
        if (!ended || Date.parse(mark) - Date.parse(ended) < 600_000) return false;
      }
      if (c.state !== 'exited' || c.exitCode !== 0 || c.health === 'sleeping' || c.labels?.['sablier.enable'] === 'true') return false;
      if (!/^(no|on-failure)/.test(await this.docker.restartPolicy(c.name))) return false;
    }
    return true;
  }

  /** Waits until a one-time job has ended with exit code 0; throws when it fails or takes longer than any container may. */
  private async waitForJob(stack: StackRecord, serviceName: string): Promise<void> {
    const cap = Date.now() + Math.max(stack.startupGraceSec, STARTING_CAP_SEC) * 1000;
    for (;;) {
      const mine = (await this.docker.listContainers()).filter((c) => c.stackName === stack.name && c.serviceName === serviceName);
      const bad = mine.find((c) => (c.state === 'exited' && c.exitCode !== 0) || c.state === 'dead');
      if (bad) throw new Error(`${bad.name} has to finish before the app starts, and it failed (exit ${bad.exitCode ?? '?'})`);
      if (mine.length && mine.every((c) => c.state === 'exited')) return;
      if (Date.now() > cap) throw new Error(`${serviceName} has to finish before the app starts, and it did not end within ${Math.round(STARTING_CAP_SEC / 60)} minutes`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Replay on the live stack: files through the stack-file jail (one backup per file, in `edit.backups`), exec output redacted. */
  private liveRecipeDeps(stack: StackRecord, stackDir: string, edit: Pick<ComposeEditResult, 'backups'>, recipeFiles: Map<string, string | null>, execsRan: string[], mask: (l: string) => string, lines: string[], recipe: Recipe, setEnv: (name: string, value: string) => Promise<void>): ReplayDeps {
    // Exec steps run in recipe order and replay stops at the first failure, so the n-th exec call is the n-th exec step.
    const execSteps = [...recipe.steps.entries()].flatMap(([i, s]) => (s.type === 'exec' ? [i + 1] : []));
    return {
      // liveUnsupported let through only the updated service's own target digest, which the compose tag edit sets.
      setImage: async () => undefined,
      // R31: liveUnsupported let through only the updated service's own variables; into the compose file, under the tag edit's backup.
      setEnv: (_svc, name, value) => setEnv(name, value),
      readFile: (rel) => readJailedStackFile(stackDir, rel),
      writeFile: (rel, content) => {
        const target = resolveJailedStackFile(stackDir, rel);
        if (!recipeFiles.has(rel)) recipeFiles.set(rel, backUpOnce(target, edit) ? target : null);
        // Review P2-4: no second .bak from the jail write; the one above goes with the edit's (kept or rolled back).
        writeJailedStackFile(stackDir, rel, content, false);
      },
      exec: async (svc, cmd) => {
        // Round 4: the containers as they are now. The stack record is from before the up, and after a down it has none.
        // Round 5 P3: a failed listing fails the step (and rolls back) with its reason; a running container is preferred.
        const now = await Promise.resolve()
          .then(() => this.docker.listContainers())
          .catch((e: unknown) => {
            throw new Error(`listing the containers for the exec on ${svc} failed: ${e instanceof Error ? e.message : String(e)}`);
          });
        const mine = now.filter((c) => c.stackName === stack.name && c.serviceName === svc);
        const name = (mine.find((c) => c.state === 'running') ?? mine[0])?.name;
        if (!name) throw new Error(`service ${svc} has no container`);
        let exitCode = 0;
        let output: string;
        // P3-2: by step number and service, never the command line (it can hold a password).
        execsRan.push(`step ${execSteps[execsRan.length] ?? '?'} exec on ${svc}`);
        try {
          const r = await this.docker.execInContainer(name, cmd, 600_000);
          output = r.stdout + r.stderr;
        } catch (e) {
          const x = e as { code?: unknown; stdout?: string; stderr?: string; message?: string };
          exitCode = typeof x.code === 'number' ? x.code : 1;
          output = `${x.stdout ?? ''}${x.stderr ?? ''}` || (x.message ?? '');
        }
        for (const l of output.split('\n').filter(Boolean).slice(-50)) lines.push(`  ${svc}: ${mask(l)}`);
        return { exitCode, output };
      },
      waitHealthy: (svc, maxS) => this.waitForHealthy(stack, svc, maxS, maxS),
    };
  }

  /**
   * R30: a pull by tag moves the local tag, so an `up` of the restored compose file would start the image that just
   * failed. Undoes what this update's pull did to the tag it pulled, and nothing else: when the tag no longer points
   * where it did before the pull (`before.id`), it is pointed back there (`docker tag`); a tag the pull created is
   * pointed at the image the service ran (`before.ran`), when there is one. A tag the pull did not move is left alone,
   * wherever it points. null = nothing to do; `done` = re-tagged, said from what was read; `failed` = the tag may
   * still name the failed image, with the command to run by hand: the re-tag did not work, or the tag could not be
   * read before the pull and was left alone (the rollback is then not reported as complete). Never throws.
   */
  private async pointTagBack(before: TagBefore | null, serviceName: string): Promise<{ done?: string; failed?: string } | null> {
    if (before?.unread) {
      return {
        failed: `the local tag ${before.ref} could not be read before the pull (${before.unread}), so Quietus left it where the pull put it: if the pull moved it, an up of ${serviceName} starts the image that just failed${before.ran ? ` (${serviceName} ran ${before.ran} before)` : ''}; by hand: docker tag <image ID> ${before.ref}, then docker compose up -d ${serviceName}`,
      };
    }
    const backTo = before?.id ?? before?.ran;
    if (!before || !backTo) return null;
    const short = (id: string) => id.slice(0, 19);
    try {
      const now = await this.docker.imageId(before.ref);
      if (!now || now === before.id || now === backTo) return null;
      await this.docker.tagImage(backTo, before.ref);
      return {
        done: before.id
          ? `The pull moved the local tag ${before.ref} from ${short(before.id)} to ${short(now)}; it points at ${short(before.id)} again.`
          : `The pull created the local tag ${before.ref} at ${short(now)}; it now points at the image ${serviceName} ran before (${short(backTo)}).`,
      };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return {
        failed: `the local tag ${before.ref} could not be pointed back at the image it named before the pull (${why}), so an up of ${serviceName} starts the image that just failed; by hand: docker tag ${backTo} ${before.ref}, then docker compose up -d ${serviceName}`,
      };
    }
  }

  /**
   * Puts back every file only a recipe step backed up (taken out of `edit.backups`: one that fails must not stop the
   * compose restore), then the compose edit itself (a failure there throws, as before). Returns the recipe files that
   * could not be written, their .bak kept. The ones put back get one work-log line.
   */
  private restoreEdits(stackName: string, edit: Pick<ComposeEditResult, 'backups'>, recipeFiles: Map<string, string | null>): string[] {
    const failed: string[] = [];
    /** Every file a recipe step edited and not known to have failed; `held`: the compose edit's backup holds its original. */
    const edited: Array<{ rel: string; held: boolean }> = [];
    for (const [rel, file] of recipeFiles) {
      const i = edit.backups.findIndex((x) => x.file === file);
      if (i < 0) {
        edited.push({ rel, held: true });
        continue;
      }
      const [b] = edit.backups.splice(i, 1) as [(typeof edit.backups)[number]];
      try {
        restoreComposeBackup(b.file, b.backupPath);
        fs.rmSync(b.backupPath, { force: true });
        edited.push({ rel, held: false });
      } catch {
        failed.push(rel);
      }
    }
    let composeRestored = false;
    try {
      restoreComposeEdit(edit);
      composeRestored = true;
    } finally {
      // Written after the compose restore: a file that restore holds is named only when it ran to the end.
      const done = edited.filter((e) => composeRestored || !e.held).map((e) => e.rel);
      if (done.length) {
        this.db.addWorkLog({ queueId: null, stackName, actor: 'quietus', provider: null, outcome: 'info', summary: `recipe edits undone: ${done.join(', ')}`, details: null });
      }
    }
    return failed;
  }

  /**
   * U06: past the time limit it keeps waiting while Docker still says `starting` (a healthcheck with a long start_period,
   * a migration), until Docker gives its own verdict or `startingCapSec` is over. A recipe's own limit is exact.
   */
  async waitForHealthy(stack: StackRecord, serviceName: string, timeoutSec: number, startingCapSec = Math.max(timeoutSec, STARTING_CAP_SEC), portsBefore: number[] = []): Promise<boolean> {
    const deadline = Date.now() + timeoutSec * 1000;
    const cap = Date.now() + startingCapSec * 1000;
    let starting = false;
    const requiredConsecutive = timeoutSec > 2 ? 2 : 1;
    let consecutiveHealthy = 0;

    // Brief initial settle pause for real stacks so crash-looping containers don't pass at t=0ms
    if (timeoutSec > 2) {
      await new Promise((r) => setTimeout(r, 3000));
    }

    // The second healthy check of a container that only just stopped `starting` may fall after the limit too.
    while (Date.now() < deadline || (Date.now() < cap && starting)) {
      const check = await this.checkStackHealth(stack, serviceName, portsBefore);
      starting = check.starting === true || (starting && check.healthy);
      if (check.healthy) {
        consecutiveHealthy += 1;
        if (consecutiveHealthy >= requiredConsecutive) return true;
      } else {
        consecutiveHealthy = 0;
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
    return false;
  }
}
