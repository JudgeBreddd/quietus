import crypto from 'node:crypto';
import type { QueueItem, StackRecord, WorkLogEntry } from '../shared/types.js';
import type { QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import { sendEscalationNotification } from './notify.js';
import type { PushAlerts } from './push.js';
import { heldMessage } from '../shared/failed-update.js';
import { instanceId, removeSandboxObjects, removeStaleRunFiles, runInEphemeralSandbox, sandboxDataDir, scrubText, type SandboxDeps } from './sandbox.js';
import { isProtected, logRefusal, protectedJobReason } from './guard.js';
import { stackRedactor } from './known-secrets.js';
import type { EventHub } from './sse.js';
import type { StackUpdater } from './updater.js';

/**
 * What an agent token is for (C05). `live`: the running job's token, its own stack's live containers (R06).
 * `rehearsal`: one rehearsal copy's containers only (agent-rehearsal-api.ts); no live route accepts it.
 */
export type AgentScope =
  | { stackName: string; queueId: string; mode: 'live' }
  | { stackName: string; queueId: string; mode: 'rehearsal'; rehearsalId: string };

export class WorkQueueWorker {
  private running = false;
  private activeToken: { token: string; stackName: string; queueId: string } | null = null;
  private rehearsalTokens: Array<{ token: string; stackName: string; queueId: string; rehearsalId: string; expiresAt: number }> = [];
  /** The running job's secrets in every form (sandbox.ts builds the list); the agent API scrubs with it too. */
  private activeSecrets: string[] = [];
  /** Quietus's own notes from the current run (a login refresh not saved); added to the outcome's summary. */
  private runNotes: string[] = [];
  /** When the current run started: a resumed job's earlier run's agent logs are not this run's (r28 review). */
  private runStartedAt: string | null = null;
  /** Jobs a restart interrupted: their rerun skips the circuit breaker once (the first run already counted). */
  private readonly resumedAfterRestart = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  /** Alerts to a phone or browser; createApp sets it. */
  push: Pick<PushAlerts, 'raise'> | null = null;

  constructor(
    private readonly db: QuietusDB,
    private readonly docker: DockerApi,
    private readonly updater: StackUpdater,
    private readonly events: EventHub,
    private readonly apiBaseUrl: string,
    private readonly publicUrl: string,
    private readonly sandboxDeps: SandboxDeps = {},
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, 5_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Called once at boot, before start(). A job that was running when Quietus stopped runs again (a `running`
   * row would otherwise block every later job of its kind for that stack), and this Quietus's leftover
   * sandboxes, proxies and networks are removed, with the per-run files (login copies, env files) a crash left.
   */
  async recoverAfterRestart(): Promise<void> {
    this.rehearsalTokens = []; // none outlives a restart
    // listQueue puts running rows first; the worker runs one job at a time, so there is at most a handful.
    for (const q of this.db.listQueue(100).filter((x) => x.status === 'running')) {
      // One resume per job, counted in the row: a job that crashes or restarts Quietus would otherwise rerun forever.
      const resumes = typeof q.payload.restartResumes === 'number' ? q.payload.restartResumes : 0;
      if (resumes >= 1) {
        const msg = `${q.stackName} (${q.kind}): interrupted by a restart twice; not run again`;
        // The row and work log are written at once; the alert is not awaited, so a slow webhook never delays the queue.
        void this.finish(q, { status: 'escalated', outcome: 'escalated', summary: msg, lastError: msg }).catch((e: unknown) =>
          console.error(`[quietus] queue item ${q.id}: the restart alert failed: ${String(e)}`),
        );
        continue;
      }
      this.db.updateQueueItem(q.id, { status: 'pending', payload: { ...q.payload, restartResumes: resumes + 1 } });
      // The resumed run skips the circuit breaker once, in this process (its attempt was counted before the restart).
      this.resumedAfterRestart.add(q.id);
      this.db.addWorkLog({
        queueId: q.id,
        stackName: q.stackName,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `Quietus restarted while this job was running; it runs again`,
        details: null,
      });
    }
    await removeSandboxObjects(`quietus.sandbox.owner=${instanceId(sandboxDataDir())}`, this.sandboxDeps);
    removeStaleRunFiles();
  }

  /** The operator cancels a queue item. A running one loses its token and its sandbox at once. */
  async cancel(id: string): Promise<void> {
    this.db.updateQueueItem(id, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.revokeRehearsalTokens(id);
    if (this.activeToken?.queueId === id) {
      this.activeToken = null;
      await removeSandboxObjects(`quietus.sandbox=${id}`, this.sandboxDeps);
    }
  }

  /** Text the running job's agent sends (work log summary and details) with every secret of the run removed. */
  scrubRunText(text: string): string {
    return scrubText(text, this.activeSecrets);
  }

  /**
   * C05 round 2: the mask for text Quietus itself writes about a job (row, work log, alert): the run's own secrets
   * plus the stack's known secret values (stackRedactor), so a DSN the stack prints in its logs is masked too.
   * A stack whose env cannot be read still gets the run scrub and the name-pattern pass.
   */
  private async maskFor(stackName: string): Promise<(text: string) => string> {
    const known = await stackRedactor({ db: this.db, docker: this.docker, stacksDir: this.updater.stacksDir }, stackName).catch(() => (t: string) => scrubText(t, []));
    return (text) => known(this.scrubRunText(text));
  }

  /**
   * C05: a token for one rehearsal copy of `stackName`, issued under the job `queueId`. Valid for
   * `agentMaxMinutes`, and revoked when that job finishes or is cancelled, and when Quietus restarts.
   */
  issueRehearsalToken(stackName: string, queueId: string, rehearsalId: string, minutes = this.db.getSettings().agentMaxMinutes): string {
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + minutes * 60_000;
    this.rehearsalTokens.push({ token, stackName, queueId, rehearsalId, expiresAt });
    return token;
  }

  /** C05: also called by an agent session (agent-session.ts) when it ends, whatever way it ends. */
  revokeRehearsalTokens(queueId: string): void {
    this.rehearsalTokens = this.rehearsalTokens.filter((t) => t.queueId !== queueId);
  }

  validateAgentToken(token: string): AgentScope | null {
    const given = Buffer.from(token);
    const same = (want: string) => {
      const w = Buffer.from(want);
      return given.length === w.length && crypto.timingSafeEqual(given, w);
    };
    const now = Date.now();
    this.rehearsalTokens = this.rehearsalTokens.filter((t) => t.expiresAt > now);
    const reh = this.rehearsalTokens.find((t) => same(t.token));
    if (reh) return { stackName: reh.stackName, queueId: reh.queueId, mode: 'rehearsal', rehearsalId: reh.rehearsalId };
    if (!this.activeToken || !same(this.activeToken.token)) return null;
    return { stackName: this.activeToken.stackName, queueId: this.activeToken.queueId, mode: 'live' };
  }

  async tick(): Promise<void> {
    if (this.running) return;
    if (this.db.promoteDeferredQueueItems()) this.events.broadcast('queue', { updatedAt: new Date().toISOString() });
    const next = this.db.nextPendingQueueItem();
    if (!next) return;

    this.running = true;
    try {
      await this.processItem(next);
    } catch (err) {
      // Any throw during the run or the judging (Docker API gone, a health wait that rejects): the row never stays running.
      // C05 round 3 P3: the console line, the row and its summary get the stack's known-value mask too (maskFor).
      const msg = (await this.maskFor(next.stackName))(`Quietus failed while running this job: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`[quietus] queue item ${next.id}: ${msg}`);
      await this.finish(next, { status: 'escalated', outcome: 'escalated', summary: msg, lastError: msg }).catch((e: unknown) =>
        console.error(`[quietus] queue item ${next.id}: could not record the failure: ${String(e)}`),
      );
    } finally {
      this.activeToken = null;
      this.revokeRehearsalTokens(next.id);
      this.activeSecrets = [];
      this.runNotes = [];
      this.runStartedAt = null;
      this.running = false;
      this.events.broadcast('queue', { updatedAt: new Date().toISOString() });
    }
  }

  /**
   * The row is no longer running: an operator cancelled it during the run. Quietus's own run notes (a login refresh
   * not saved) still reach the work log, once.
   */
  private cancelled(item: QueueItem): boolean {
    if (this.db.listActiveQueueForStack(item.stackName).some((q) => q.id === item.id)) return false;
    if (this.runNotes.length) {
      this.db.addWorkLog({
        queueId: item.id,
        stackName: item.stackName,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `Cancelled run. Note: ${this.runNotes.join(' ')}`,
        details: null,
      });
      this.runNotes = [];
    }
    return true;
  }

  private async processItem(item: QueueItem): Promise<void> {
    const settings = this.db.getSettings();
    const stack = this.db.getStack(item.stackName);
    if (!stack) {
      this.db.updateQueueItem(item.id, {
        status: 'cancelled',
        finishedAt: new Date().toISOString(),
        lastError: 'Stack no longer exists',
      });
      return;
    }
    // R05: an item queued before the hold never runs the agent on a held stack.
    if (stack.hold) {
      this.db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString(), lastError: heldMessage(stack.name, stack.hold) });
      this.events.broadcast('queue', { updatedAt: new Date().toISOString() });
      return;
    }
    // U02: a job Quietus queued before watch-only went on does not run. Marked stale, so the next check asks again once it is off.
    if (settings.watchOnly && item.kind !== 'manual-task' && item.actor !== 'admin') {
      this.db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString(), payload: { ...item.payload, staleCancelled: true }, lastError: 'Watch-only is on: Quietus runs no job by itself.' });
      this.db.wouldHave(stack.name, `run this job: ${item.summary}`, null, 24);
      this.events.broadcast('queue', { updatedAt: new Date().toISOString() });
      return;
    }
    // R11: a job Quietus queued never runs an agent on a stack the owner stopped: an update while any container is
    // marked (its recreate could start it), a health fix once every container is (a sibling's fix still runs; the
    // agent API refuses to start a marked container). A pending update stays on the stack for the owner's click; the
    // owner's own jobs (manual-task, an admin click) still run. Marked stale, so the next sync after a start asks again.
    const marks = stack.operatorStopped;
    const allStopped = !!marks && stack.containers.every((c) => marks[c.name]);
    if (marks && item.kind !== 'manual-task' && item.actor !== 'admin' && (item.kind !== 'health-fix' || allStopped)) {
      this.db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString(), payload: { ...item.payload, staleCancelled: true }, lastError: `${stack.name} was stopped by you; Quietus does not start it. Start it, or click Update.` });
      this.events.broadcast('queue', { updatedAt: new Date().toISOString() });
      return;
    }
    // C02 fix round, P2: an item queued before the stack was protected never starts a (paid) agent run on it.
    if (isProtected(stack)) {
      const reason = protectedJobReason(stack.name);
      this.db.updateQueueItem(item.id, { status: 'cancelled', finishedAt: new Date().toISOString(), lastError: reason });
      logRefusal(this.db, stack, 'agent-job', item.actor ?? 'scheduler', `${reason} Job: ${item.summary}`);
      return;
    }

    // Circuit breaker check (default: max 1 automatic attempt per stack and job kind per 24h, R15; manual operator
    // clicks always override). A refused job waits as deferred with the time it may run; tick() promotes it then.
    const resumed = this.resumedAfterRestart.delete(item.id);
    if (item.kind !== 'manual-task' && !resumed) {
      const deferredUntil = this.db.breakerDeferral(stack.name, item.kind);
      if (deferredUntil) {
        this.db.updateQueueItem(item.id, { status: 'deferred', deferredUntil });
        return;
      }
      this.db.recordCircuitBreakerAttempt(stack.name, item.kind);
    }
    const runStartedAt = new Date().toISOString();
    this.runStartedAt = runStartedAt;
    this.db.updateQueueItem(item.id, {
      status: 'running',
      startedAt: runStartedAt,
      attempts: item.attempts + 1,
    });
    this.events.broadcast('queue', { running: item.id });

    const enabledProviders = settings.providerChain.filter((p) => p.enabled);
    if (enabledProviders.length === 0) {
      const msg = 'No enabled agent providers configured in failover chain';
      await this.finish(item, { status: 'escalated', outcome: 'escalated', summary: msg, lastError: msg });
      return;
    }

    const token = crypto.randomBytes(24).toString('hex');
    this.activeToken = { token, stackName: stack.name, queueId: item.id };

    let lastError = 'Agent did not resolve the issue';
    let lastDetail: string | null = null;
    for (const provider of enabledProviders) {
      const res = await runInEphemeralSandbox({
        settings,
        provider,
        stack,
        item,
        apiBaseUrl: this.apiBaseUrl,
        agentToken: token,
        onSecrets: (forms) => {
          this.activeSecrets = forms;
        },
      }, this.sandboxDeps);
      this.runNotes.push(...(res.notes ?? []));
      // A cancel during the run already set the row; nothing after it may overwrite that.
      if (this.cancelled(item)) return;

      this.db.updateQueueItem(item.id, { providerUsed: res.providerId });

      if (res.ok) {
        // Only this job's own work logs: the agent API files every one under its token's job id.
        const agentLogs = this.agentLogsFor(item.id);
        // Respect an explicit escalation/error work log posted by the agent
        const agentEscalation = agentLogs.find((l) => l.outcome === 'escalated' || l.outcome === 'error');
        if (agentEscalation) {
          lastError = agentEscalation.summary;
          break;
        }
        const verdict = await this.judge(item, stack, agentLogs[0]);
        if (verdict.status === 'escalated') {
          lastError = verdict.summary;
          break;
        }
        await this.finish(item, { ...verdict, provider: res.providerId, details: res.stdout.slice(-1500) || null });
        return;
      }

      // A plain sentence for the row and the alert; the raw text (scrubbed in sandbox.ts) is the work log's detail (R28).
      lastError = res.reason ?? res.stderr.slice(0, 500);
      lastDetail = res.stderr.slice(0, 4000) || null;
      // Only fail over on provider/quota/timeout errors, not explicit unfixable conclusions
      if (!res.providerError) {
        break;
      }
    }

    await this.finish(item, { status: 'escalated', outcome: 'escalated', summary: `Escalated ${stack.name} (${item.kind}): ${lastError}`, lastError, details: lastDetail });
  }

  /**
   * The one place a job's final outcome is written: the row, Quietus's work log line and, for an escalation, the
   * alert. A cancel that landed meanwhile (during the run or the health wait, up to the stack's grace) wins: nothing is written.
   */
  private async finish(
    item: QueueItem,
    o: { status: 'resolved' | 'declined' | 'escalated'; outcome: WorkLogEntry['outcome']; summary: string; lastError?: string; provider?: string; details?: string | null },
  ): Promise<void> {
    if (this.cancelled(item)) return;
    const mask = await this.maskFor(item.stackName);
    if (this.cancelled(item)) return;
    // A login refresh that was not saved goes in the summary (and so the alert), not only the details tail.
    const notes = this.runNotes.length ? ` Note: ${this.runNotes.join(' ')}` : '';
    this.db.updateQueueItem(item.id, { status: o.status, finishedAt: new Date().toISOString(), ...(o.lastError ? { lastError: mask(o.lastError) } : {}) });
    this.db.addWorkLog({
      queueId: item.id,
      stackName: item.stackName,
      actor: 'quietus',
      provider: o.provider ?? null,
      outcome: o.outcome,
      summary: mask(o.summary + notes),
      details: o.details ? mask(o.details) : null,
    });
    // 0.2.2: the agent often finds it before any try does ("2.x needs PostgreSQL and a manual data export").
    const { serviceName, newTag, digest } = item.payload;
    if (o.outcome !== 'updated' && typeof serviceName === 'string' && typeof newTag === 'string') {
      const said = this.agentLogsFor(item.id).map((l) => `${l.summary}\n${l.details ?? ''}`).join('\n');
      this.updater.noteManualMove(item.stackName, { serviceName, tag: newTag, ...(typeof digest === 'string' ? { digest } : {}) }, mask(said));
    }
    if (o.outcome === 'updated' || o.outcome === 'fixed') void this.push?.raise(o.outcome, item.stackName);
    if (o.status === 'escalated') {
      void this.push?.raise('gave-up', item.stackName, () => this.db.getQueueItem(item.id)?.status === 'escalated');
      const stack = this.db.getStack(item.stackName);
      await this.escalate(item, stack?.tier ?? 'standard', (o.lastError ?? o.summary) + notes, mask);
    }
  }

  /**
   * What a clean sandbox exit means, from the stack itself (R10), never from the exit code alone:
   * a major update is `updated` only when the service runs the target tag and stays healthy, else `declined`
   * with the agent's reason; a health fix is `fixed` only after consecutive healthy checks; any other job
   * is done only if the agent filed a work log for it.
   */
  private async judge(
    item: QueueItem,
    stack: StackRecord,
    agentLog: WorkLogEntry | undefined,
  ): Promise<{ status: 'resolved' | 'declined' | 'escalated'; outcome: WorkLogEntry['outcome']; summary: string }> {
    const agentSays = agentLog?.summary;
    const wait = stack.startupGraceSec;
    const serviceName = typeof item.payload.serviceName === 'string' ? item.payload.serviceName : '';
    const target = typeof item.payload.newTag === 'string' ? item.payload.newTag : '';
    if (item.kind === 'major-update' && target) {
      const running = (await this.docker.listContainers()).some(
        (c) => c.stackName === stack.name && (!serviceName || c.serviceName === serviceName) && c.currentTag === target,
      );
      if (!running) {
        return {
          status: 'declined',
          outcome: 'declined',
          summary: `Left ${stack.name} on its current version (not ${target}): ${agentSays ?? 'the agent gave no reason'}`,
        };
      }
      if (!(await this.updater.waitForHealthy(stack, serviceName, wait))) {
        return { status: 'escalated', outcome: 'escalated', summary: `${stack.name} runs ${target} but did not stay healthy` };
      }
      return { status: 'resolved', outcome: 'updated', summary: `Updated ${stack.name} to ${target}` };
    }
    if (item.kind === 'health-fix') {
      if (!(await this.updater.waitForHealthy(stack, serviceName, wait))) {
        const health = await this.updater.checkStackHealth(stack, serviceName || undefined);
        return { status: 'escalated', outcome: 'escalated', summary: `Agent completed but stack remained unhealthy: ${health.reason}` };
      }
      // "Fixed" only when the agent says it fixed something; a stack that came back by itself is just healthy again.
      if (agentLog?.outcome === 'fixed') return { status: 'resolved', outcome: 'fixed', summary: `Fixed ${stack.name}: ${agentSays}` };
      return {
        status: 'resolved',
        outcome: 'info',
        summary: agentSays ? `${stack.name} is healthy again; the agent reports: ${agentSays}` : `${stack.name} is healthy again; the agent filed no report of a fix`,
      };
    }
    if (!agentSays) {
      return { status: 'escalated', outcome: 'escalated', summary: 'The agent finished without filing a work log, so nothing shows the task was done' };
    }
    if (agentLog?.outcome === 'declined') return { status: 'declined', outcome: 'declined', summary: `Not done: ${agentSays}` };
    return { status: 'resolved', outcome: 'info', summary: `Done: ${agentSays}` };
  }

  /**
   * This job's agent work logs from the current run, newest first (a resumed job's interrupted run does not count).
   * ponytail: the last 200 work logs; a job's own are minutes old.
   */
  private agentLogsFor(queueId: string): WorkLogEntry[] {
    const since = this.runStartedAt;
    return this.db
      .listWorkLogs(200)
      .filter((l) => l.queueId === queueId && l.actor === 'agent' && (since === null || l.createdAt >= since));
  }

  private async escalate(item: QueueItem, tier: string, reason: string, mask: (text: string) => string): Promise<void> {
    const stackName = item.stackName;
    const settings = this.db.getSettings();
    const stack = this.db.getStack(stackName);
    let recentLogs: string | undefined;
    if (stack?.containers[0]) {
      recentLogs = await this.docker.getContainerLogs(stack.containers[0].name, 40).catch(() => undefined);
    }
    // This job's own work log only: an earlier job's report on the same stack is not this alert's (R28).
    const agentLog = this.agentLogsFor(item.id)[0];
    await sendEscalationNotification(
      settings,
      {
        stackName,
        tier,
        apiTier: stack?.apiTier ?? 'L1',
        // Every text an alert carries goes through the one mask (R28, C05): stack logs can print a DSN or NAME=secret.
        reason: mask(reason),
        workLogSummary: agentLog ? mask(agentLog.summary) : undefined,
        workLogDetails: agentLog?.details ? mask(agentLog.details) : undefined,
        recentLogs: recentLogs === undefined ? undefined : mask(recentLogs),
        uiUrl: this.publicUrl,
      },
      { db: this.db },
    );
  }
}
