import fs from 'node:fs';
import path from 'node:path';
import type { SetupCheck } from '../shared/types.js';
import type { QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';

const GB = 1024 ** 3;
const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** U02: what a new install gets wrong most, each in its own plain sentence. Changes nothing. */
export async function setupChecks(deps: {
  db: QuietusDB;
  docker: DockerApi;
  stacksDir: string;
  backupsDir: string;
  freeBytes: (dir: string) => number;
  /** Whether agents run here: without them their image is not asked for. */
  agents: boolean;
}): Promise<SetupCheck[]> {
  const { db, docker, stacksDir, backupsDir } = deps;
  const dockerOk = await docker.ping().catch(() => false);
  const checks: SetupCheck[] = [
    dockerOk
      ? { id: 'docker', ok: true, message: 'Docker answers.' }
      : { id: 'docker', ok: false, message: 'Quietus cannot reach Docker. Check that the Docker socket is mounted into the Quietus container and that Docker is running.' },
  ];

  // The stacks and image checks ask Docker: with Docker down they would only repeat the line above.
  if (dockerOk) checks.push(await stacksCheck(docker, stacksDir));

  try {
    // A real write, not a permission bit: a read-only mount and a full disk both fail here.
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.rmdirSync(fs.mkdtempSync(path.join(backupsDir, '.write-check-')));
    const free = deps.freeBytes(backupsDir);
    const room = `${(free / GB).toFixed(1)} GB free`;
    checks.push(
      free < GB
        ? { id: 'backups', ok: false, message: `The backups folder ${backupsDir} is almost full: ${room}. Backups, and the updates that need one, will be refused.` }
        : { id: 'backups', ok: true, message: `The backups folder can be written, ${room}.` },
    );
  } catch (err) {
    checks.push({ id: 'backups', ok: false, message: `Quietus cannot write to the backups folder ${backupsDir}: ${why(err)}` });
  }

  if (dockerOk && deps.agents) checks.push(await agentImageCheck(db, docker));
  return checks;
}

async function stacksCheck(docker: DockerApi, stacksDir: string): Promise<SetupCheck> {
  if (!fs.existsSync(stacksDir)) return { id: 'stacks', ok: false, message: `The stacks folder ${stacksDir} does not exist here. Mount it into the Quietus container, or set QUIETUS_STACKS_DIR.` };
  try {
    const r = await docker.checkOwnStacksMount(stacksDir);
    if (!r.ok) return { id: 'stacks', ok: false, message: r.message };
    if (r.warning) return { id: 'stacks', ok: false, message: r.warning };
    return { id: 'stacks', ok: true, message: `The stacks folder ${stacksDir} is the same path inside and outside Quietus.` };
  } catch (err) {
    return { id: 'stacks', ok: false, message: `Quietus could not check the stacks folder ${stacksDir}: ${why(err)}` };
  }
}

async function agentImageCheck(db: QuietusDB, docker: DockerApi): Promise<SetupCheck> {
  const wanted = [...new Set(db.getSettings().providerChain.filter((p) => p.enabled).map((p) => p.sandboxImage))];
  if (!wanted.length) return { id: 'agent-image', ok: true, message: 'No agent provider is on, so no agent image is needed.' };
  try {
    const have = new Set((await docker.listImages()).flatMap((i) => [...i.repoTags, ...(i.repoDigests ?? [])]));
    const missing = wanted.filter((w) => !have.has(w));
    if (missing.length) return { id: 'agent-image', ok: false, message: `The agent image is not on this server yet. To get it: ${missing.map((m) => `docker pull ${m}`).join(' && ')}` };
    return { id: 'agent-image', ok: true, message: 'The agent image is on this server.' };
  } catch (err) {
    return { id: 'agent-image', ok: false, message: `Quietus could not list the images on this server: ${why(err)}` };
  }
}
