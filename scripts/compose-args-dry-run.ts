/**
 * Dry run of R03's compose args: for every stack Quietus would discover (compose projects of running containers plus
 * stack folders on disk), print the `docker compose` flags it would use and where they came from. Executes no
 * compose command: it only reads the stacks folder and the Docker API's container list.
 *
 *   tsx scripts/compose-args-dry-run.ts [stacksDir]     (default: $QUIETUS_STACKS_DIR, else /stacks)
 */
import { composeArgs, stackComposeTarget } from '../src/server/compose-args.js';
import { listComposeStacksOnDisk, resolveStackComposePath } from '../src/server/compose.js';
import { DockerClient } from '../src/server/docker.js';
import type { ContainerRecord } from '../src/shared/types.js';

const stacksDir = process.argv[2] || process.env.QUIETUS_STACKS_DIR || '/stacks';
const docker = new DockerClient(process.env.DOCKER_HOST || '/var/run/docker.sock', () => []); // a dry run over one target: no other stacks to compare

const byStack = new Map<string, ContainerRecord[]>();
for (const c of await docker.listContainers()) {
  if (!c.labels['com.docker.compose.project']) continue;
  byStack.set(c.stackName, [...(byStack.get(c.stackName) ?? []), c]);
}
for (const s of listComposeStacksOnDisk(stacksDir)) if (!byStack.has(s.name)) byStack.set(s.name, []);

console.log(`stacks folder: ${stacksDir}`);
let fromLabels = 0;
let fromFolder = 0;
let skipped = 0;
for (const name of [...byStack.keys()].sort()) {
  const containers = byStack.get(name) ?? [];
  const stack = { name, containers };
  const labels = stackComposeTarget(stacksDir, stack).labels ?? {};
  const workingDir = labels['com.docker.compose.project.working_dir'] ?? '';
  try {
    const composeFile = resolveStackComposePath(stacksDir, name, containers[0]?.composeFile ?? null, null);
    const args = composeArgs(stackComposeTarget(stacksDir, stack, composeFile));
    const dir = args[args.indexOf('--project-directory') + 1];
    let source: string;
    if (workingDir && dir === workingDir) {
      source = 'matches its own Docker labels';
      fromLabels += 1;
    } else {
      source = workingDir ? `stacks folder (label working_dir ${workingDir} not trusted)` : 'stacks folder (no containers)';
      fromFolder += 1;
    }
    const files = args.filter((_, i) => args[i - 1] === '-f');
    const labelFiles = labels['com.docker.compose.project.config_files'] ?? '';
    console.log(`${name}: ${source}\n  docker compose ${args.join(' ')}`);
    console.log(`  config_files label: ${labelFiles || '(none)'}\n  -f list (${files.length}): ${files.join(', ')}`);
  } catch (err) {
    skipped += 1;
    console.log(`${name}: skipped, ${err instanceof Error ? err.message : String(err)}${workingDir ? ` (label working_dir ${workingDir})` : ''}`);
  }
}
console.log(`\n${byStack.size} stacks: ${fromLabels} from their labels, ${fromFolder} from the stacks folder, ${skipped} skipped. Nothing was executed.`);
