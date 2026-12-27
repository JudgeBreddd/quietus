// Plan phase 11 test 1: a real container from inside the dev space. The dev-space recipe runs this file at the
// docker-proxy level, whose DOCKER_HOST is a filtered unix socket that allows only labelled qtest-* containers from
// busybox:1.36 (and quietus:build-*/ci*), no mounts, network none. At any other level DOCKER_HOST is unset and it skips.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { DockerClient } from '../src/server/docker.js';

const host = process.env.DOCKER_HOST ?? '';
const skip = /^unix:\/\//i.test(host) ? false : `DOCKER_HOST is ${host ? `not a unix socket (${host})` : 'unset'}: this test needs the dev-space docker-proxy level`;

// The dev-space run id, from this container's /work volume (dev-space-work-<id>). Labelled dev-space.run=<id>, the
// container is removed by the runner's own end-of-run sweep even if this test is killed before its finally.
function devSpaceRun(): string | null {
  try {
    return /\/volumes\/dev-space-work-([^/\s]+)\/_data \/work /.exec(fs.readFileSync('/proc/self/mountinfo', 'utf8'))?.[1] ?? null;
  } catch {
    return null;
  }
}

// DockerClient has no create/start/wait/remove over the API (its lifecycle calls use the docker CLI, which the
// sandbox does not have), so those four go over the socket here; ping, inspect and logs use Quietus's own client.
function raw<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
  const socketPath = host.replace(/^unix:\/\//i, '');
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path, method, timeout: 30_000, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status >= 400) return reject(new Error(`${method} ${path} -> ${status}: ${text.slice(0, 300)}`));
          resolve({ status, json: (text.trim() ? JSON.parse(text) : undefined) as T });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${path}: no answer in 30 s`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('dev-space docker-proxy level', { skip }, () => {
  it('starts a real busybox container, reads its logs and removes it', async () => {
    const client = new DockerClient(host, () => []);
    assert.equal(await client.ping(), true, 'the proxy socket answers _ping');

    const name = `qtest-p11-${randomBytes(4).toString('hex')}`;
    const run = devSpaceRun();
    const created = await raw<{ Id: string }>('POST', `/containers/create?name=${name}`, {
      Image: 'busybox:1.36',
      Cmd: ['echo', 'hello'],
      Labels: { 'quietus-test': '1', ...(run ? { 'dev-space.run': run } : {}) },
      HostConfig: { NetworkMode: 'none' },
    });
    const id = created.json.Id;
    try {
      assert.match(id, /^[0-9a-f]{64}$/);
      console.log(`docker-level container id: ${id} (dev-space.run=${run ?? 'unknown'})`);
      await raw('POST', `/containers/${id}/start`);
      const waited = await raw<{ StatusCode: number }>('POST', `/containers/${id}/wait`);
      assert.equal(waited.json.StatusCode, 0);
      const inspect = await client.inspectContainer(id);
      assert.equal(inspect.Id, id);
      assert.equal(inspect.Config?.Labels?.['quietus-test'], '1');
      assert.equal(inspect.State?.ExitCode, 0);
      const logs = await client.getContainerLogs(id);
      assert.match(logs, /hello/);
    } finally {
      await raw('DELETE', `/containers/${encodeURIComponent(id || name)}?force=1`);
    }
    await assert.rejects(client.inspectContainer(id), /404/, 'the container is gone after the remove');
  });
});
