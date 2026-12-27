/**
 * The host check (C05 round 5 P2-2), run only inside the short-lived helper DockerClient.resolveOnHost starts: the
 * host's `/` is mounted read-only at `--root`, and each path after `--` is resolved under it by the same
 * resolveHostPath the guard uses. Prints one JSON object, path -> HostPath. Reads only; imports only fs and path.
 */
import { resolveHostPath } from './compose-args.js';

const args = process.argv.slice(2);
const at = args.indexOf('--');
const rootAt = args.indexOf('--root');
const root = rootAt >= 0 ? args[rootAt + 1] : undefined;
if (!root || at < 0) {
  process.stderr.write('usage: resolve-host.js --root <dir> -- <host path>...\n');
  process.exit(2);
}
const out = Object.fromEntries(args.slice(at + 1).map((p) => [p, resolveHostPath(p, null, root)]));
process.stdout.write(`${JSON.stringify(out)}\n`);
