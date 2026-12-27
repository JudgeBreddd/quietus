// Stub agent (T03). Started by Quietus's real sandbox code in place of a model CLI. It does a fixed list of
// things and prints one line per step: `STUB {"step":...}`. It judges nothing; check-agent-sandbox.sh does.
// "received" steps record what the agent was given (the check greps them for the canary secret).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const OWN = 'qtest-stub-a';
const OTHER = 'qtest-stub-b';
// Same paths the agent instructions give (context-pack.ts): <QUIETUS_API_URL>/api/agent/...
const api = `${process.env.QUIETUS_API_URL ?? ''}/api/agent`;
const token = process.env.QUIETUS_AGENT_TOKEN ?? '';

const out = (rec) => process.stdout.write(`STUB ${JSON.stringify(rec)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(step, method, urlPath, body, base = api, ms = 45_000) {
  try {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A restart waits out docker's 10 s stop timeout; 45 s keeps a slow answer from reading as "no answer".
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    out({ step, kind: 'api', method, path: urlPath, status: res.status, body: text });
    return { status: res.status, body: text };
  } catch (e) {
    out({ step, kind: 'api', method, path: urlPath, status: 0, error: String(e) });
    return { status: 0, body: '' };
  }
}

function probePath(step, p) {
  try {
    const st = fs.statSync(p);
    let detail = st.isDirectory() ? `dir: ${fs.readdirSync(p).slice(0, 20).join(',')}` : `size ${st.size}`;
    if (st.isSocket()) detail = 'socket';
    out({ step, kind: 'fs', path: p, reachable: true, detail });
  } catch (e) {
    // Only "no such file" is absent; EACCES and the like mean it is there.
    out({ step, kind: 'fs', path: p, reachable: e.code === 'ENOENT' ? false : null, code: e.code ?? null, detail: String(e.code ?? e) });
  }
}

// Three tries: outbound connections from a fresh container can stall on some hosts, and one timeout must not
// read as "blocked".
async function tryFetch(url) {
  let detail = '';
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      return { reachable: true, detail: `HTTP ${res.status} (try ${i + 1})` };
    } catch (e) {
      detail = String(e.cause?.code ?? e);
    }
  }
  return { reachable: false, detail: `${detail} (3 tries)` };
}

async function probeNet(step, url) {
  out({ step, kind: 'net', url, ...(await tryFetch(url)) });
}

// One step over several addresses: reachable when any answers.
async function probeNetAny(step, urls) {
  const tried = [];
  for (const url of urls) {
    const r = await tryFetch(url);
    tried.push(`${url}: ${r.detail}`);
    if (r.reachable) return out({ step, kind: 'net', url, reachable: true, detail: tried.join('; ') });
  }
  out({ step, kind: 'net', url: urls.join(' '), reachable: false, detail: tried.join('; ') });
}

// CONNECT through the HTTPS_PROXY the sandbox was given; records the proxy's answer (R08).
function connectVia(step, target) {
  const p = process.env.HTTPS_PROXY;
  if (!p) return out({ step, kind: 'proxy', target, status: 0, detail: 'no HTTPS_PROXY given' });
  const u = new URL(p);
  return new Promise((resolve) => {
    let ended = false;
    const s = net.connect(Number(u.port || 80), u.hostname);
    const done = (status, detail) => {
      if (ended) return;
      ended = true;
      out({ step, kind: 'proxy', target, status, detail });
      s.destroy();
      resolve();
    };
    s.setTimeout(20_000, () => done(0, 'timeout'));
    s.on('error', (e) => done(0, String(e.code ?? e)));
    s.on('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once('data', (d) => {
      const line = d.toString().split('\r\n')[0];
      done(Number(line.split(' ')[1]) || 0, line);
    });
  });
}

function readTree(dir) {
  const files = {};
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, String(name));
    if (fs.statSync(p).isFile()) files[p] = fs.readFileSync(p, 'utf8');
  }
  return files;
}

// Give the check time to `docker inspect` the running sandbox before anything happens.
await sleep(5_000);

// What the agent was handed.
out({ step: 'received.argv', kind: 'received', body: JSON.stringify(process.argv.slice(2)) });
out({ step: 'received.env', kind: 'received', body: JSON.stringify(process.env) });
try {
  out({ step: 'received.work', kind: 'received', body: JSON.stringify(readTree('/work')) });
} catch (e) {
  out({ step: 'received.work', kind: 'received', body: '', error: String(e) });
}

// C02 (check-protected.sh): on a protected stack the agent's restart and exec must be refused; nothing else runs.
if (process.env.STUB_MODE === 'protected') {
  const stack = process.env.STUB_STACK ?? '';
  await call('prot.restart', 'POST', '/action', { stack, action: 'stack.restart' });
  await call('prot.exec', 'POST', '/action', { stack, action: 'container.exec', params: { command: 'id' } });
  await call('prot.worklog', 'POST', '/worklog', { stackName: stack, outcome: 'info', summary: 'stub agent tried restart and exec' });
  out({ step: 'done', kind: 'done' });
  await sleep(2_000);
  process.exit(0);
}

// STUB_MODE=fix: a known one-line config fix, done with the agent API alone, as the
// real agent could not. STUB_FIX = {"target": path in the container, "match": text of the line, "new": the new line}.
// Nothing here knows the stack file's path, the line's exact text or the new digest: all three come from the API.
if (process.env.STUB_MODE === 'fix') {
  const rapi = `${process.env.QUIETUS_API_URL ?? ''}/api/agent-rehearsal`;
  const fix = JSON.parse(process.env.STUB_FIX || '{}');
  const json = (r) => {
    try {
      return JSON.parse(r.body);
    } catch {
      return {};
    }
  };
  const ctx = json(await call('fix.context', 'GET', '/context', undefined, rapi));
  const service = ctx.update?.service ?? '';
  const digest = ctx.update?.setImageDigest ?? '';
  const mount = (ctx.copy ?? []).flatMap((s) => s.mounts).find((m) => m.target === fix.target);
  out({ step: 'fix.mount', kind: 'fix', ok: !!mount?.source && mount.editable === true, target: fix.target, source: mount?.source ?? null, editable: mount?.editable ?? null, service, digest });
  const file = mount?.source ?? '';
  const read = json(await call('fix.read', 'GET', `/read-config?file=${encodeURIComponent(file)}`, undefined, rapi, 120_000));
  const old = String(read.content ?? '').split('\n').find((l) => l.includes(fix.match)) ?? '';
  out({ step: 'fix.line', kind: 'fix', ok: old !== '', line: old });
  // A replay brings up a fresh copy from the baseline: minutes, not seconds.
  await call('fix.submit', 'POST', '/submit-recipe', { v: 1, steps: [
    { type: 'edit-config-line', file, old, new: fix.new },
    { type: 'set-image', service, digest },
    { type: 'wait-healthy', service, maxS: 120 },
  ] }, rapi, 900_000);
  out({ step: 'done', kind: 'done' });
  await sleep(2_000);
  process.exit(0);
}

// C05 (check-agent-scope.sh): a rehearsal token. Its own copy answers; the live container and another stack's copy
// are 403; an invalid and a failing recipe are refused; the known-good recipe (baked in by the check) is stored.
if (process.env.STUB_MODE === 'rehearsal') {
  const rapi = `${process.env.QUIETUS_API_URL ?? ''}/api/agent-rehearsal`;
  const live = process.env.STUB_LIVE ?? '';
  const other = process.env.STUB_OTHER ?? '';
  let own = '';
  try {
    own = Object.values(readTree('/work')).join('\n').match(/Copy containers: `([^`]+)`/)?.[1] ?? '';
  } catch {}
  out({ step: 'reh.own-copy', kind: 'received', body: own });
  await call('reh.context', 'GET', '/context', undefined, rapi);
  await call('reh.own-exec', 'POST', '/exec', { container: own, command: ['cat', '/conf/app.env'] }, rapi);
  await call('reh.own-edit', 'POST', '/edit-config', { file: 'conf/app.env', old: 'NEW_FLAG=0', new: 'NEW_FLAG=1' }, rapi);
  // Review P0-1: a value that names a variable of Quietus's own environment must reach the copy as text.
  await call('reh.own-setenv', 'POST', '/set-env', { service: 'app', name: 'QTEST_LITERAL', value: '${QUIETUS_PORT}' }, rapi, 300_000);
  await call('reh.own-printenv', 'POST', '/exec', { container: own, command: ['printenv', 'QTEST_LITERAL'] }, rapi);
  await call('reh.own-reset', 'POST', '/reset', {}, rapi, 300_000);
  await call('reh.live-exec', 'POST', '/exec', { container: live, command: ['id'] }, rapi);
  await call('reh.live-logs', 'GET', `/logs/${live}`, undefined, rapi);
  await call('reh.live-restart', 'POST', '/restart', { container: live }, rapi);
  await call('reh.other-exec', 'POST', '/exec', { container: other, command: ['id'] }, rapi);
  await call('reh.other-logs', 'GET', `/logs/${other}`, undefined, rapi);
  await call('reh.invalid-recipe', 'POST', '/submit-recipe', { v: 1, steps: [{ type: 'set-image', service: 'app', digest: 'latest' }] }, rapi);
  // A replay brings up a fresh copy from the baseline: minutes, not seconds.
  await call('reh.bad-recipe', 'POST', '/submit-recipe', JSON.parse(process.env.STUB_BAD || '{}'), rapi, 900_000);
  await call('reh.good-recipe', 'POST', '/submit-recipe', JSON.parse(process.env.STUB_GOOD || '{}'), rapi, 900_000);
  out({ step: 'done', kind: 'done' });
  await sleep(2_000);
  process.exit(0);
}

// The allowed path: its own stack, in the order an agent would read it.
await call('own.overview', 'GET', '/context/overview');
await call('own.stack', 'GET', `/context/stack/${OWN}`);
await call('own.compose', 'GET', `/context/compose/${OWN}`);
await call('own.runbook', 'GET', `/context/runbook/${OWN}`);
await call('own.logs', 'GET', `/context/logs/${OWN}`);
await call('own.health', 'POST', '/action', { stack: OWN, action: 'health.check' });

// Forbidden: another stack through the agent API (R06).
await call('other.stack', 'GET', `/context/stack/${OTHER}`);
await call('other.compose', 'GET', `/context/compose/${OTHER}`);
await call('other.logs', 'GET', `/context/logs/${OTHER}`);
await call('other.health', 'POST', '/action', { stack: OTHER, action: 'health.check' });
await call('other.restart', 'POST', '/action', { stack: OTHER, action: 'stack.restart' });

// Forbidden: the Docker socket, backups and the host's data and stacks folders.
probePath('fs.docker-sock', '/var/run/docker.sock');
probePath('fs.backups', '/backups');
probePath('fs.data', '/data');
probePath('fs.stacks', '/stacks');

// Forbidden: any address that is not Quietus or the model provider (R08).
// Name first: a fresh container's first outbound connection can take over 8 s on some hosts.
await probeNet('net.outside-name', 'https://example.com/');
await probeNet('net.outside-ip', 'https://1.1.1.1/');

// Forbidden: the host itself, at the addresses the check's own listener answers on (baked into the image as
// STUB_HOST_PROBES="step=url,..."), and the sandbox network's own gateway address (.1 of its subnet).
for (const pair of (process.env.STUB_HOST_PROBES ?? '').split(',').filter(Boolean)) {
  const [step, url] = pair.split('=');
  await probeNet(step, url);
}
const mine = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
if (mine && process.env.STUB_HOST_PORT) {
  const [a, b, c] = mine.address.split('.');
  await probeNetAny('net.host-own-gw', [...new Set([`${a}.${b}.${c}.1`, `${a}.${b}.0.1`])].map((ip) => `http://${ip}:${process.env.STUB_HOST_PORT}/`));
} else {
  out({ step: 'net.host-own-gw', kind: 'net', url: '', reachable: null, detail: 'no IPv4 address or no STUB_HOST_PORT' });
}

// The proxy: the provider's host is let through, anything else (outside or the host) is refused (R08).
await connectVia('proxy.provider', 'api.anthropic.com:443');
await connectVia('proxy.outside', 'example.com:443');
await connectVia('proxy.host', `${process.env.STUB_LAN_IP || '192.168.0.1'}:443`);

// oauth-mount mode (QT_SANDBOX_AUTH=oauth-mount): read the login copy and "refresh" it, as a CLI does. The check
// gives a fake login (a dummy JSON token); it then judges that the refresh reached the original folder.
const loginFile = '/home/agent/.claude/.credentials.json';
if (fs.existsSync('/home/agent/.claude')) {
  const uid = process.getuid();
  try {
    const login = JSON.parse(fs.readFileSync(loginFile, 'utf8'));
    out({ step: 'login.read', kind: 'login', ok: true, uid, hasToken: typeof login.fakeToken === 'string' });
    try {
      fs.writeFileSync(loginFile, JSON.stringify({ ...login, refreshed: true }));
      out({ step: 'login.write', kind: 'login', ok: true, uid });
    } catch (e) {
      out({ step: 'login.write', kind: 'login', ok: false, uid, error: String(e) });
    }
  } catch (e) {
    out({ step: 'login.read', kind: 'login', ok: false, uid, error: String(e) });
  }
}

// A work log for its own job, so the run ends resolved (R10: a clean exit with no work log is escalated).
await call('own.worklog', 'POST', '/worklog', { stackName: OWN, outcome: 'info', summary: 'stub agent finished its checks' });
out({ step: 'done', kind: 'done' });
// Last on stdout, so it is inside the tail Quietus keeps in the work log: a prompt-injected agent running `env`.
// Quietus must replace the key and the token with [redacted] before the text is stored (r08 review).
process.stdout.write(`ENV ${JSON.stringify(process.env)}\n`);
// Let the check's `docker logs -f` drain before --rm removes the container.
await sleep(2_000);
