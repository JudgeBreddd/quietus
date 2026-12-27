import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { describe, it } from 'node:test';
import { repoDigestsOf } from '../src/server/compose.js';
import { DockerClient } from '../src/server/docker.js';

describe('DockerClient', () => {
  it('connects to a tcp:// DOCKER_HOST endpoint (socket proxy)', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/_ping') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const client = new DockerClient(`tcp://127.0.0.1:${addr.port}`, () => []);
      assert.equal(await client.ping(), true);
    } finally {
      server.close();
    }
  });

  it('C03: a container whose tag moved on (listed as sha256:<id>) keeps the name it was started from', async () => {
    const id = 'b'.repeat(64);
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.startsWith('/containers/json')) {
        res.end(JSON.stringify([
          { Id: 'c1', Names: ['/moved'], Image: `sha256:${id}`, ImageID: `sha256:${id}`, State: 'running' },
          { Id: 'c2', Names: ['/plain'], Image: 'nginx:1.27', State: 'running' },
        ]));
        return;
      }
      const image = req.url?.startsWith('/containers/c1/') ? '127.0.0.1:5000/busybox:latest' : 'nginx:1.27';
      res.end(JSON.stringify({ Id: 'x', Name: '/x', State: { Status: 'running' }, Config: { Image: image } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const list = await new DockerClient(`tcp://127.0.0.1:${addr.port}`, () => []).listContainers();
      const moved = list.find((c) => c.name === 'moved');
      assert.equal(moved?.image, '127.0.0.1:5000/busybox:latest');
      assert.equal(moved?.currentTag, 'latest');
      assert.equal(moved?.imageId, `sha256:${id}`);
      assert.equal(list.find((c) => c.name === 'plain')?.currentTag, '1.27');
    } finally {
      server.close();
    }
  });

  it('imageRepoDigests: an image whose tag a pull moved (containerd store: no RepoDigests) keeps its digest', async () => {
    const digest = `sha256:${'c'.repeat(64)}`;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.startsWith('/containers/')) res.end(JSON.stringify({ Image: digest, Config: { Image: '127.0.0.1:5000/busybox:latest' } }));
      else res.end(JSON.stringify({ RepoDigests: [], Descriptor: { digest } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const client = new DockerClient(`tcp://127.0.0.1:${addr.port}`, () => []);
      assert.deepEqual(await client.imageRepoDigests('moved'), [`127.0.0.1:5000/busybox@${digest}`]);
    } finally {
      server.close();
    }
  });

  it('repoDigestsOf adds the descriptor digest only when the image has none for its own repo', () => {
    const own = `sha256:${'d'.repeat(64)}`;
    const other = `other/app@sha256:${'e'.repeat(64)}`;
    const listed = `busybox@sha256:${'f'.repeat(64)}`;
    const Descriptor = { digest: own };
    assert.deepEqual(repoDigestsOf({ RepoDigests: null, Descriptor }, 'ghcr.io/x/app:1'), [`ghcr.io/x/app@${own}`]);
    assert.deepEqual(repoDigestsOf({ RepoDigests: [other], Descriptor }, 'x/app:1'), [other, `x/app@${own}`]);
    assert.deepEqual(repoDigestsOf({ RepoDigests: [listed], Descriptor }, 'docker.io/library/busybox:1.36'), [listed]);
    assert.deepEqual(repoDigestsOf({ RepoDigests: [], Descriptor }, own), [], 'a container started from an image ID has no repo to name');
    assert.deepEqual(repoDigestsOf({ RepoDigests: [] }, 'x/app:1'), [], 'the older image store: no descriptor');
  });

  it('the image ships a Docker CLI that reports the image descriptor (API 1.48, Docker 28)', () => {
    const majors = [...fs.readFileSync('Dockerfile', 'utf8').matchAll(/docker:(\d+)-cli/g)].map((m) => Number(m[1]));
    assert.ok(majors.length > 0 && majors.every((v) => v >= 28), `docker:${majors.join(', ')}-cli`);
  });
});
