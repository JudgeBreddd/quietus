/**
 * Runs only in the short-lived container that DockerClient.startOwnRemoval starts on a helper's machine, because a
 * container cannot remove itself. It stops and removes the one container whose full id it was given, and nothing else:
 * no force, no volumes (`-v`), no image. Imports only built-ins.
 */
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

const id = process.argv[2] ?? '';
if (process.argv.length !== 3 || !/^[0-9a-f]{64}$/.test(id)) {
  process.stderr.write('usage: take-away.js <full container id>\n');
  process.exit(2);
}
const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'inherit', timeout: 60_000 });
// The helper first tells the main Quietus that this started.
await wait(2_000);
for (let left = 3; ; left--) {
  try {
    docker('stop', '-t', '15', id);
    docker('rm', id);
    break;
  } catch {
    if (left === 1) process.exit(1);
    await wait(2_000);
  }
}
