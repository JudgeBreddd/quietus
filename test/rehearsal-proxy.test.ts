import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_ALLOW_HOSTS, createAllowlistProxy, decide, hostAllowed, isPrivateAddress } from '../src/server/rehearsal/proxy.js';
import { inspectAllowed, sockDecision, sockRefusalNote, startSockProxy } from '../src/server/rehearsal/sock-proxy.js';

const ALLOW = DEFAULT_ALLOW_HOSTS;

describe('allowlist proxy rule (C01 branch 2)', () => {
  it('treats LAN, loopback, Tailscale, link-local, ULA and v4-mapped addresses as private', () => {
    for (const ip of ['10.0.0.5', '192.168.1.20', '172.20.0.1', '127.0.0.1', '100.101.102.103', '169.254.169.254', '0.0.0.0',
      '::1', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:192.168.1.1', '::ffff:c0a8:101', 'not-an-ip']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['151.101.0.223', '140.82.112.3', '2a04:4e42::223']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  it('treats IPv6 forms that embed an IPv4 address as private (mapped, compatible, NAT64, 6to4, Teredo)', () => {
    for (const ip of ['0:0:0:0:0:ffff:c0a8:101', '::c0a8:101', '64:ff9b:1::c0a8:101', '64:ff9b::c0a8:101', '2002:c0a8:101::1', '2001:0:4136:e378::1', '::ffff:0:c0a8:101', '::ffff:0:a00:1']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });

  it('tries IPv4 addresses before IPv6 ones', () => {
    assert.deepEqual(decide('pypi.org', 443, ['2a04:4e42::223', '151.101.0.223'], ALLOW),
      { ok: true, ip: '151.101.0.223', ips: ['151.101.0.223', '2a04:4e42::223'] });
  });

  it('matches the allowlist exactly or at a dot boundary, never by plain suffix or IP', () => {
    assert.ok(hostAllowed('pypi.org', ALLOW));
    assert.ok(hostAllowed('PyPI.org.', ALLOW));
    assert.ok(hostAllowed('codeload.github.com', ALLOW));
    assert.ok(!hostAllowed('evilpypi.org', ALLOW));
    assert.ok(!hostAllowed('pypi.org.evil.com', ALLOW));
    assert.ok(!hostAllowed('151.101.0.223', ALLOW));
    assert.ok(!hostAllowed('', ALLOW));
    // Exact mode (the agent sandbox): no subdomains at all.
    assert.ok(hostAllowed('pypi.org', ALLOW, true));
    assert.ok(!hostAllowed('codeload.github.com', ['github.com'], true));
    assert.equal(decide('upload.pypi.org', 443, ['151.101.0.223'], ['pypi.org'], true).ok, false);
  });

  it('refuses an allowed name that resolves to a private address, a wrong port, and an unknown host', () => {
    assert.deepEqual(decide('pypi.org', 443, ['151.101.0.223', '151.101.64.223'], ALLOW),
      { ok: true, ip: '151.101.0.223', ips: ['151.101.0.223', '151.101.64.223'] });
    assert.equal(decide('pypi.org', 443, ['151.101.0.223', '192.168.1.5'], ALLOW).ok, false);
    assert.equal(decide('pypi.org', 22, ['151.101.0.223'], ALLOW).ok, false);
    assert.equal(decide('example.com', 443, ['93.184.216.34'], ALLOW).ok, false);
    assert.equal(decide('pypi.org', 443, [], ALLOW).ok, false);
  });

  it('a running proxy answers 403 to CONNECT and plain HTTP it refuses, and logs each decision', async () => {
    const log: Record<string, unknown>[] = [];
    const server = createAllowlistProxy({ allow: ALLOW, lookup: async () => ['192.168.1.10'], log: (e) => log.push(e) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const connect = await new Promise<string>((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => s.write('CONNECT pypi.org:443 HTTP/1.1\r\nHost: pypi.org:443\r\n\r\n'));
        let buf = '';
        s.on('data', (d) => (buf += d.toString()));
        s.on('end', () => resolve(buf));
        s.on('error', reject);
      });
      assert.match(connect, /^HTTP\/1\.1 403/);
      assert.match(connect, /private address 192\.168\.1\.10/);

      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: 'http://example.com/' }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      assert.equal(status, 403);
      assert.deepEqual(log.map((e) => [e.kind, e.host, e.allowed]), [['connect', 'pypi.org', false], ['http', 'example.com', false]]);
    } finally {
      server.close();
    }
  });
});

describe('read-only Docker socket (C01 branch 2)', () => {
  it('allows GET on the listed paths only, with or without an API version', () => {
    assert.equal(sockDecision('GET', '/v1.45/info', 'r1').ok, true);
    assert.equal(sockDecision('GET', '/_ping', 'r1').ok, true);
    for (const [m, p] of [['POST', '/containers/create'], ['POST', '/containers/abc/start'], ['DELETE', '/containers/abc'],
      ['GET', '/containers/abc/logs'], ['GET', '/images/json'], ['GET', '/v1.45/volumes'], ['GET', '/containers/abc/archive']]) {
      assert.equal(sockDecision(m!, p!, 'r1').ok, false, `${m} ${p}`);
    }
  });

  it('adds the rehearsal label filter to container lists and events, keeping the caller filters', () => {
    const d = sockDecision('GET', `/v1.45/containers/json?all=1&filters=${encodeURIComponent('{"label":["app=x"],"status":["running"]}')}`, 'r1');
    assert.ok(d.ok);
    const u = new URL(d.path, 'http://x');
    assert.equal(u.pathname, '/v1.45/containers/json');
    assert.deepEqual(JSON.parse(u.searchParams.get('filters')!), { label: { 'app=x': true, 'quietus.rehearsal=r1': true }, status: { running: true } });
    const e = sockDecision('GET', '/events', 'r1');
    assert.ok(e.ok);
    assert.deepEqual(JSON.parse(new URL(e.path, 'http://x').searchParams.get('filters')!), { label: { 'quietus.rehearsal=r1': true } });
    // p15 (watchtower row): a caller's filters in Docker's map form get the label in the same form. Docker refuses a mix
    // of the map form and the old list form as "invalid filter" (HTTP 400), so every key goes out in the map form.
    const m = sockDecision('GET', `/v1.52/containers/json?filters=${encodeURIComponent('{"status":{"running":true}}')}`, 'r1');
    assert.ok(m.ok);
    assert.deepEqual(JSON.parse(new URL(m.path, 'http://x').searchParams.get('filters')!), { status: { running: true }, label: { 'quietus.rehearsal=r1': true } });
  });

  it('is not fooled by path tricks, old API versions, an object-form filter or a versioned POST', () => {
    for (const p of ['//containers/json', '/containers/%2e%2e/json', '/containers/%2E%2E/%2e%2e/info/x', '/containers/x%2Fy/json',
      '/v1.27/networks', '/v1.12/containers/json', '/services', '/tasks', '/v1.45/services']) {
      assert.equal(sockDecision('GET', p, 'r1').ok, false, p);
    }
    assert.equal(sockDecision('POST', '/v1.45/containers/json', 'r1').ok, false);
    assert.equal(sockDecision('POST', '/v1.45/containers/abc/kill', 'r1').ok, false);
    // %2e%2e is a dot segment: it collapses before the path check, never after.
    const dots = sockDecision('GET', '/containers/x/%2e%2e/json', 'r1');
    assert.ok(dots.ok);
    assert.equal(new URL(dots.path, 'http://x').pathname, '/containers/json');
    assert.match(new URL(dots.path, 'http://x').searchParams.get('filters') ?? '', /quietus\.rehearsal=r1/);
    const obj = sockDecision('GET', `/containers/json?filters=${encodeURIComponent('{"label":{"quietus.rehearsal=r2":true}}')}`, 'r1');
    assert.ok(obj.ok);
    // Docker ANDs label filters: r2 and r1 together match nothing, never r2's containers.
    assert.deepEqual(JSON.parse(new URL(obj.path, 'http://x').searchParams.get('filters')!), { label: { 'quietus.rehearsal=r2': true, 'quietus.rehearsal=r1': true } });
    // p15 round 5: filters that are JSON but not a map (an array would lose the label filter) are refused, not thrown on.
    for (const f of ['null', '5', '"x"', '[]']) {
      let bad: ReturnType<typeof sockDecision> | undefined;
      assert.doesNotThrow(() => (bad = sockDecision('GET', `/containers/json?filters=${encodeURIComponent(f)}`, 'r1')), f);
      assert.deepEqual(bad, { ok: false, status: 403, reason: 'bad filters' }, f);
    }
    const nets = sockDecision('GET', '/v1.44/networks', 'r1');
    assert.ok(nets.ok);
    assert.deepEqual(JSON.parse(new URL(nets.path, 'http://x').searchParams.get('filters')!), { label: { 'quietus.rehearsal=r1': true } });
  });

  it('only shows an inspect body that carries this rehearsal label', () => {
    assert.ok(inspectAllowed('{"Config":{"Labels":{"quietus.rehearsal":"r1"}}}', 'r1'));
    assert.ok(!inspectAllowed('{"Config":{"Labels":{"quietus.rehearsal":"r2"}}}', 'r1'));
    assert.ok(!inspectAllowed('{"Config":{"Labels":null}}', 'r1'));
    assert.ok(!inspectAllowed('not json', 'r1'));
  });

  it('p15: says in one note how many Docker calls a copy was refused, and that a copy cannot start or stop containers', () => {
    const line = (method: string, url: string, allowed: boolean) => JSON.stringify({ at: 'now', kind: 'docker', method, url, allowed, ...(allowed ? {} : { reason: 'refused' }) });
    const log = [
      line('GET', '/v1.41/containers/json', true),
      line('GET', '/v1.41/images/json', false),
      line('POST', '/v1.41/containers/abc/start', false),
      line('POST', '/v1.41/containers/abc/stop?t=10', false),
      'not json',
      '',
    ].join('\n');
    assert.equal(
      sockRefusalNote(log),
      'docker socket: 3 calls refused on the copy, 2 of them writes (first: POST /v1.41/containers/abc/start); a copy cannot start, stop or change containers',
    );
    assert.equal(sockRefusalNote(line('GET', '/v1.41/images/json', false)), 'docker socket: 1 call refused on the copy, none of them writes; a copy cannot start, stop or change containers');
    assert.equal(sockRefusalNote(line('GET', '/_ping', true)), null);
    assert.equal(sockRefusalNote(''), null);
  });

  it('end to end over unix sockets: a live container inspect becomes 404, a POST never reaches Docker', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qreh-sock-'));
    const upstreamPath = path.join(dir, 'docker.sock');
    const listenPath = path.join(dir, 'copy.sock');
    const seen: string[] = [];
    const fake = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const mine = req.url?.includes('/containers/mine/');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ Config: { Labels: mine ? { 'quietus.rehearsal': 'r1' } : { live: '1' } } }));
    });
    await new Promise<void>((r) => fake.listen(upstreamPath, r));
    const proxy = startSockProxy({ listenPath, upstreamPath, id: 'r1' });
    await new Promise<void>((r) => proxy.once('listening', r));
    const call = (method: string, p: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ socketPath: listenPath, method, path: p }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    try {
      assert.equal(await call('GET', '/containers/live-db/json'), 404);
      assert.equal(await call('GET', '/containers/mine/json'), 200);
      assert.equal(await call('POST', '/containers/live-db/stop'), 403);
      assert.deepEqual(seen, ['GET /containers/live-db/json', 'GET /containers/mine/json']);

      // A dropped /events stream closes the upstream connection too.
      const upstreamClosed = new Promise<void>((resolve) => {
        fake.removeAllListeners('request');
        fake.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{}\n');
          req.socket.on('close', () => resolve());
        });
      });
      await new Promise<void>((resolve, reject) => {
        const req = http.request({ socketPath: listenPath, method: 'GET', path: '/events' }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => undefined);
        req.on('close', () => resolve());
        req.end();
        setTimeout(() => reject(new Error('no events data')), 3000);
      });
      await Promise.race([upstreamClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream left open')), 3000))]);
    } finally {
      proxy.close();
      fake.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
