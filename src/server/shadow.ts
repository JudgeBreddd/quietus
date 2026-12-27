import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StackRecord } from '../shared/types.js';
import type { DockerApi } from './docker.js';

const execFileAsync = promisify(execFile);

/**
 * The `docker` arguments that make the shadow network. Internal alone still leaves the host's own listeners (sshd,
 * anything on the host network) reachable at the bridge's gateway address, so the bridge gets no host address (p15),
 * and no IPv6 whatever the daemon's default is: that option covers IPv4 only.
 */
export function shadowNetworkArgs(name: string): string[] {
  return ['network', 'create', '--internal', '--ipv6=false', '-o', 'com.docker.network.bridge.inhibit_ipv4=true', name];
}

export interface ShadowDryRunResult {
  ok: boolean;
  summary: string;
  logs: string;
}

/**
 * Runs an isolated shadow dry-run of `newImage` before touching the live stack:
 * - Creates a throwaway isolated bridge network (`quietus-shadow-<slug>`) with NO host ports published.
 * - Mounts bind mounts read-only (`:ro`) so the shadow container can inspect config/media without mutating live files.
 * - Verifies the new image boots cleanly and stays healthy (or exits 0 for one-shot migration containers).
 * - Always tears down all shadow containers and the shadow network in `finally`.
 */
export async function runShadowDryRun(
  docker: DockerApi,
  stack: StackRecord,
  serviceName: string,
  newImage: string,
  verifyWaitSec = 10,
): Promise<ShadowDryRunResult> {
  const target = stack.containers.find((c) => c.serviceName === serviceName) ?? stack.containers[0];
  const slug = `${stack.name.replace(/[^a-z0-9_-]/gi, '').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
  const netName = `quietus-shadow-net-${slug}`;
  const containerName = `quietus-shadow-${slug}`;

  try {
    await execFileAsync('docker', shadowNetworkArgs(netName), { timeout: 15_000 });

    const runArgs = [
      'run',
      '-d',
      '--name',
      containerName,
      '--network',
      netName,
      '--label',
      'quietus.shadow=true',
      '--pids-limit=256',
      '--memory=1g',
    ];

    // Mount existing bind mounts read-only so config/media can be read without risking live writes
    if (target) {
      for (const m of target.mounts) {
        if (m.type === 'bind' && m.source && m.destination && !m.source.includes('docker.sock')) {
          runArgs.push('-v', `${m.source}:${m.destination}:ro`);
        }
      }
      for (const [k, v] of Object.entries(target.envHints)) {
        runArgs.push('-e', `${k}=${v}`);
      }
    }

    runArgs.push(newImage);
    await execFileAsync('docker', runArgs, { timeout: 60_000 });

    const deadline = Date.now() + Math.max(2, verifyWaitSec) * 1000;
    let lastState = 'created';
    let lastHealth = 'none';
    let lastExitCode: number | null = null;
    let lastErr = '';

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const info = await docker.inspectContainer(containerName).catch(() => null);
      if (!info?.State) continue;
      lastState = info.State.Status ?? 'unknown';
      lastHealth = info.State.Health?.Status ?? 'none';
      lastExitCode = info.State.ExitCode ?? null;
      lastErr = info.State.Error ?? '';

      if (lastHealth === 'healthy') {
        return { ok: true, summary: `Shadow dry-run passed (${newImage} reported healthy)`, logs: '' };
      }
      if (lastHealth === 'unhealthy') {
        const logs = await docker.getContainerLogs(containerName, 40).catch(() => '');
        return { ok: false, summary: `Shadow container reported unhealthy for ${newImage}`, logs };
      }
      if (lastState === 'exited' || lastState === 'dead') {
        const logs = await docker.getContainerLogs(containerName, 40).catch(() => '');
        if (lastExitCode === 0) {
          return { ok: true, summary: `Shadow dry-run exited cleanly (exit 0) for ${newImage}`, logs };
        }
        return {
          ok: false,
          summary: `Shadow container crashed (${lastState}, exit ${lastExitCode ?? '?'}${lastErr ? `: ${lastErr}` : ''}) for ${newImage}`,
          logs,
        };
      }
    }

    const logs = await docker.getContainerLogs(containerName, 40).catch(() => '');
    if (lastState === 'running') {
      return { ok: true, summary: `Shadow dry-run passed (${newImage} stayed running for ${verifyWaitSec}s)`, logs };
    }
    return {
      ok: false,
      summary: `Shadow container did not reach running state (${lastState}${lastErr ? `: ${lastErr}` : ''}) for ${newImage}`,
      logs,
    };
  } catch (err) {
    return {
      ok: false,
      summary: `Shadow dry-run failed to start ${newImage}: ${err instanceof Error ? err.message : String(err)}`,
      logs: '',
    };
  } finally {
    await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 20_000 }).catch(() => undefined);
    await execFileAsync('docker', ['network', 'rm', netName], { timeout: 15_000 }).catch(() => undefined);
  }
}
