import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import YAML from 'yaml';
import type { QuietusSettings } from '../src/shared/types.js';
import { OperationLockManager } from '../src/server/locks.js';
import type { DockerRun } from '../src/server/rehearsal/helper.js';
import type { ProvenAgainst, Recipe, RecipeStep } from '../src/server/rehearsal/recipe.js';
import { type CopySession, RehearsalRunner } from '../src/server/rehearsal/runner.js';
import { RehearsalStore } from '../src/server/rehearsal/store.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

// R32: a rehearsal edits the files Compose itself reads (.env, env_file targets) in its own copy, never on live.
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const COMPOSE = ['services:', '  app:', '    image: app:${TAG}', '    environment:', '      FLAG: ${FLAG}', '    env_file:', '      - app.env', ''].join('\n');
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const edit = (file: string, from: string, to: string): RecipeStep => ({ type: 'edit-config-line', file, old: from, new: to });
type Def = { services: { app: { image: string; environment: Record<string, string> } } };

/**
 * A runner over a fake docker whose `compose config` answers from the files Compose would read with those flags: the
 * last --env-file (else the stack folder's .env) and the app's env_file, which a later -f file can replace.
 */
async function rig(before?: (dir: string, root: string) => Promise<void>, opt: { db?: boolean; configFails?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qr32-'));
  const stacksDir = path.join(root, 'stacks');
  const dir = path.join(stacksDir, 's1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'compose.yml'), COMPOSE);
  await writeFile(path.join(dir, '.env'), 'TAG=1\nFLAG=0\n');
  await writeFile(path.join(dir, 'app.env'), 'MODE=old\n');
  await writeFile(path.join(root, 'outside.env'), 'FLAG=0\n');
  await before?.(dir, root);
  const reh = path.join(root, 'reh');
  await mkdir(reh);
  let t = Date.parse('2026-12-10T00:00:00Z');
  const started = new Date(t).toISOString();
  const calls: string[][] = [];
  const overrides: string[] = [];
  const pairs = (file: string): Record<string, string> => Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const run: DockerRun = async (a) => {
    calls.push(a);
    if (a[0] === 'compose' && a.includes('config') && a.includes('json')) {
      const flag = (f: string) => a.flatMap((x, i) => (a[i - 1] === f ? [x] : []));
      if (opt.configFails && a.includes('--env-file')) throw new Error(`Command failed: docker compose --project-directory ${dir} config: invalid`);
      const vars = pairs(flag('--env-file').at(-1) ?? path.join(dir, '.env'));
      let envFile = path.join(dir, 'app.env');
      for (const f of flag('-f').slice(1)) {
        const text = fs.readFileSync(f, 'utf8');
        overrides.push(text);
        const first: unknown = (YAML.parse(text, { logLevel: 'silent' }) as { services?: { app?: { env_file?: unknown[] } } }).services?.app?.env_file?.[0];
        if (first) envFile = typeof first === 'string' ? first : (first as { path: string }).path;
      }
      const db = opt.db ? { db: { image: 'db:1', environment: { FLAG: vars.FLAG ?? '' } } } : {};
      return JSON.stringify({ name: 's1', services: { app: { image: `app:${vars.TAG ?? ''}`, environment: { ...pairs(envFile), FLAG: vars.FLAG ?? '' } }, ...db } });
    }
    if (a[0] === 'inspect') {
      return JSON.stringify(a.slice(3).map((n) => ({ Name: `/${n}`, Image: 'sha256:img', Config: { Image: 'app:1', Env: [] }, State: { Status: 'running', StartedAt: started, ExitCode: 0, Health: { Status: 'healthy' } }, RestartCount: 0 })));
    }
    if (a[0] === 'image') return JSON.stringify([`app@${OLD}`]);
    if (a[0] === 'network' && a[1] === 'inspect') return '[]';
    return '';
  };
  const proved: [string, ProvenAgainst][] = [];
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE rehearsals (id TEXT PRIMARY KEY, stack TEXT, service TEXT, old_digest TEXT, new_digest TEXT, network TEXT, result TEXT, reasons_json TEXT NOT NULL DEFAULT '[]', report_json TEXT, started_at TEXT, finished_at TEXT)");
  const store = new RehearsalStore(db);
  const stack = makeStack({ name: 's1', containers: [makeContainer({ name: 's1-app-1', serviceName: 'app' }), ...(opt.db ? [makeContainer({ name: 's1-db-1', serviceName: 'db' })] : [])] });
  let rec: Recipe | null = null;
  const runner = new RehearsalRunner({
    run, logs: async () => '', db: { getSettings: () => ({ rehearsalDir: reh }) as QuietusSettings, getStack: () => stack }, store, locks: new OperationLockManager(),
    stacksDir, selfImage: async () => 'img', checkDir: async () => null, owner: 'me', sleep: async () => undefined, now: () => (t += 30_000),
    recipes: { get: () => rec, prove: (id, p) => void proved.push([id, p]) },
  });
  const live = { env: path.join(dir, '.env'), appEnv: path.join(dir, 'app.env'), outside: path.join(root, 'outside.env') };
  const shas = () => Object.values(live).map(sha);
  const liveBefore = shas();
  /** Replays the steps (after a set-image) on a copy; the candidate definition is read back from the scratch folder. */
  const replay = async (...steps: RecipeStep[]) => {
    rec = { v: 1, stack: 's1', steps: [{ type: 'set-image', service: 'app', digest: NEW }, ...steps], costs: [], provenAgainst: null };
    const rep = await runner.start({ stack: 's1', service: 'app', newDigest: NEW, recipeId: 'rc1' }).done;
    const [id] = fs.readdirSync(path.join(reh, 'qreh')).filter((d) => !d.startsWith('.'));
    const candidate = JSON.parse(await readFile(path.join(reh, 'qreh', id ?? '', 'candidate.json'), 'utf8')) as Def;
    return { rep, candidate, why: [...rep.reasons, ...rep.log].join('\n') };
  };
  const session = (fn: (copy: CopySession, def: () => Def) => Promise<void>) =>
    runner.start({ stack: 's1', service: 'app', session: (copy) => fn(copy, () => JSON.parse(fs.readFileSync(path.join(reh, 'qreh', copy.id, 'session.json'), 'utf8')) as Def) }).done;
  const configCalls = () => calls.filter((c) => c[0] === 'compose' && c.includes('config') && c.includes('json'));
  return { replay, session, proved, calls, configCalls, overrides, live, shas, liveBefore, reh };
}

describe('R32: a rehearsal edits .env and env_file targets in its own copy', () => {
  it('an edit of .env passes: the candidate gets the new value', async () => {
    const r = await rig();
    const { rep, candidate, why } = await r.replay(edit('.env', 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'passed', why);
    assert.equal(candidate.services.app.environment.FLAG, '1');
    assert.equal(candidate.services.app.environment.MODE, 'old');
    assert.equal(r.proved.length, 1);
  });

  it('an edit of .env never changes the live file (sha before = sha after), and Compose read a copy in the rehearsal folder', async () => {
    const r = await rig();
    const { rep, why } = await r.replay(edit('.env', 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'passed', why);
    assert.deepEqual(r.shas(), r.liveBefore);
    const copy = r.configCalls().at(-1)?.flatMap((x, i, a) => (a[i - 1] === '--env-file' ? [x] : []))[0] ?? '';
    assert.ok(copy.startsWith(path.join(r.reh, 'qreh') + path.sep), `--env-file ${copy}`);
    assert.equal(fs.readFileSync(copy, 'utf8'), 'TAG=1\nFLAG=1\n');
  });

  it('an edit of an env_file target passes: the candidate gets the new value, the live file is unchanged', async () => {
    const r = await rig();
    const { rep, candidate, why } = await r.replay(edit('app.env', 'MODE=old', 'MODE=new'));
    assert.equal(rep.result, 'passed', why);
    assert.equal(candidate.services.app.environment.MODE, 'new');
    assert.deepEqual(r.shas(), r.liveBefore);
    assert.match(r.overrides.at(-1) ?? '', /^services:\n {2}"app":\n {4}env_file: !override \[/);
  });

  it('two edits of the same file add up on the copy', async () => {
    const r = await rig(async (dir) => writeFile(path.join(dir, 'app.env'), 'MODE=old\nLEVEL=1\n'));
    const { rep, candidate, why } = await r.replay(edit('app.env', 'MODE=old', 'MODE=new'), edit('app.env', 'LEVEL=1', 'LEVEL=2'));
    assert.equal(rep.result, 'passed', why);
    assert.deepEqual({ MODE: candidate.services.app.environment.MODE, LEVEL: candidate.services.app.environment.LEVEL }, { MODE: 'new', LEVEL: '2' });
  });

  it('a line removed from an env file takes the variable off the candidate', async () => {
    const r = await rig(async (dir) => writeFile(path.join(dir, 'app.env'), 'MODE=old\nLEVEL=1\n'));
    const { rep, candidate, why } = await r.replay(edit('app.env', 'LEVEL=1', '# LEVEL=1'));
    assert.equal(rep.result, 'passed', why);
    assert.equal('LEVEL' in candidate.services.app.environment, false);
  });

  it('an edit that moves more than environment (the image tag variable) is refused with its step and reason', async () => {
    const r = await rig();
    const { rep, why } = await r.replay(edit('.env', 'TAG=1', 'TAG=2'));
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 2 edit-config-line: \.env: the edit changes more of the stack than container environment/, why);
    assert.deepEqual(r.proved, []);
    assert.deepEqual(r.shas(), r.liveBefore);
  });

  it('a file that is neither in a mount nor read by Compose is still refused', async () => {
    const r = await rig(async (dir) => writeFile(path.join(dir, 'notes.env'), 'A=1\n'));
    const { rep } = await r.replay(edit('notes.env', 'A=1', 'A=2'));
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 2 edit-config-line: notes\.env is in no copied mount/);
  });

  it('a session step on .env recreates the service with the new value, the copy reads back edited, live does not', async () => {
    const r = await rig();
    let read = '';
    let def: Def | null = null;
    await r.session(async (copy, readDef) => {
      const step = await copy.step(edit('.env', 'FLAG=0', 'FLAG=1'));
      assert.deepEqual(step, { ok: true });
      read = await copy.readFile('.env');
      def = readDef();
    });
    assert.equal(read, 'TAG=***\nFLAG=1\n');
    assert.equal((def as Def | null)?.services.app.environment.FLAG, '1');
    assert.ok(r.calls.some((c) => c[0] === 'compose' && c.some((x) => x.endsWith('session.json')) && c.slice(-4).join(' ') === 'up -d --no-deps app'), 'app was recreated');
    assert.deepEqual(r.shas(), r.liveBefore);
  });

  it('a session reads .env showing only values the stack hands to a service and that are no secret; the rest and every continuation line are masked', async () => {
    const env = ['# flags', 'TAG=1', 'FLAG=0', 'DB_PASSWORD=hunter22', 'HOOK=https://x.test/hook/abc', 'KEY="line1', 'line2"', ''].join('\n');
    const r = await rig(async (dir) => writeFile(path.join(dir, '.env'), env));
    let read = '';
    await r.session(async (copy) => {
      read = await copy.readFile('.env');
    });
    assert.equal(read, ['# flags', 'TAG=***', 'FLAG=0', 'DB_PASSWORD=***', 'HOOK=***', 'KEY=***', '***', ''].join('\n'));
  });

  it('a session reads .env showing a non-secret value whose name a service environment only interpolates', async () => {
    const r = await rig(async (dir) => {
      await writeFile(path.join(dir, 'compose.yml'), 'services:\n  app:\n    image: app:${TAG}\n    environment:\n      FLAG: ${APP_FLAG}\n      API: "${API_TOKEN:-none}"\n      PRICE: $$NOT_A_VAR\n');
      await writeFile(path.join(dir, '.env'), 'TAG=1\nAPP_FLAG=0\nAPI_TOKEN=abcdefgh12345678\nNOT_A_VAR=1\n');
    });
    let read = '';
    await r.session(async (copy) => {
      read = await copy.readFile('.env');
    });
    assert.equal(read, 'TAG=***\nAPP_FLAG=0\nAPI_TOKEN=***\nNOT_A_VAR=***\n');
  });

  it('an edit that changes the environment of a service other than the updated one is refused: live recreates only the updated service', async () => {
    const r = await rig(undefined, { db: true });
    const { rep, why } = await r.replay(edit('.env', 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'failed', why);
    assert.match(rep.reasons.join('\n'), /recipe step 2 edit-config-line: \.env: the edit changes the environment of db; only the updated service's environment can be set on the live stack/);
    assert.deepEqual(r.proved, []);
  });

  it('Compose refusing the edited file fails the step with a fixed reason; its own message (host paths) goes to the log only', async () => {
    const r = await rig(undefined, { configFails: true });
    const { rep } = await r.replay(edit('.env', 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 2 edit-config-line: \.env: Compose refused the stack with this edit \(its message is in the rehearsal log\)$/m);
    assert.doesNotMatch(rep.reasons.join('\n'), /project-directory/);
    assert.match(rep.log.join('\n'), /compose config with the edited \.env failed: .*config: invalid/);
  });

  it('a session reset puts the env file copy back to what live has', async () => {
    const r = await rig();
    let read = '';
    let def: Def | null = null;
    await r.session(async (copy, readDef) => {
      await copy.step(edit('.env', 'FLAG=0', 'FLAG=1'));
      await copy.reset();
      read = await copy.readFile('.env');
      assert.deepEqual(await copy.step(edit('.env', 'FLAG=0', 'FLAG=2')), { ok: true });
      def = readDef();
    });
    assert.equal(read, 'TAG=***\nFLAG=0\n');
    assert.equal((def as Def | null)?.services.app.environment.FLAG, '2');
  });
});

describe('R32: a path that leaves the stack folder is refused', () => {
  const refused = async (file: string, why: RegExp, before?: (dir: string, root: string) => Promise<void>) => {
    const r = await rig(before);
    const { rep } = await r.replay(edit(file, 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), why);
    assert.deepEqual(r.proved, []);
    assert.deepEqual(r.shas(), r.liveBefore, 'no file changed, in the stack folder or outside it');
    assert.equal(r.configCalls().some((c) => c.includes('--env-file')), false, 'Compose was never asked with a copy');
  };

  it('../outside.env', () => refused('../outside.env', /recipe step 2 edit-config-line: Path traversal rejected/));

  it('an absolute path', async () => {
    const r = await rig();
    const { rep } = await r.replay(edit(r.live.outside, 'FLAG=0', 'FLAG=1'));
    assert.equal(rep.result, 'failed');
    assert.match(rep.reasons.join('\n'), /recipe step 2 edit-config-line: Path traversal rejected/);
    assert.deepEqual(r.shas(), r.liveBefore);
  });

  it('a .env that is a symlink pointing out of the stack folder', () =>
    refused('.env', /recipe step 2 edit-config-line: .*symlink points outside the stack folder/, async (dir, root) => {
      fs.rmSync(path.join(dir, '.env'));
      await symlink(path.join(root, 'outside.env'), path.join(dir, '.env'));
    }));

  it('an env_file target that is a symlink pointing out of the stack folder', () =>
    refused('app.env', /recipe step 2 edit-config-line: .*symlink points outside the stack folder/, async (dir, root) => {
      fs.rmSync(path.join(dir, 'app.env'));
      await symlink(path.join(root, 'outside.env'), path.join(dir, 'app.env'));
    }));
});
