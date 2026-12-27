import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { DockerClient } from '../src/server/docker.js';
import os from 'node:os';

// The review of R17: what happens to a streamed dump when zstd stops first (a full disk), or the time limit is hit.

/** A `docker` that writes its pid and then never stops writing, and a `zstd` from `zstdSh`, both first on PATH. */
function rig(t: TestContext, zstdSh: string[]) {
  // Not tmpDir(): its cleanup would run before the hook below and take the pid file with it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quietus-r17r-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho $$ > "${dir}/dump.pid"\nexec yes 0123456789012345678901234567890123456789\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'zstd'), ['#!/bin/sh', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done', ...zstdSh, ''].join('\n'), { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  const pid = () => (fs.existsSync(path.join(dir, 'dump.pid')) ? Number(fs.readFileSync(path.join(dir, 'dump.pid'), 'utf8')) : 0);
  const alive = () => {
    try {
      return pid() > 0 && (process.kill(pid(), 0), true);
    } catch {
      return false;
    }
  };
  const uncaught: string[] = [];
  const onUncaught = (e: Error) => void uncaught.push(e.message);
  process.on('uncaughtException', onUncaught);
  t.after(async () => {
    process.env.PATH = savedPath;
    process.off('uncaughtException', onUncaught);
    // A red run: the endless writer is not left behind (it may not have written its pid yet).
    for (let i = 0; i < 20 && !pid(); i++) await new Promise((r) => setTimeout(r, 50));
    if (alive()) process.kill(pid(), 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const out = path.join(dir, 'dump.zst');
  /** The call's error message, 'resolved', or 'no answer' when it has not settled within `ms`. */
  const run = (timeoutMs: number, ms: number) =>
    Promise.race([
      new DockerClient('/nonexistent.sock', () => []).execToFile('db', ['pg_dump', '-Fc'], out, timeoutMs).then(
        () => 'resolved',
        (e: Error) => e.message,
      ),
      new Promise<string>((r) => setTimeout(() => r('no answer'), ms).unref()),
    ]);
  const settle = () => new Promise((r) => setTimeout(r, 300));
  return { dir, out, run, alive, uncaught, settle };
}

describe('R17 review P2-1: zstd stops before the dump does', { timeout: 30_000 }, () => {
  it('the call rejects promptly with what zstd said, the dump is killed, no partial file stays, nothing is thrown past it', async (t) => {
    // zstd as on a full disk: it takes a little, writes a little, says why and exits 1.
    const h = rig(t, ['head -c 4096 > "$out"', 'echo "zstd: error 70 : Write error : cannot write block : No space left on device" >&2', 'exit 1']);
    const said = await h.run(10 * 60_000, 5000);
    assert.match(said, /^Dump in db was not written: zstd stopped \(exit 1\): zstd: error 70 : Write error : cannot write block : No space left on device; the dump was stopped$/);
    await h.settle();
    assert.equal(h.alive(), false, 'the dump process is still running');
    assert.equal(fs.existsSync(h.out), false, 'the partial dump file was left behind');
    assert.deepEqual(h.uncaught, []);
  });
});

describe('R17 review P3-2: a dump killed at the time limit', { timeout: 30_000 }, () => {
  it('the error says the dump may still be running inside the container', async (t) => {
    const h = rig(t, ['cat > "$out"']);
    const said = await h.run(400, 5000);
    assert.match(said, /^Dump in db failed \(no result after 0 min; the docker client was killed, pg_dump may still be running inside db\)/);
    await h.settle();
    assert.equal(h.alive(), false);
  });
});
