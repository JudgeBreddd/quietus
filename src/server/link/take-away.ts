/**
 * Runs only in the short-lived container that DockerClient.startOwnRemoval starts on a helper's machine, because a
 * container cannot remove itself. It stops and removes the one container whose full id it was given, and nothing else:
 * no force, no volumes (`-v`), no image. It begins only after the helper's go: its own container's name then ends in `-go`.
 * Nothing goes out after the given end, which lies inside the helper's pause (link/own.ts). Imports only built-ins.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

const [id = '', until = ''] = process.argv.slice(2);
if (process.argv.length !== 4 || !/^[0-9a-f]{64}$/.test(id) || !/^\d{13}$/.test(until)) {
  process.stderr.write('usage: take-away.js <full container id> <end, in ms since 1970>\n');
  process.exit(2);
}
const left = () => Number(until) - Date.now();
/** Each call may take the time that is left, and at most a minute. */
function docker(...args: string[]): string {
  const timeout = Math.min(60_000, left());
  if (timeout <= 0) process.exit(1);
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout, killSignal: 'SIGKILL' });
}
function told(): boolean {
  try {
    // Docker names a container's host after its id.
    return docker('container', 'inspect', '-f', '{{.Name}}', os.hostname()).trim().endsWith('-go');
  } catch {
    return false;
  }
}
while (!told()) await wait(500);
// The helper first tells the main Quietus that this started.
await wait(2_000);
/** A stop takes up to 15 seconds, and the rm after it must fit too: a helper that is stopped and stays is no use. */
const TRY_MS = 20_000;
for (let tries = 3; tries > 0 && left() > TRY_MS; tries--) {
  try {
    docker('stop', '-t', '15', id);
    docker('rm', id);
    process.exit(0);
  } catch {
    await wait(2_000);
  }
}
process.exit(1);
