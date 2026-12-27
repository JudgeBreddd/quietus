import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DockerClient } from '../src/server/docker.js';
import { tmpDir } from './helpers/tmp.js';

// R17: what a streamed dump costs in memory is fixed, whatever the dump's size. Measured in the image (zstd 1.5.4,
// Node 22): the zstd process alone peaks at 48 to 49 MiB in its default worker mode and at 6 MiB with --single-thread,
// the same at 200 MB and at 400 MB of input. That is zstd only: Quietus's own Node process rises about 27 MiB more
// while it pipes, so the live check (scripts/live/check-big-dump.sh) sees about 45 MiB in all, flat across sizes.
// This test measures no memory: the test sandbox has no real zstd (a stand-in that ignores the flag), so it only pins
// that the flag is passed and that every byte arrives. The memory claim rests on the live check alone.
describe('R17: a dump streams through a single-threaded zstd', () => {
  it('execToFile runs zstd with --single-thread, and the file holds every byte the command wrote', async (t) => {
    const dir = tmpDir(t, 'quietus-r17-mem-');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const bytes = 3 * 1024 * 1024;
    // `docker exec <container> <cmd>`: 3 MB, more than a pipe holds.
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nhead -c ${bytes} /dev/zero\n`, { mode: 0o755 });
    // zstd: its arguments noted, its input written to the file after -o.
    fs.writeFileSync(
      path.join(bin, 'zstd'),
      ['#!/bin/sh', `echo "$*" > "${dir}/zstd.args"`, 'while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done', 'cat > "$out"', ''].join('\n'),
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    t.after(() => {
      process.env.PATH = savedPath;
    });
    const out = path.join(dir, 'dump.zst');
    await new DockerClient('/nonexistent.sock', () => []).execToFile('db', ['pg_dump'], out, 60_000);
    assert.match(fs.readFileSync(path.join(dir, 'zstd.args'), 'utf8'), /(^| )--single-thread( |$)/m);
    assert.equal(fs.statSync(out).size, bytes);
  });
});
