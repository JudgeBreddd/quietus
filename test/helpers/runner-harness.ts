import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QuietusSettings } from '../../src/shared/types.js';
import { OperationLockManager } from '../../src/server/locks.js';
import type { DockerRun } from '../../src/server/rehearsal/helper.js';
import type { ProvenAgainst, Recipe } from '../../src/server/rehearsal/recipe.js';
import { RehearsalRunner } from '../../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../../src/server/rehearsal/store.js';
import { makeContainer, makeStack } from './make-stack.js';

// C05 part 2: a RehearsalRunner over a fake docker, shared by the agent-session runner tests.
export const OLD = `sha256:${'a'.repeat(64)}`;
export const NEW = `sha256:${'b'.repeat(64)}`;
const REHEARSALS_TABLE =
  "CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)";

export const good: Recipe = { v: 1, stack: 's1', steps: [{ type: 'set-image', service: 'app', digest: NEW }, { type: 'exec', service: 'app', cmd: ['migrate'] }], costs: [], provenAgainst: null };

export async function harness(settings: Partial<QuietusSettings> = {}, logs: (container: string, calls: string[][]) => string = () => '') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qc05-run-'));
  const stacksDir = path.join(root, 'stacks');
  await mkdir(path.join(stacksDir, 's1'), { recursive: true });
  await writeFile(path.join(stacksDir, 's1', 'compose.yml'), 'services:\n  app:\n    image: app:1\n');
  const reh = path.join(root, 'reh');
  await mkdir(reh);
  let t = Date.parse('2026-12-10T00:00:00Z');
  const started = new Date(t).toISOString();
  const calls: string[][] = [];
  const run: DockerRun = async (a) => {
    calls.push(a);
    if (a[0] === 'compose' && a.includes('config') && a.includes('json')) return JSON.stringify({ name: 's1', services: { app: { image: 'app:1' } } });
    if (a[0] === 'inspect') {
      return JSON.stringify(a.slice(3).map((n) => ({ Name: `/${n}`, Image: 'sha256:img', Config: { Image: 'app:1', Env: [] }, State: { Status: 'running', StartedAt: started, ExitCode: 0, Health: { Status: 'healthy' } }, RestartCount: 0 })));
    }
    if (a[0] === 'image') return JSON.stringify([`app@${OLD}`]);
    if (a[0] === 'network' && a[1] === 'inspect') return '[]';
    if (a[0] === 'exec') return 'ok\n';
    return '';
  };
  const proved: [string, ProvenAgainst][] = [];
  const db = new DatabaseSync(':memory:');
  db.exec(REHEARSALS_TABLE);
  const store = new RehearsalStore(db);
  const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' })] });
  const runner = new RehearsalRunner({
    run, logs: async (c) => logs(c, calls), db: { getSettings: () => ({ rehearsalDir: reh, ...settings }) as QuietusSettings, getStack: () => stack }, store, locks: new OperationLockManager(),
    stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me', sleep: async () => undefined, now: () => (t += 30_000), liveOldMs: 10,
    recipes: { get: () => null, prove: (id, p) => void proved.push([id, p]) },
  });
  const project = (c: string[]) => c[0] === 'compose' && c[1] === '-p' ? c[2] : undefined;
  const downs = () => calls.filter((c) => c[0] === 'compose' && c.includes('down')).map(project);
  return { runner, calls, proved, store, reh, downs, project };
}

