import { listComposeStacksOnDisk } from './compose.js';
import type { QuietusDB } from './db.js';
import type { DockerApi, DockerEvent } from './docker.js';
import { protectedTagRecheck } from './guard.js';
import type { StackUpdater } from './updater.js';

const KILL_WINDOW_MS = 10 * 60_000;

/**
 * R11: a signal that stops a container: SIGTERM and SIGKILL (`docker stop`, `docker kill`), and SIGINT and SIGQUIT,
 * the stop signals images set. Docker reports a number or a name. A reload (HUP, USR1, USR2, WINCH) is not a stop.
 * A kill event with no signal reads as a stop. ponytail: the container's own STOPSIGNAL is not looked up (an inspect
 * per event); a `docker stop` with any stop signal is caught by its `stop` event anyway.
 */
function isStopSignal(signal: string | undefined): boolean {
  if (signal === undefined || signal === '') return true;
  return ['15', '9', '2', '3', 'TERM', 'KILL', 'INT', 'QUIT'].includes(signal.toUpperCase().replace(/^SIG/, ''));
}

/** U01: one GET to the push address of an uptime monitor. Never throws; a failure is said without the address (its path is the secret). */
export async function pingHeartbeat(address: string, send: typeof fetch = globalThis.fetch): Promise<{ why: string | null; answered: boolean }> {
  const url = address.trim();
  try {
    const res = await send(url, { signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return { why: res.ok ? null : `HTTP ${res.status}`, answered: true };
  } catch (err) {
    return { why: (err instanceof Error ? err.message : String(err)).replaceAll(url, 'the heartbeat URL'), answered: false };
  }
}

export class HealthMonitor {
  private failureCounts = new Map<string, number>();
  /**
   * R11: containers sent a stop signal outside the stack lock, waiting for their `die` (when the kill was sent, ms).
   * Dropped on their die or stop, or once older than the window. ponytail: a stop grace period over 10 minutes reads as
   * a crash, as before R11.
   */
  private killed = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private unsubscribeEvents: (() => void) | null = null;

  constructor(
    private readonly db: QuietusDB,
    private readonly docker: DockerApi,
    private readonly updater: StackUpdater,
    private readonly onChanged: () => void,
    private readonly stacksDir: string,
  ) {}

  start(): void {
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);

    this.unsubscribeEvents = this.docker.subscribeEvents((ev) => {
      void this.handleDockerEvent(ev);
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.unsubscribeEvents) this.unsubscribeEvents();
  }

  /**
   * U01: one round of the timer. Only a round that reached the end pings: a dead Quietus, a Docker that hangs or a
   * check that throws all stop the pings, and the uptime monitor at the other end says so.
   */
  async tick(send?: typeof fetch): Promise<void> {
    try {
      if (!(await this.syncAndCheck())) return;
      const { heartbeatUrl, heartbeatStatus } = this.db.getSettings();
      if (!heartbeatUrl.trim()) return;
      const { why } = await pingHeartbeat(heartbeatUrl, send);
      // Written only when it changes, not every 30 seconds; and only while the address is still the one that was pinged.
      if (heartbeatStatus?.ok !== (why === null) && this.db.getSettings().heartbeatUrl === heartbeatUrl) {
        this.db.updateSettings({ heartbeatStatus: { ok: why === null, at: new Date().toISOString(), message: why ?? 'Delivered' } });
      }
    } catch (err) {
      console.warn(`[quietus] health check round failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** False when Docker could not be asked: nothing was checked. */
  async syncAndCheck(): Promise<boolean> {
    try {
      await this.syncDiscovery();
    } catch {
      return false;
    }

    const stacks = this.db.listStacks();
    const now = Date.now();

    for (const stack of stacks) {
      if (stack.tier === 'unassigned' || stack.tags.includes('no-auto-heal')) continue;
      if (stack.hold) continue; // R05: held after a failed rollback or restore; nothing is healed or queued until it is cleared
      if (stack.containers.length === 0) continue;
      if (this.updater.isStackBusy(stack.name)) continue; // round 2 P2-A: the stack lock is held: an update (a ladder try), a manual compose operation, a backup or a restore
      // R11: a container the operator stopped is left out until it starts again; its siblings are judged as usual. A
      // start Quietus did not hear (it was down at the time) shows here as the container started after its mark. A mark
      // whose container is gone (removed, renamed) is dropped; a full down lists no containers and is skipped above.
      const marks = stack.operatorStopped ?? {};
      const back = stack.containers.filter((c) => marks[c.name] && c.state === 'running' && c.startedAt && Date.parse(c.startedAt) > Date.parse(marks[c.name]!));
      const gone = Object.keys(marks).filter((n) => !stack.containers.some((c) => c.name === n));
      const cleared = [...back.map((c) => c.name), ...gone];
      if (cleared.length) this.db.clearOperatorStopped(stack.name, cleared);
      const live = stack.containers.filter((c) => !marks[c.name] || cleared.includes(c.name));
      if (live.length === 0) continue;

      // A half asleep group can restart over and over, so it is never past its startup time: counted here, before that.
      const halfAsleep = live.some((c) => c.state === 'restarting') && this.updater.halfAsleep(live).length > 0;

      // Respect startup grace window
      const inGrace = live.some((c) => {
        if (!c.startedAt) return false;
        const ageSec = (now - Date.parse(c.startedAt)) / 1000;
        return Number.isFinite(ageSec) && ageSec >= 0 && ageSec < stack.startupGraceSec;
      });
      if (inGrace && !halfAsleep) continue;

      const check = await this.updater.checkStackHealth(stack);
      let failed = !check.healthy && !check.starting; // R16: still starting is "not yet", not a failure
      let reason = check.reason;

      // Optional per-stack log-regex trigger
      if (!failed && stack.logRegex) {
        try {
          const re = new RegExp(stack.logRegex);
          for (const c of live) {
            const logs = await this.docker.getContainerLogs(c.name, 40);
            if (re.test(logs)) {
              failed = true;
              reason = `Log regex /${stack.logRegex}/ matched in ${c.name}`;
              break;
            }
          }
        } catch {
          // Ignore invalid user regex
        }
      }

      if (failed) {
        // Don't keep re-queuing & spamming Discord if this stack already tripped its 24h health-fix breaker (R15: per kind)
        const settings = this.db.getSettings();
        if (this.db.recentCircuitBreakerCount(stack.name, 'health-fix', 24) >= settings.maxAttemptsPer24h) {
          continue;
        }
        const nextCount = (this.failureCounts.get(stack.name) ?? 0) + 1;
        this.failureCounts.set(stack.name, nextCount);
        if (nextCount >= stack.failureThreshold) {
          this.failureCounts.set(stack.name, 0);
          if (await this.updater.wakeHalfAsleep(stack)) continue;
          this.db.enqueue({
            stackName: stack.name,
            containerName: live[0]?.name ?? null,
            kind: 'health-fix',
            summary: `Health failure (${stack.name}): ${reason}`,
            payload: { reason },
          });
          this.onChanged();
        }
      } else {
        this.failureCounts.delete(stack.name);
      }
    }

    this.onChanged();
    return true;
  }

  /** One discovery sync for every caller: without the on-disk list, the prune drops stacks that are not running yet. */
  private async syncDiscovery(): Promise<void> {
    const listedAt = new Date().toISOString();
    const containers = await this.docker.listContainers();
    // U07: a label that just protected a stack is checked against the others like the tag set by hand.
    for (const name of this.db.upsertDiscoveredContainers(containers, listComposeStacksOnDisk(this.stacksDir), listedAt)) {
      const stack = this.db.getStack(name);
      if (stack) protectedTagRecheck(this.db, this.stacksDir, stack);
    }
  }

  private async handleDockerEvent(ev: DockerEvent): Promise<void> {
    // R11: a `docker stop` or `docker kill` sends `kill` before its `die` (a crash sends `die` alone), and `stop` after
    // it. Outside the stack lock it is not Quietus's own (an update, a backup, a UI route all hold the lock; the routes
    // mark it themselves), so it is the operator's: the monitor leaves that container alone until it starts again.
    // A `kill` counts only with a stop signal and once its `die` follows: `docker kill -s HUP` (a reload) is neither.
    if (ev.action === 'kill') {
      const now = Date.now();
      for (const [id, at] of this.killed) if (now - at >= KILL_WINDOW_MS) this.killed.delete(id);
      if (this.updater.isStackBusy(ev.stackName) || !isStopSignal(ev.signal)) this.killed.delete(ev.containerId);
      else this.killed.set(ev.containerId, now);
      return;
    }
    if (ev.action === 'die' || ev.action === 'stop') {
      const killedAt = this.killed.get(ev.containerId);
      const byOperator = ev.action === 'stop' ? !this.updater.isStackBusy(ev.stackName) : killedAt !== undefined && Date.now() - killedAt < KILL_WINDOW_MS;
      this.killed.delete(ev.containerId);
      if (byOperator && !this.db.getStack(ev.stackName)?.operatorStopped?.[ev.containerName]) {
        // 0.2.3: Sablier stops its containers the same way, and Docker does not say who asked: for those it is sleep.
        // ponytail: a `docker stop` typed by hand on one reads as sleep too; Stop in Quietus marks it as the owner's.
        if (ev.sablier) this.db.markAsleep(ev.stackName, [ev.containerName]);
        else this.db.markOperatorStopped(ev.stackName, [ev.containerName]);
        this.failureCounts.delete(ev.stackName);
        this.onChanged();
      }
      return;
    }
    if (ev.action === 'start' && ev.sablier) this.db.clearAsleep(ev.stackName, [ev.containerName]);
    if (ev.action === 'start' && this.db.getStack(ev.stackName)?.operatorStopped?.[ev.containerName]) this.db.clearOperatorStopped(ev.stackName, [ev.containerName]);
    if (ev.action === 'start' || ev.action === 'destroy') {
      try {
        await this.syncDiscovery();
        this.onChanged();
      } catch {
        // ignore
      }
      return;
    }

    if (ev.action === 'oom' || ev.action === 'health_status: unhealthy') {
      const stack = this.db.getStack(ev.stackName);
      if (!stack || stack.tier === 'unassigned' || stack.tags.includes('no-auto-heal') || stack.hold || stack.operatorStopped?.[ev.containerName]) return;
      // Round 2 P2-A: an unhealthy event during an update (a ladder try, its restore) is the update's to judge.
      if (this.updater.isStackBusy(stack.name)) return;
      const nextCount = (this.failureCounts.get(stack.name) ?? 0) + 1;
      this.failureCounts.set(stack.name, nextCount);
      if (nextCount >= stack.failureThreshold) {
        this.failureCounts.set(stack.name, 0);
        if (await this.updater.wakeHalfAsleep(stack)) return this.onChanged();
        this.db.enqueue({
          stackName: stack.name,
          containerName: ev.containerName,
          kind: 'health-fix',
          summary: `Docker event ${ev.action} on ${ev.containerName}`,
          payload: { action: ev.action, container: ev.containerName },
        });
        this.onChanged();
      }
    }
  }
}
