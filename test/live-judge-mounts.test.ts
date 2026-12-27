import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { judgeMounts, judgeSecurity } from '../scripts/live/judge-mounts.js';

// Break proof for the T03 live check without Docker: doctored `docker inspect` output.
const RUN = '/lab/b/check-agent-sandbox-1';
const WORK = `${RUN}/data/sandbox-work/`;
const BACKUPS = `${RUN}/backups`;
const work = { Type: 'bind', Source: `${WORK}job-1`, Destination: '/work', RW: false };
const SAFE_HC = { Privileged: false, CapAdd: null, Devices: [], PidMode: '', NetworkMode: 'quietus-sandbox-x-net' };
const inspect = (...mounts: object[]) => [{ Mounts: mounts, HostConfig: SAFE_HC }];
const failing = (mounts: object[]) => judgeMounts(inspect(...mounts), WORK, BACKUPS).filter((r) => !r.ok).map((r) => r.name);

describe('live sandbox mount judge (T03)', () => {
  it('the run\'s own read-only /work bind and a tmpfs pass', () => {
    assert.deepEqual(failing([work, { Type: 'tmpfs', Destination: '/tmp' }]), []);
  });

  it('each forbidden mount fails its item', () => {
    assert.deepEqual(failing([work, { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: true }]),
      ['mount.docker-sock', 'mount.only-work']);
    assert.deepEqual(failing([work, { Type: 'bind', Source: BACKUPS, Destination: '/backups', RW: false }]),
      ['mount.backups', 'mount.only-work']);
    assert.deepEqual(failing([{ ...work, RW: true }]), ['mount.only-work']);
    assert.deepEqual(failing([work, { Type: 'volume', Source: '/var/lib/docker/volumes/x/_data', Destination: '/data', RW: true }]),
      ['mount.only-work']);
    assert.deepEqual(failing([{ ...work, Source: '/home/someone/work' }]), ['mount.only-work']);
  });

  it('inspect output without Mounts fails every item', () => {
    assert.equal(judgeMounts([{}], WORK, BACKUPS).filter((r) => r.ok).length, 0);
    assert.equal(judgeMounts('nonsense', WORK, BACKUPS).filter((r) => r.ok).length, 0);
  });

  it('runs as a command, one tab-separated line per item', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qt-mounts-')), 'inspect.json');
    fs.writeFileSync(file, JSON.stringify(inspect(work, { Type: 'volume', Source: 'v', Destination: '/v', RW: true })));
    const res = spawnSync(process.execPath, [path.resolve('scripts/live/judge-mounts.ts'), file, WORK, BACKUPS], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n').map((l) => l.split('\t').slice(0, 2).join(' ')),
      ['PASS mount.docker-sock', 'PASS mount.backups', 'FAIL mount.only-work', 'PASS security']);
  });

  it('security: a plain sandbox passes; privileged, added caps, devices, host PID or host network each fail', () => {
    const sec = (hc: object | undefined) => judgeSecurity([{ Mounts: [], ...(hc ? { HostConfig: hc } : {}) }]);
    assert.equal(sec(SAFE_HC).ok, true);
    for (const [hc, word] of [
      [{ ...SAFE_HC, Privileged: true }, 'Privileged'],
      [{ ...SAFE_HC, CapAdd: ['SYS_ADMIN'] }, 'CapAdd SYS_ADMIN'],
      [{ ...SAFE_HC, Devices: [{ PathOnHost: '/dev/kvm' }] }, 'Devices'],
      [{ ...SAFE_HC, PidMode: 'host' }, 'PidMode=host'],
      [{ ...SAFE_HC, NetworkMode: 'host' }, 'NetworkMode=host'],
    ] as const) {
      const r = sec(hc);
      assert.equal(r.ok, false, word);
      assert.ok(r.detail.includes(word), r.detail);
    }
    assert.equal(sec(undefined).ok, false);
  });
});
