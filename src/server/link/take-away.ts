/**
 * Runs only in the short-lived container that DockerClient.startOwnRemoval starts on a helper's machine, because a
 * container cannot remove itself. It stops and removes the one container whose full id it was given, and nothing else:
 * no force, no volumes (`-v`), no image. It begins only after the helper's go: its own container's name then ends in `-go`.
 * No stop goes out after the given end, which lies inside the helper's pause (link/own.ts). Imports only built-ins.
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
function docker(timeout: number, ...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout, killSignal: 'SIGKILL' });
}
/** Until the end: each call may take the time that is left, and at most a minute. */
function inTime(...args: string[]): string {
  const timeout = Math.min(60_000, left());
  if (timeout <= 0) process.exit(1);
  return docker(timeout, ...args);
}
function told(): boolean {
  try {
    // Docker names a container's host after its id.
    return inTime('container', 'inspect', '-f', '{{.Name}}', os.hostname()).trim().endsWith('-go');
  } catch {
    return false;
  }
}
while (!told()) await wait(500);
// The helper first tells the main Quietus that this started.
await wait(2_000);
/** A stop takes up to 15 seconds, and must end inside the pause. */
const TRY_MS = 20_000;
/** Docker refuses this for a container that runs, so it can cut nothing off, and it may go out after the end too. */
async function remove(tries: number): Promise<void> {
  for (; tries > 0; tries--) {
    try {
      docker(10_000, 'rm', id);
      process.exit(0);
    } catch {
      await wait(2_000);
    }
  }
}
let sent = false;
for (let tries = 3; tries > 0 && left() > TRY_MS; tries--) {
  sent = true;
  try {
    inTime('stop', '-t', '15', id);
  } catch {
    await wait(2_000);
    continue;
  }
  await remove(1);
}
// A stop without an answer may have worked, and a helper that is stopped and stays is no use.
if (sent) await remove(5);
process.exit(1);
