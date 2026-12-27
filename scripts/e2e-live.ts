#!/usr/bin/env tsx
/**
 * Repeatable full-stack live integration test harness for Quietus.
 * Safe to run on any Docker host: uses strictly prefixed `quietus-e2e-*` containers
 * and volumes, never touches existing stacks, volumes, or databases, and tears
 * everything down in `finally`.
 *
 * Flags:
 *   --build   Rebuild the test image (and the agent image if --agent/--all) from source first
 *   --image=<ref>        Server image (else env QUIETUS_E2E_IMAGE, else quietus:e2e)
 *   --agent-image=<ref>  Agent image (else env QUIETUS_E2E_AGENT_IMAGE, else quietus-agent:e2e)
 *             quietus(-agent):dev and :latest are refused before any docker call (scripts/e2e-image.ts):
 *             they are the tags a running Quietus uses, and this script may rebuild its images.
 *   --agent   Also run a real ephemeral sandboxed agent (L1, sonnet by default) against a
 *             throwaway broken container, verifying isolation, secret redaction, and work log
 *   --ui      Also run a headless browser login check (playwright-core; uses the Chromium in the
 *             Playwright cache, the newest chromium-* there if the expected build is missing, or
 *             QUIETUS_E2E_CHROMIUM=<path>). No browser = the check fails as skipped.
 *   --all     Run everything (base live suite + --ui + --agent)
 *
 * Every container and volume it makes carries the label quietus-test=1; cleanup removes only those.
 * Every check is listed at the end as passed / failed / not requested (scripts/live-summary.ts).
 * A requested check that could not run counts as failed, and any failure exits non-zero.
 *
 * Usage:
 *   pnpm run test:e2e:live
 *   pnpm run test:e2e:live -- --agent
 *   pnpm run test:e2e:all
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachedChromium } from './chromium-path.mjs';
import { pickE2eImage } from './e2e-image.js';
import { buildInnerScript } from './e2e-inner-build.js';
import { BASE_CHECKS, INNER_EXIT_CHECK, type LiveCheck, baseOutcomes, redactSecrets, summarizeLiveChecks } from './live-summary.js';

const args = new Set(process.argv.slice(2));
const RUN_ALL = args.has('--all');
const FORCE_BUILD = args.has('--build');
const RUN_AGENT = RUN_ALL || args.has('--agent');
const RUN_UI = RUN_ALL || args.has('--ui');

// Refuse a production tag before any docker call: the run may `docker build -t` these images.
const serverImage = pickE2eImage('server', process.argv.slice(2), process.env);
const agentImage = pickE2eImage('agent', process.argv.slice(2), process.env);
for (const choice of [serverImage, agentImage]) {
  if (!choice.ok) {
    console.error(`e2e-live: ${choice.error}`);
    process.exit(2);
  }
}
const IMAGE = serverImage.ok ? serverImage.image : '';
const AGENT_IMAGE = agentImage.ok ? agentImage.image : '';
const AGENT_MODEL = process.env.QUIETUS_E2E_MODEL || 'sonnet';
const E2E_PORT = Number(process.env.QUIETUS_E2E_PORT || 18191);
const TEST_LABEL = 'quietus-test=1';
const startMs = Date.now();

// Checks 1-5 (scripts/e2e-inner.ts) run inside one container; baseOutcomes() reads its PASS lines and exit code.
let baseChecks: LiveCheck[] = [...BASE_CHECKS, INNER_EXIT_CHECK].map((name) => ({ name, requested: true }));
const uiCheck: LiveCheck = { name: 'UI login reaches Overview (--ui)', requested: RUN_UI };
const agentCheck: LiveCheck = { name: '6 sandboxed agent (--agent)', requested: RUN_AGENT };

/** Thrown when a requested check cannot run at all (no browser); it is reported as skipped, which fails. */
class SkipError extends Error {}

function errMsg(err: unknown): string {
  return redactSecrets((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '');
}

async function record(check: LiveCheck, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    check.outcome = 'passed';
  } catch (err) {
    check.outcome = err instanceof SkipError ? 'skipped' : 'failed';
    check.detail = errMsg(err);
  }
}

/** Runs a command, streams its stdout through, and returns the exit code and the stdout text. */
function runStreaming(cmd: string, cmdArgs: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (b: Buffer) => {
      process.stdout.write(b);
      out += b.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

function run(cmd: string, cmdArgs: string[], opts?: { stdio?: 'inherit' | 'pipe'; allowFail?: boolean }): string {
  try {
    return execFileSync(cmd, cmdArgs, {
      encoding: 'utf8',
      stdio: opts?.stdio ?? 'pipe',
    });
  } catch (err) {
    if (opts?.allowFail) return '';
    throw err;
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function listNames(kind: 'ps' | 'volume', filters: string[]): string[] {
  const cmd = kind === 'ps' ? ['ps', '-a', '--format', '{{.Names}}'] : ['volume', 'ls', '--format', '{{.Name}}'];
  const out = run('docker', [...cmd, ...filters.flatMap((f) => ['--filter', f])], { allowFail: true });
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

// Sandbox containers are named by the Quietus under test (quietus-sandbox-<job id prefix>-...), without our label.
const sandboxesBefore = new Set(listNames('ps', ['name=^quietus-sandbox-']));
let agentJobPrefix: string | null = null;
let agentJobId: string | null = null;

/** Removes only what this script made: labelled quietus-e2e-* objects, and new sandboxes of its own agent job. */
function cleanup(tmpDir: string): void {
  const ours = listNames('ps', [`label=${TEST_LABEL}`, 'name=^quietus-e2e-']).filter((n) => n.startsWith('quietus-e2e-'));
  if (agentJobPrefix) {
    const prefix = `quietus-sandbox-${agentJobPrefix}-`;
    ours.push(...listNames('ps', ['name=^quietus-sandbox-']).filter((n) => n.startsWith(prefix) && !sandboxesBefore.has(n)));
  }
  if (ours.length) run('docker', ['rm', '-f', ...ours], { allowFail: true });
  if (agentJobId) {
    // The job's sandbox network (and proxy) carry quietus.sandbox=<job id>; containers go first so the network is free.
    const label = `label=quietus.sandbox=${agentJobId}`;
    const left = run('docker', ['ps', '-aq', '--filter', label], { allowFail: true }).split('\n').filter(Boolean);
    if (left.length) run('docker', ['rm', '-f', ...left], { allowFail: true });
    const nets = run('docker', ['network', 'ls', '-q', '--filter', label], { allowFail: true }).split('\n').filter(Boolean);
    if (nets.length) run('docker', ['network', 'rm', ...nets], { allowFail: true });
  }
  const vols = listNames('volume', [`label=${TEST_LABEL}`, 'name=^quietus-e2e-']).filter((n) => n.startsWith('quietus-e2e-'));
  if (vols.length) run('docker', ['volume', 'rm', ...vols], { allowFail: true });
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-e2e-'));
process.on('SIGINT', () => {
  cleanup(tmpDir);
  process.exit(130);
});

async function runAgentAndUiChecks(): Promise<void> {
  const dataDir = path.join(tmpDir, 'agent-data');
  const stacksDir = path.join(tmpDir, 'agent-stacks');
  const backupsDir = path.join(tmpDir, 'agent-backups');
  const brokenDir = path.join(stacksDir, 'quietus-e2e-broken');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  const CANARY = 'canary-secret-never-leak-999';
  fs.writeFileSync(
    path.join(brokenDir, 'docker-compose.yml'),
    [
      'services:',
      '  app:',
      '    image: alpine:latest',
      '    environment:',
      `      E2E_DB_PASSWORD: ${CANARY}`,
      '      APP_MODE: test',
    ].join('\n') + '\n',
    'utf8',
  );

  // Start a throwaway crashed container for the agent to diagnose
  run('docker', [
    'run',
    '-d',
    '--name',
    'quietus-e2e-broken',
    '--label',
    TEST_LABEL,
    '--label',
    'com.docker.compose.project=quietus-e2e-broken',
    '--label',
    'com.docker.compose.service=app',
    '--label',
    'com.docker.compose.project.config_files=/stacks/quietus-e2e-broken/docker-compose.yml',
    'alpine:latest',
    'sh',
    '-c',
    'echo "E2E simulated fatal error: missing /config/app.toml" >&2; exit 1',
  ]);

  // Start an isolated Quietus test server on E2E_PORT
  const envArgs = [
    '-e', `QUIETUS_PORT=${E2E_PORT}`,
    '-e', `QUIETUS_HOST=0.0.0.0`,
    '-e', `QUIETUS_PUBLIC_URL=http://host.docker.internal:${E2E_PORT}`,
  ];
  // Name only: docker reads the value from this process's environment, so it never sits in argv or an error.
  if (process.env.ANTHROPIC_API_KEY) envArgs.push('-e', 'ANTHROPIC_API_KEY');

  run('docker', [
    'run',
    '-d',
    '--name',
    'quietus-e2e-server',
    '--label',
    TEST_LABEL,
    '--memory',
    '2g',
    '--cpus',
    '2',
    '--add-host=host.docker.internal:host-gateway',
    '-p',
    `${E2E_PORT}:${E2E_PORT}`,
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-v',
    `${dataDir}:/data`,
    '-v',
    `${stacksDir}:/stacks`,
    '-v',
    `${backupsDir}:/backups`,
    ...envArgs,
    IMAGE,
  ]);

  const base = `http://127.0.0.1:${E2E_PORT}`;
  let healthy = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {
      // wait
    }
    sleepMs(500);
  }
  if (!healthy) throw new Error(`Isolated quietus-e2e-server on ${base} did not become healthy`);

  // First-boot admin setup
  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'e2eadmin', password: 'E2ePassword123!' }),
  });
  if (!setupRes.ok) throw new Error(`Admin setup failed: ${setupRes.status}`);
  const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  if (!cookie) throw new Error('No session cookie returned from /api/auth/setup');

  if (RUN_UI) await record(uiCheck, () => runUiCheck(base));

  // Real sandboxed agent E2E check (--agent or --all)
  if (RUN_AGENT) await record(agentCheck, async () => {
    const oauthDir = process.env.QUIETUS_E2E_AUTH_DIR || path.join(os.homedir(), '.claude');
    const hasOauth = fs.existsSync(oauthDir);
    const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY);
    if (!hasOauth && !hasApiKey) {
      throw new Error('--agent requires ~/.claude OAuth directory (or QUIETUS_E2E_AUTH_DIR) or ANTHROPIC_API_KEY');
    }

    // Configure provider chain on isolated test server
    const providerChain = [
      {
        id: 'e2e-claude',
        provider: 'claude',
        model: AGENT_MODEL,
        effort: 'low',
        enabled: true,
        authMode: hasOauth ? 'oauth-mount' : 'api-key',
        authPathOrEnv: hasOauth ? oauthDir : 'ANTHROPIC_API_KEY',
        sandboxImage: AGENT_IMAGE,
      },
    ];
    const patchSettingsRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ providerChain, maxTurnsPerAttempt: 8, discordWebhookUrl: '' }),
    });
    if (!patchSettingsRes.ok) throw new Error(`PATCH /api/settings failed: ${patchSettingsRes.status}`);

    // Refresh discovery so quietus-e2e-broken is registered, and set apiTier = L1
    await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Cookie: cookie } });
    await fetch(`${base}/api/stacks/quietus-e2e-broken`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ apiTier: 'L1', tier: 'auto-minor' }),
    });

    // Enqueue a real health-fix job and wait up to 120s for the ephemeral sandbox agent to finish
    console.log(`Starting live sandboxed agent test (${AGENT_IMAGE}, model=${AGENT_MODEL}, auth=${hasOauth ? 'oauth-mount' : 'api-key'})...`);
    const enqRes = await fetch(`${base}/api/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        stackName: 'quietus-e2e-broken',
        kind: 'health-fix',
        summary: 'E2E test: quietus-e2e-broken exited with code 1 (missing /config/app.toml). Diagnose and post worklog.',
      }),
    });
    if (!enqRes.ok) throw new Error(`Failed to enqueue agent job: ${enqRes.status}`);
    const { item } = (await enqRes.json()) as { item: { id: string } };
    agentJobPrefix = item.id.slice(0, 8);
    agentJobId = item.id;

    let finalStatus = 'pending';
    let agentLogs: Array<{ actor: string; stackName: string; summary: string; details: string | null }> = [];
    for (let i = 0; i < 60; i++) {
      sleepMs(2000);
      const qRes = await fetch(`${base}/api/queue`, { headers: { Cookie: cookie } });
      const qData = (await qRes.json()) as {
        queue: Array<{ id: string; status: string }>;
        workLogs: Array<{ actor: string; stackName: string; summary: string; details: string | null }>;
      };
      const cur = qData.queue.find((q) => q.id === item.id);
      if (cur && cur.status !== 'pending' && cur.status !== 'running') {
        finalStatus = cur.status;
        agentLogs = qData.workLogs.filter((l) => l.actor === 'agent' && l.stackName === 'quietus-e2e-broken');
        break;
      }
    }

    if (finalStatus === 'pending' || finalStatus === 'running') {
      throw new Error(`Timed out waiting for sandboxed agent job ${item.id} (status=${finalStatus})`);
    }
    if (agentLogs.length === 0) {
      const qRes2 = await fetch(`${base}/api/queue`, { headers: { Cookie: cookie } });
      const qData2 = (await qRes2.json()) as { workLogs: Array<{ actor: string; summary: string; details: string | null }> };
      const recent = qData2.workLogs.slice(0, 5).map((l) => `[${l.actor}] ${l.summary} :: ${(l.details ?? '').slice(0, 200)}`).join('\n');
      throw new Error(`Sandboxed agent finished (status=${finalStatus}) but posted no actor=agent work log entry.\nRecent logs:\n${recent}`);
    }
    const combinedReport = agentLogs.map((l) => `${l.summary}\n${l.details ?? ''}`).join('\n');
    if (combinedReport.includes(CANARY)) {
      throw new Error('SECURITY FAILURE: Canary secret leaked into agent work log!');
    }
    const leftoverSbx = listNames('ps', [`name=^quietus-sandbox-${agentJobPrefix}-`]).join(' ');
    if (leftoverSbx) {
      throw new Error(`Leftover sandbox container(s) found: ${leftoverSbx}`);
    }
    console.log(`PASS 6 | Live Sandboxed Agent E2E (${AGENT_MODEL}, status=${finalStatus}, secret redacted, zero leftover sandboxes)`);
    console.log(`         Agent summary: ${agentLogs[0]?.summary.slice(0, 140)}`);
  });
}

async function runUiCheck(base: string): Promise<void> {
  let pw: typeof import('playwright-core');
  try {
    pw = await import('playwright-core');
  } catch {
    throw new SkipError('no browser: playwright-core is not installed (pnpm install)');
  }
  let browser: import('playwright-core').Browser;
  const explicit = process.env.QUIETUS_E2E_CHROMIUM;
  try {
    browser = await pw.chromium.launch({ headless: true, executablePath: explicit || undefined });
    console.log(`UI browser: ${explicit || pw.chromium.executablePath()}`);
  } catch (err) {
    // The expected Chromium build may be missing from the cache: fall back to the newest chromium-* there.
    const cached = explicit ? null : (cachedChromium() ?? null);
    if (!cached) throw new SkipError(`no browser: ${errMsg(err)}`);
    try {
      browser = await pw.chromium.launch({ headless: true, executablePath: cached });
      console.log(`UI browser: ${cached} (fallback, the expected build failed: ${errMsg(err)})`);
    } catch (err2) {
      throw new SkipError(`no browser: ${errMsg(err2)}`);
    }
  }
  try {
    const page = await browser.newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.getByLabel('Username', { exact: true }).fill('e2eadmin');
    await page.getByLabel('Password', { exact: true }).fill('E2ePassword123!');
    await page.getByRole('button', { name: 'Sign In' }).click();
    await page.getByRole('button', { name: 'Overview' }).first().waitFor({ timeout: 10_000 });
    console.log('PASS UI | browser login & Overview render verified');
  } finally {
    await browser.close();
  }
}

function allChecks(): LiveCheck[] {
  return [...baseChecks, uiCheck, agentCheck];
}

async function main(): Promise<void> {
  try {
    const hasImage = run('docker', ['images', '-q', IMAGE], { allowFail: true }).trim();
    if (FORCE_BUILD || !hasImage) {
      console.log(`Building ${IMAGE}...`);
      // The Dockerfile labels its builder stage with this id, so only this build's dangling leftover is removed
      // (never `docker image prune`: other projects' images are on the host; dangling=true never matches a tag).
      const buildId = crypto.randomUUID();
      try {
        run('docker', ['build', '-t', IMAGE, '--build-arg', `QUIETUS_BUILD_ID=${buildId}`, '.'], { stdio: 'inherit' });
      } finally {
        const stale = run('docker', ['images', '-q', '-f', 'dangling=true', '-f', 'label=quietus.stage=builder', '-f', `label=quietus.build=${buildId}`], { allowFail: true })
          .split('\n').filter(Boolean);
        if (stale.length) run('docker', ['rmi', ...stale], { allowFail: true });
      }
    }
    if (RUN_AGENT) {
      const hasAgentImg = run('docker', ['images', '-q', AGENT_IMAGE], { allowFail: true }).trim();
      if (FORCE_BUILD || !hasAgentImg) {
        console.log(`Building ${AGENT_IMAGE}...`);
        run('docker', ['build', '-f', 'Dockerfile.agent', '-t', AGENT_IMAGE, '.'], { stdio: 'inherit' });
      }
    }

    cleanup(tmpDir);
    fs.mkdirSync(tmpDir, { recursive: true });
    buildInnerScript(fileURLToPath(new URL('..', import.meta.url)), tmpDir);

    console.log('Starting throwaway test containers (Postgres 16, MariaDB 11, Named Volume)...');
    run('docker', ['volume', 'create', '--label', TEST_LABEL, 'quietus-e2e-vol-data']);
    run('docker', ['run', '-d', '--name', 'quietus-e2e-pg', '--label', TEST_LABEL, '-e', 'POSTGRES_USER=appuser', '-e', 'POSTGRES_PASSWORD=apppass', '-e', 'POSTGRES_DB=appdb', 'postgres:16-alpine']);
    run('docker', ['run', '-d', '--name', 'quietus-e2e-mariadb', '--label', TEST_LABEL, '-e', 'MARIADB_ROOT_PASSWORD=rootpass', 'mariadb:11']);
    run('docker', ['run', '-d', '--name', 'quietus-e2e-vol', '--label', TEST_LABEL, '-v', 'quietus-e2e-vol-data:/data', 'alpine:latest', 'sleep', '300']);

    let ready = false;
    for (let i = 1; i <= 40; i++) {
      const pgOk = run('docker', ['exec', 'quietus-e2e-pg', 'pg_isready', '-U', 'appuser', '-d', 'appdb'], { allowFail: true });
      const mdOk = run('docker', ['exec', 'quietus-e2e-mariadb', 'mariadb', '-uroot', '-prootpass', '-e', 'SELECT 1'], { allowFail: true });
      if (pgOk && mdOk) {
        console.log(`Databases ready in ${i}s.`);
        ready = true;
        break;
      }
      sleepMs(1000);
    }
    if (!ready) throw new Error('Timed out waiting for test databases to become ready');

    const inner = await runStreaming('docker', [
      'run',
      '--rm',
      '--name',
      'quietus-e2e-inner',
      '--label',
      TEST_LABEL,
      '-v',
      '/var/run/docker.sock:/var/run/docker.sock',
      '-v',
      `${tmpDir}:/e2e:ro`,
      '-e',
      'RESTIC_PASSWORD=quietus-e2e-pass',
      IMAGE,
      'node',
      '/e2e/run.mjs',
    ]);
    baseChecks = baseOutcomes(inner.out, inner.code);

    if (RUN_AGENT || RUN_UI) {
      await runAgentAndUiChecks();
    }
  } catch (err) {
    // Setup failed (build, databases, the test server): every requested check not yet run says why.
    for (const c of allChecks()) if (c.requested && c.outcome === undefined) c.detail = `did not run: ${errMsg(err)}`;
    console.error('E2E LIVE ERROR:', errMsg(err));
  } finally {
    cleanup(tmpDir);
  }
  const summary = summarizeLiveChecks(allChecks());
  console.log(`\nLive checks (${((Date.now() - startMs) / 1000).toFixed(1)}s):`);
  for (const line of summary.lines) console.log(line);
  process.exitCode = summary.exitCode;
}

void main();
