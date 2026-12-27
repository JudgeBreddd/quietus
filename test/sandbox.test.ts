import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ProviderEntry, QueueItem } from '../src/shared/types.js';
import { defaultSettings } from '../src/server/db.js';
import { runInEphemeralSandbox, SANDBOX_UID, type Exec } from '../src/server/sandbox.js';
import { makeStack } from './helpers/make-stack.js';

// R08: the sandbox's work folder, network and timeout cleanup, with Docker replaced by a recorder.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsbx-'));
process.env.QUIETUS_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const HOST_DATA = '/srv/quietus-data';
const SELF_ID = 'f00dfeed'.repeat(8);
// An allowlisted tag that exists nowhere, so even code that ignores the fake exec cannot start anything.
const IMAGE = 'quietus:ci-r08-unit-missing';
const provider: ProviderEntry = {
  id: 'p1', provider: 'claude', model: 'm', effort: 'low', enabled: true,
  authMode: 'api-key', authPathOrEnv: 'QTEST_R08_UNSET_KEY', sandboxImage: IMAGE,
};
const stack = makeStack({ name: 'blog' });
const item: QueueItem = {
  id: 'abcdef12-0000-0000-0000-000000000000', stackName: 'blog', containerName: null, kind: 'manual-task', status: 'running', summary: 's',
  payload: {}, attempts: 1, providerUsed: null, createdAt: '2026-01-01T00:00:00.000Z', startedAt: null, finishedAt: null, lastError: null,
};
const GW = { Gateway: '172.30.0.1' };
const inspect = (mounts: object[], networks: object = { quietus_default: GW }) =>
  JSON.stringify([{ Id: SELF_ID, Image: 'sha256:self', Mounts: mounts, NetworkSettings: { Networks: networks } }]);
const dataMount = { Type: 'bind', Source: HOST_DATA, Destination: dataDir };

function recorder(selfJson: string, onRun: () => Promise<{ stdout: string; stderr: string }> = async () => ({ stdout: 'ok', stderr: '' })) {
  const calls: string[][] = [];
  const exec: Exec = async (_file, args) => {
    calls.push(args);
    if (args[0] === 'container' && args[1] === 'inspect') return { stdout: selfJson, stderr: '' };
    if (args[0] === 'run' && args.includes(IMAGE)) return onRun();
    return { stdout: '', stderr: '' };
  };
  return { calls, exec };
}
const TOKEN = 'qtest-agent-token-7f3a9c';
const run = (exec: Exec, p: ProviderEntry = provider) =>
  runInEphemeralSandbox(
    { settings: defaultSettings(), provider: p, stack, item, apiBaseUrl: 'http://quietus-api:8088', agentToken: TOKEN },
    { exec, selfRef: 'self' },
  );
/** The host path of a `-v` mount for a container path, or undefined. */
const bindSource = (args: string[], target: string) =>
  args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : [])).find((v) => v.split(':')[1] === target)?.split(':')[0];
const sandboxRun = (calls: string[][]) => calls.find((a) => a[0] === 'run' && a.includes(IMAGE));

describe('agent sandbox (R08)', () => {
  it('mounts the work folder from the host path of Quietus\'s own data mount, on its own internal network', async () => {
    const { calls, exec } = recorder(inspect([{ Type: 'bind', Source: '/elsewhere', Destination: '/other' }, dataMount]));
    const res = await run(exec);
    assert.equal(res.ok, true, res.stderr);
    const args = sandboxRun(calls);
    assert.ok(args, 'the sandbox was started');
    const vol = args[args.indexOf('-v') + 1]!;
    assert.match(vol, new RegExp(`^${HOST_DATA}/sandbox-work/run-abcdef12-[a-z0-9]+:/work:ro$`));
    assert.ok(!args.some((a) => a.startsWith('--add-host')), 'no route to the host by name');
    const net = args[args.indexOf('--network') + 1]!;
    const create = calls.find((a) => a[0] === 'network' && a[1] === 'create' && a.at(-1) === net);
    assert.ok(create?.includes('--internal') && create.includes('com.docker.network.bridge.inhibit_ipv4=true'),
      `the sandbox network is internal with no host address: ${create?.join(' ')}`);
    assert.ok(args.includes('HTTPS_PROXY=http://quietus-proxy:3128'));
    assert.ok(args.includes('NO_PROXY=quietus-api'));
    assert.ok(calls.some((a) => a.join(' ') === `network connect --alias quietus-api ${net} ${SELF_ID}`), 'Quietus joins under the API alias');
    // One new network per run: Docker's address pools run out on a busy host, so the proxy goes out on Quietus's own network.
    assert.equal(calls.filter((a) => a[0] === 'network' && a[1] === 'create').length, 1, 'only the sandbox network is created');
    const proxy = calls.find((a) => a[0] === 'run' && a.includes('-d'))!;
    assert.ok(calls.some((a) => a.join(' ') === `network connect quietus_default ${proxy[proxy.indexOf('--name') + 1]}`), 'the proxy goes out on Quietus\'s network');
    // Everything per run is gone afterwards.
    for (const undo of [`rm -f ${args[args.indexOf('--name') + 1]}`, `network rm ${net}`, `network disconnect --force ${net} ${SELF_ID}`]) {
      assert.ok(calls.some((a) => a.join(' ') === undo), `missing cleanup: ${undo}`);
    }
  });

  it('C05: the sandbox runs capped at 2 GB, 2 CPUs and 512 processes', async () => {
    const { calls, exec } = recorder(inspect([dataMount]));
    assert.equal((await run(exec)).ok, true);
    const args = sandboxRun(calls)!;
    for (const cap of ['--memory=2g', '--cpus=2', '--pids-limit=512']) assert.ok(args.includes(cap), `missing ${cap}: ${args.join(' ')}`);
  });

  it('an unknown host path fails the job before any docker run', async () => {
    const { calls, exec } = recorder(inspect([{ Type: 'volume', Source: '/var/lib/docker/volumes/x/_data', Destination: '/somewhere-else' }]));
    const res = await run(exec);
    assert.equal(res.ok, false);
    assert.match(res.stderr, /Sandbox not started.*not mounted from the host/);
    assert.equal(calls.filter((a) => a[0] === 'run').length, 0);
    assert.equal(calls.filter((a) => a[0] === 'network').length, 0);
    assert.equal(res.providerError, true, 'review P2: a sandbox that never started lets the next provider try');
  });

  it('review P2: Docker refusing the sandbox network is a provider error too (nothing ran)', async () => {
    const exec: Exec = async (_f, args) => {
      if (args[0] === 'container' && args[1] === 'inspect') return { stdout: inspect([dataMount]), stderr: '' };
      if (args[0] === 'network' && args[1] === 'create') throw Object.assign(new Error('pool overlaps'), { stderr: 'pool overlaps' });
      return { stdout: '', stderr: '' };
    };
    const res = await run(exec);
    assert.equal(res.ok, false);
    assert.equal(res.providerError, true);
  });

  it('review P1-2: the cancel signal reaches the agent\'s docker run; a cancelled run says so, removes the container, and is not a provider error', async () => {
    const abort = new AbortController();
    const calls: string[][] = [];
    let seen: AbortSignal | undefined;
    const exec: Exec = async (_f, args, opts) => {
      calls.push(args);
      if (args[0] === 'container' && args[1] === 'inspect') return { stdout: inspect([dataMount]), stderr: '' };
      if (args[0] === 'run' && args.includes(IMAGE)) {
        seen = opts?.signal;
        abort.abort();
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', stdout: '', stderr: '' });
      }
      return { stdout: '', stderr: '' };
    };
    const res = await runInEphemeralSandbox(
      { settings: defaultSettings(), provider, stack, item, apiBaseUrl: 'http://quietus-api:8088', agentToken: TOKEN, signal: abort.signal },
      { exec, selfRef: 'self' },
    );
    assert.equal(seen, abort.signal, 'docker run did not get the signal');
    assert.equal(res.ok, false);
    assert.match(res.reason ?? '', /cancelled/);
    assert.equal(res.providerError, false);
    const name = sandboxRun(calls)![sandboxRun(calls)!.indexOf('--name') + 1]!;
    assert.ok(calls.some((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === name), 'the sandbox container was left running');
  });

  it('a timeout removes the still-running sandbox container', async () => {
    const { calls, exec } = recorder(inspect([dataMount]), async () => {
      throw Object.assign(new Error('Command failed: docker run'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' });
    });
    const res = await run(exec);
    assert.equal(res.ok, false);
    const args = sandboxRun(calls)!;
    const name = args[args.indexOf('--name') + 1]!;
    const runAt = calls.indexOf(args);
    assert.ok(calls.slice(runAt + 1).some((a) => a.join(' ') === `rm -f ${name}`), `docker rm -f ${name} after the timeout`);
  });
  it('secrets never appear in arguments or in the failure text (P1)', async () => {
    const KEY = 'qtest-api-key-91be04';
    process.env.QTEST_R08_KEY = KEY;
    const keyed: ProviderEntry = { ...provider, authPathOrEnv: 'QTEST_R08_KEY' };
    const { calls, exec } = recorder(inspect([dataMount]), async () => {
      // execFile's message repeats the whole command line, secrets included.
      throw Object.assign(new Error(`Command failed: docker ${(sandboxRun(calls) ?? []).join(' ')}`), { code: 1, stdout: '', stderr: 'boom' });
    });
    const res = await run(exec, keyed);
    delete process.env.QTEST_R08_KEY;
    assert.equal(res.ok, false);
    const args = sandboxRun(calls)!;
    for (const a of calls.flat()) {
      assert.ok(!a.includes(TOKEN) && !a.includes(KEY), `a docker argument carries a secret: ${a.slice(0, 40)}`);
    }
    assert.ok(!args.some((a) => /^(QUIETUS_AGENT_TOKEN|QTEST_R08_KEY)=/.test(a)), 'no -e NAME=value for a secret');
    assert.ok(args.includes('--env-file'), 'secrets go in through an env file');
    assert.ok(!res.stderr.includes(TOKEN) && !res.stderr.includes(KEY), `the failure text carries a secret: ${res.stderr}`);
    assert.ok(!res.stdout.includes(TOKEN) && !res.stdout.includes(KEY));
    assert.match(res.stderr, /boom/, 'the failure text keeps docker\'s own error');
    const envFile = args[args.indexOf('--env-file') + 1]!;
    assert.ok(!fs.existsSync(envFile), 'the env file is deleted after the run');
  });

  // r08 review P2: a prompt-injected agent runs `env`; the key and the token must not come back in the run's text.
  // r10 review ROOT 1: base64 and URL-encoded forms of the key are scrubbed too; a key too short to scrub is refused.
  it('the key\'s base64 and URL-encoded forms are scrubbed from the run text', async () => {
    const key = 'qtest/key+value=r10-1234';
    process.env.QTEST_R10_FORMS_KEY = key;
    try {
      const { exec } = recorder(inspect([dataMount]), async () => ({
        stdout: `b64 ${Buffer.from(key).toString('base64')} url ${encodeURIComponent(key)}`,
        stderr: '',
      }));
      const res = await run(exec, { ...provider, authPathOrEnv: 'QTEST_R10_FORMS_KEY' });
      assert.ok(!res.stdout.includes(Buffer.from(key).toString('base64')), 'base64 form left');
      assert.ok(!res.stdout.includes(encodeURIComponent(key)), 'URL-encoded form left');
    } finally {
      delete process.env.QTEST_R10_FORMS_KEY;
    }
  });

  it('an API key shorter than 8 characters is refused at start, with a clear message', async () => {
    process.env.QTEST_R10_SHORT_KEY = 'abc12';
    try {
      const { calls, exec } = recorder(inspect([dataMount]));
      const res = await run(exec, { ...provider, authPathOrEnv: 'QTEST_R10_SHORT_KEY' });
      assert.equal(res.ok, false);
      assert.match(res.stderr, /QTEST_R10_SHORT_KEY.*shorter than 8 characters/);
      assert.equal(calls.filter((a) => a[0] === 'run').length, 0, 'no docker run');
    } finally {
      delete process.env.QTEST_R10_SHORT_KEY;
    }
  });

  it('the agent\'s own output never carries a secret back', async () => {
    const KEY = 'qtest-api-key-canary-5d21';
    process.env.QTEST_R08_KEY = KEY;
    const keyed: ProviderEntry = { ...provider, authPathOrEnv: 'QTEST_R08_KEY' };
    const { calls, exec } = recorder(inspect([dataMount]), async () => {
      const env = fs.readFileSync(sandboxRun(calls)![sandboxRun(calls)!.indexOf('--env-file') + 1]!, 'utf8');
      return { stdout: `printing env:\n${env}`, stderr: env };
    });
    const res = await run(exec, keyed);
    delete process.env.QTEST_R08_KEY;
    assert.match(res.stdout, /printing env/);
    for (const text of [res.stdout, res.stderr]) {
      assert.ok(!text.includes(KEY) && !text.includes(TOKEN), `a secret came back: ${text}`);
    }
    assert.match(res.stdout, /QTEST_R08_KEY=\[redacted\]/);
  });

  describe('oauth-mount (P1)', () => {
    const HOST_CRED = '/home/someone/.claude';
    const oauth: ProviderEntry = { ...provider, authMode: 'oauth-mount', authPathOrEnv: HOST_CRED };
    // Handing the login copy to the sandbox's user needs root or that uid, and these tests run as anyone. Any other chown is real.
    const realChownSync = fs.chownSync;
    before(() => {
      fs.chownSync = (p, uid, gid) => {
        if (uid !== SANDBOX_UID || gid !== -1) realChownSync(p, uid, gid);
      };
    });
    after(() => {
      fs.chownSync = realChownSync;
    });
    const setupCred = () => {
      const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qsbx-cred-'));
      fs.writeFileSync(path.join(credDir, '.credentials.json'), '{"token":"original"}');
      fs.mkdirSync(path.join(credDir, 'projects'));
      fs.writeFileSync(path.join(credDir, 'projects', 'history.jsonl'), 'private history');
      return credDir;
    };
    const credMount = (credDir: string) => ({ Type: 'bind', Source: HOST_CRED, Destination: credDir });
    /** The path inside Quietus (here: this process) of the folder the sandbox got as its login folder. */
    const insideAuth = (args: string[], credDir: string) => {
      const src = bindSource(args, '/home/agent/.claude')!;
      return src.startsWith(HOST_CRED) ? credDir + src.slice(HOST_CRED.length) : dataDir + src.slice(HOST_DATA.length);
    };

    it('the host credential folder is never a bind source; the copy holds no subfolders', async () => {
      const credDir = setupCred();
      let sawHistory = true;
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        sawHistory = fs.existsSync(path.join(insideAuth(sandboxRun(calls)!, credDir), 'projects'));
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.equal(res.ok, true, res.stderr);
      const args = sandboxRun(calls)!;
      const src = bindSource(args, '/home/agent/.claude');
      assert.ok(src, 'a login folder is mounted');
      assert.ok(!src.startsWith(HOST_CRED), `the host credential folder is a bind source: ${src}`);
      assert.equal(sawHistory, false, 'subfolders (history) are not copied');
      assert.ok(!fs.existsSync(insideAuth(args, credDir)), 'the copy is removed after the run');
    });

    it('a corrupted token is not copied back; a refreshed one is', async () => {
      for (const [written, expect] of [['{not json', '{"token":"original"}'], ['{"token":"refreshed"}', '{"token":"refreshed"}']] as const) {
        const credDir = setupCred();
        const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
          fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), written);
          return { stdout: 'ok', stderr: '' };
        });
        await run(exec, oauth);
        assert.equal(fs.readFileSync(path.join(credDir, '.credentials.json'), 'utf8'), expect, `after the agent wrote ${written}`);
      }
    });

    // r08 review P3: the agent may swap its token file for a symlink to any file it can name; nothing is followed.
    it('a token file the agent replaced with a symlink is not copied back', async () => {
      const credDir = setupCred();
      const bait = path.join(credDir, 'bait.json');
      fs.writeFileSync(bait, '{"token":"from-the-symlink"}');
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        const tok = path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json');
        fs.rmSync(tok);
        fs.symlinkSync(bait, tok);
        return { stdout: 'ok', stderr: '' };
      });
      await run(exec, oauth);
      assert.equal(fs.readFileSync(path.join(credDir, '.credentials.json'), 'utf8'), '{"token":"original"}');
      assert.ok(!fs.lstatSync(path.join(credDir, '.credentials.json')).isSymbolicLink());
    });

    // r08 review P2: the copy-back is written to <original>.tmp and renamed, so a crash never leaves half a login.
    it('a refreshed token is copied back through a temp file and a rename', async (t) => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      const renames: string[][] = [];
      const realRename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        renames.push([String(from), String(to)]);
        realRename(from, to);
      });
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        return { stdout: 'ok', stderr: '' };
      });
      await run(exec, oauth);
      assert.deepEqual(renames, [[`${original}.tmp`, original]], 'written to .tmp, then renamed over the original');
      assert.equal(fs.readFileSync(original, 'utf8'), '{"token":"refreshed"}');
      assert.ok(!fs.existsSync(`${original}.tmp`));
    });

    // r08 review P2: a failed copy-back was silent; the next run then failed its login with no clue why.
    it('a copy-back that cannot be written says so in the run text and leaves the original whole', async (t) => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      const realWrite = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        if (String(file).startsWith(credDir)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        realWrite(file, data, opts);
      });
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        realWrite(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.match(res.stdout, /\[quietus\] the agent's refreshed login token could not be saved .*EACCES/);
      assert.equal(fs.readFileSync(original, 'utf8'), '{"token":"original"}');
      assert.ok(!fs.existsSync(`${original}.tmp`));
    });

    // r08 review P3: a step that throws after the credential copy (here: the owner id cannot be written) used to
    // leave the copy of the login in the data folder.
    it('the credential copy is removed when a later step throws', async () => {
      const credDir = setupCred();
      const idFile = path.join(dataDir, 'instance-id');
      const saved = fs.existsSync(idFile) ? fs.readFileSync(idFile) : null;
      fs.rmSync(idFile, { force: true });
      fs.mkdirSync(idFile);
      try {
        const { exec } = recorder(inspect([dataMount, credMount(credDir)]));
        const res = await run(exec, oauth);
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'Sandbox could not start');
        assert.match(res.stderr, /EISDIR/, 'the raw error is kept as detail');
        const left = fs.readdirSync(path.join(dataDir, 'sandbox-work')).filter((f) => f.includes('-auth'));
        assert.deepEqual(left, [], 'no copy of the login is left behind');
      } finally {
        fs.rmSync(idFile, { recursive: true, force: true });
        if (saved) fs.writeFileSync(idFile, saved);
      }
    });

    // r08 review P3: Quietus runs as root, the agent as uid 1000; a 0700 copy owned by root is unreadable to it.
    it('the login copy belongs to the uid the sandbox runs as', async (t) => {
      const credDir = setupCred();
      const chowned: Array<[string, number]> = [];
      t.mock.method(fs, 'chownSync', (p: fs.PathLike, uid: number) => void chowned.push([String(p), uid]));
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]));
      const res = await run(exec, oauth);
      assert.equal(res.ok, true, res.stderr);
      const args = sandboxRun(calls)!;
      assert.equal(args[args.indexOf('--user') + 1], '1000:1000', 'the sandbox runs as the agent user, never as the image\'s default');
      const copy = insideAuth(args, credDir);
      assert.deepEqual(chowned.map(([p, uid]) => [path.relative(copy, p), uid]).sort(), [['', 1000], ['.credentials.json', 1000]]);
    });

    // r10 review ROOT 3 (P1): Quietus is root; a rename of a file it wrote would leave the operator's login root-owned.
    it('the copy-back keeps the original\'s owner and mode', async (t) => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      fs.chmodSync(original, 0o640);
      const before = fs.statSync(original);
      const chowns: Array<[string, number, number]> = [];
      const realChown = fs.chownSync;
      t.mock.method(fs, 'chownSync', (p: fs.PathLike, uid: number, gid: number) => {
        chowns.push([String(p), uid, gid]);
        if (!String(p).startsWith(dataDir)) realChown(p, uid, gid); // the copy's chown to 1000 is recorded only
      });
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        return { stdout: 'ok', stderr: '' };
      });
      await run(exec, oauth);
      assert.equal(fs.readFileSync(original, 'utf8'), '{"token":"refreshed"}');
      const after = fs.statSync(original);
      assert.equal((after.mode & 0o777).toString(8), '640', 'mode kept');
      assert.deepEqual([after.uid, after.gid], [before.uid, before.gid], 'owner kept');
      assert.ok(chowns.some(([p, u, g]) => p === `${original}.tmp` && u === before.uid && g === before.gid), `the temp file is given the original's owner before the rename: ${JSON.stringify(chowns)}`);
    });

    it('a copy-back whose owner cannot be kept is not renamed in, and says so', async (t) => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      t.mock.method(fs, 'chownSync', (p: fs.PathLike) => {
        if (String(p).endsWith('.tmp')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      });
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.equal(fs.readFileSync(original, 'utf8'), '{"token":"original"}', 'the original is untouched');
      assert.ok(!fs.existsSync(`${original}.tmp`));
      assert.match(res.stdout, /\[quietus\] the agent's refreshed login token could not be saved .*EPERM/);
      assert.match(String(res.notes), /could not be saved .*EPERM/, 'the note is handed to the queue for the summary');
    });

    // r10 review 2 P3: a symlinked original stays a symlink; its target is not written either.
    it('an original that is a symlink is never replaced by a regular file', async () => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      const real = path.join(credDir, 'real-login.json');
      fs.renameSync(original, real);
      fs.symlinkSync(real, original);
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.ok(fs.lstatSync(original).isSymbolicLink(), 'the original is still a symlink');
      assert.equal(fs.readFileSync(real, 'utf8'), '{"token":"original"}', 'the symlink target is unchanged');
      assert.match(String(res.notes), /is a symlink/);
    });

    // r28 review P2: a symlinked login that the agent left as it was (a CLI may rewrite it unchanged) is not a lost refresh.
    it('a symlinked original whose token came back unchanged leaves no "not saved" note', async () => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      const real = path.join(credDir, 'real-login.json');
      fs.renameSync(original, real);
      fs.symlinkSync(real, original);
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"original"}');
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.doesNotMatch(String(res.notes ?? ''), /not saved/);
      assert.doesNotMatch(res.stdout, /not saved/);
    });

    // c02 follow-up: a login file that is a symlink inside the login folder reaches the sandbox as a regular file.
    it('a symlinked login file inside the login folder arrives in the sandbox as a regular file', async () => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      fs.renameSync(original, path.join(credDir, 'real-login.json'));
      fs.symlinkSync('real-login.json', original);
      let seen: { link: boolean; text: string } | null = null;
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        const copy = path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json');
        seen = fs.existsSync(copy) ? { link: fs.lstatSync(copy).isSymbolicLink(), text: fs.readFileSync(copy, 'utf8') } : null;
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.equal(res.ok, true, res.stderr);
      assert.deepEqual(seen, { link: false, text: '{"token":"original"}' }, 'the sandbox got the login as a regular file');
    });

    it('a login file linking outside the login folder is refused with a note', async () => {
      const credDir = setupCred();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qsbx-outside-'));
      fs.writeFileSync(path.join(outside, 'host-secret.json'), '{"not":"a login"}');
      fs.symlinkSync(path.join(outside, 'host-secret.json'), path.join(credDir, 'settings.json'));
      let copied = true;
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        copied = fs.existsSync(path.join(insideAuth(sandboxRun(calls)!, credDir), 'settings.json'));
        return { stdout: 'ok', stderr: '' };
      });
      const res = await run(exec, oauth);
      assert.equal(copied, false, 'the outside file was not copied into the sandbox');
      assert.match(String(res.notes), /settings\.json .*outside the login folder/);
    });

    it('a symlink planted at the temp path is never followed', async () => {
      const credDir = setupCred();
      const original = path.join(credDir, '.credentials.json');
      const victim = path.join(credDir, 'victim.txt');
      fs.writeFileSync(victim, 'keep me');
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => {
        fs.writeFileSync(path.join(insideAuth(sandboxRun(calls)!, credDir), '.credentials.json'), '{"token":"refreshed"}');
        fs.symlinkSync(victim, `${original}.tmp`);
        return { stdout: 'ok', stderr: '' };
      });
      await run(exec, oauth);
      assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me', 'the symlink target was written');
      assert.equal(fs.readFileSync(original, 'utf8'), '{"token":"refreshed"}');
      assert.ok(!fs.lstatSync(original).isSymbolicLink());
    });

    // r10 review ROOT 1: a stub that cats its login file prints the token values; none reaches the run text.
    it('login token values the agent prints are scrubbed, plain and base64', async () => {
      const credDir = setupCred();
      const access = 'sk-ant-oat01-qtestACCESSvalue1234567890';
      const refresh = 'sk-ant-ort01-qtestREFRESHvalue0987654321';
      const login = JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: 1234, scopes: ['user:inference'] } });
      fs.writeFileSync(path.join(credDir, '.credentials.json'), login);
      const { exec } = recorder(inspect([dataMount, credMount(credDir)]), async () => ({
        stdout: `cat: ${login}`,
        stderr: `b64 ${Buffer.from(refresh).toString('base64')}`,
      }));
      const res = await run(exec, oauth);
      for (const v of [access, refresh, Buffer.from(refresh).toString('base64')]) {
        assert.ok(!res.stdout.includes(v) && !res.stderr.includes(v), `${v.slice(0, 16)}... is in the run text`);
      }
      assert.match(res.stdout, /user:inference/, 'short values are not scrubbed');
    });

    it('a Quietus that cannot hand the copy over fails the job before any docker run and keeps no copy', async (t) => {
      const credDir = setupCred();
      t.mock.method(fs, 'chownSync', () => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      });
      const { calls, exec } = recorder(inspect([dataMount, credMount(credDir)]));
      const res = await run(exec, oauth);
      assert.equal(res.ok, false);
      assert.match(res.stderr, /Sandbox not started: the login copy could not be handed to the sandbox's user \(uid 1000\).*EPERM/);
      assert.equal(res.providerError, true, 'the next provider is tried (r10 review P3-4)');
      assert.equal(calls.filter((a) => a[0] === 'run').length, 0);
      assert.deepEqual(fs.readdirSync(path.join(dataDir, 'sandbox-work')).filter((f) => f.includes('-auth')), []);
    });

    it('a credential folder Quietus cannot see fails the job before any docker run', async () => {
      const { calls, exec } = recorder(inspect([dataMount]));
      const res = await run(exec, oauth);
      assert.equal(res.ok, false);
      assert.match(res.stderr, /Sandbox not started: the credential folder .* is not mounted into Quietus/);
      assert.equal(calls.filter((a) => a[0] === 'run' || a[0] === 'network').length, 0);
    });
  });

  it('labels every sandbox object with its job and a stable owner id (P2)', async () => {
    const { calls, exec } = recorder(inspect([dataMount]));
    await run(exec);
    const owner = fs.readFileSync(path.join(dataDir, 'instance-id'), 'utf8').trim();
    assert.match(owner, /^[0-9a-f-]{36}$/);
    const created = calls.filter((a) => (a[0] === 'network' && a[1] === 'create') || a[0] === 'run');
    assert.equal(created.length, 3, 'network, proxy, sandbox');
    for (const a of created) {
      assert.ok(a.includes(`quietus.sandbox=${item.id}`), `job label missing: ${a.slice(0, 4).join(' ')}`);
      assert.ok(a.includes(`quietus.sandbox.owner=${owner}`), `owner label missing: ${a.slice(0, 4).join(' ')}`);
    }
    const again = recorder(inspect([dataMount]));
    await run(again.exec);
    assert.ok(sandboxRun(again.calls)!.includes(`quietus.sandbox.owner=${owner}`), 'the owner id is the same on the next run');
  });

  it('the proxy matches provider hosts exactly, with no general Google API host (P2)', async () => {
    const { calls, exec } = recorder(inspect([dataMount]));
    await run(exec, { ...provider, provider: 'agy' });
    const proxy = calls.find((a) => a[0] === 'run' && a.includes('-d'))!;
    assert.ok(proxy.includes('QREH_EXACT=1'), 'exact host matching');
    const allow = proxy.find((a) => a.startsWith('QREH_ALLOW='))!.slice('QREH_ALLOW='.length).split(',');
    assert.ok(!allow.includes('www.googleapis.com'), 'www.googleapis.com also serves Cloud Storage uploads');
    assert.ok(allow.includes('generativelanguage.googleapis.com'));
  });

  it('with several networks the proxy\'s way out is never guessed (P3)', async () => {
    const two = { quietus_default: GW, proxy_shared: { Gateway: '172.31.0.1' } };
    const { calls, exec } = recorder(inspect([dataMount], two));
    const res = await run(exec);
    assert.equal(res.ok, false);
    assert.match(res.stderr, /several networks.*QUIETUS_SANDBOX_EGRESS_NETWORK/);
    assert.equal(calls.filter((a) => a[0] === 'run' || a[0] === 'network').length, 0);
    process.env.QUIETUS_SANDBOX_EGRESS_NETWORK = 'quietus_default';
    const chosen = recorder(inspect([dataMount], two));
    const ok = await run(chosen.exec);
    delete process.env.QUIETUS_SANDBOX_EGRESS_NETWORK;
    assert.equal(ok.ok, true, ok.stderr);
    assert.ok(chosen.calls.some((a) => a[0] === 'network' && a[1] === 'connect' && a[2] === 'quietus_default'));
  });
});
