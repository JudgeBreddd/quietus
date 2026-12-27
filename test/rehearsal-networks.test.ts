import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type NetworkModeInput, PROXY_SERVICE, applyNetworkMode } from '../src/server/rehearsal/networks.js';
import { shadowNetworkArgs } from '../src/server/shadow.js';

const IMG = `ghcr.io/example/quietus@sha256:${'c'.repeat(64)}`;

function input(over: Partial<NetworkModeInput> = {}): NetworkModeInput {
  return {
    id: 'r1',
    mode: 'downloads',
    proxyImage: IMG,
    allow: ['pypi.org', 'github.com'],
    compose: {
      name: 'qreh-r1',
      services: {
        app: { image: 'app@x', environment: ['TZ=UTC'], networks: { 'qreh-r1-net': null } },
        db: { image: 'db@x', environment: { POSTGRES_DB: 'app' }, networks: { 'qreh-r1-net': { aliases: ['database'] } } },
      },
      networks: { 'qreh-r1-net': { name: 'qreh-r1-net', internal: true, enable_ipv6: false, driver_opts: { 'com.docker.network.bridge.inhibit_ipv4': 'true' }, labels: { 'quietus.rehearsal': 'r1' } } },
    },
    ...over,
  };
}

describe('rehearsal network modes (C01 branch 2)', () => {
  it('sealed leaves the copy unchanged', () => {
    const i = input({ mode: 'sealed' });
    const r = applyNetworkMode(i);
    assert.ok(r.ok);
    assert.deepEqual(r.compose, i.compose);
  });

  it('downloads adds the proxy on both networks and keeps every service internal-only', () => {
    const r = applyNetworkMode(input());
    assert.ok(r.ok);
    const proxy = r.compose.services[PROXY_SERVICE]!;
    assert.equal(proxy.image, IMG);
    assert.deepEqual(proxy.command, ['node', 'dist/server/rehearsal/proxy.js']);
    assert.deepEqual(proxy.environment, { QREH_ALLOW: 'pypi.org,github.com', QREH_PORT: '3128' });
    assert.deepEqual(proxy.networks, { 'qreh-r1-net': { aliases: [PROXY_SERVICE] }, 'qreh-r1-out': null });
    assert.equal(proxy.container_name, 'qreh-r1-proxy');
    assert.deepEqual((proxy.labels as Record<string, string>)['quietus.rehearsal'], 'r1');
    assert.equal(r.compose.networks!['qreh-r1-net']!.internal, true);
    assert.equal(r.compose.networks!['qreh-r1-out']!.internal, undefined);
    for (const svc of ['app', 'db']) {
      assert.deepEqual(Object.keys(r.compose.services[svc]!.networks as object), ['qreh-r1-net'], svc);
    }
  });

  it('downloads points every service at the proxy and keeps its own environment', () => {
    const r = applyNetworkMode(input());
    assert.ok(r.ok);
    const app = r.compose.services.app!.environment as Record<string, string>;
    assert.equal(app.TZ, 'UTC');
    assert.equal(app.HTTPS_PROXY, 'http://quietus-proxy:3128');
    assert.equal(app.http_proxy, 'http://quietus-proxy:3128');
    assert.equal(app.NO_PROXY, 'localhost,127.0.0.1,app,db,database');
    assert.equal((r.compose.services.db!.environment as Record<string, string>).POSTGRES_DB, 'app');
  });

  it('open is refused with a credential-looking value or devices, allowed otherwise', () => {
    const withKey = input({ mode: 'open' });
    withKey.compose.services.app!.environment = ['API_KEY=abc', 'TZ=UTC'];
    const r1 = applyNetworkMode(withKey);
    assert.ok(!r1.ok);
    assert.match(r1.reason, /app\.API_KEY/);
    assert.ok(!r1.reason.includes('abc'), 'the value is never in the reason');
    assert.equal(applyNetworkMode(input({ mode: 'open', hadDevices: true })).ok, false);
    const open = applyNetworkMode(input({ mode: 'open' }));
    assert.ok(open.ok);
    assert.equal(open.compose.networks!['qreh-r1-net']!.internal, false);
    // p15: an open copy needs its gateway to get out, so the no-host-address option goes; sealed and downloads keep it.
    assert.equal(open.compose.networks!['qreh-r1-net']!.driver_opts, undefined);
    for (const mode of ['sealed', 'downloads'] as const) {
      const r = applyNetworkMode(input({ mode }));
      assert.ok(r.ok);
      assert.deepEqual(r.compose.networks!['qreh-r1-net']!.driver_opts, { 'com.docker.network.bridge.inhibit_ipv4': 'true' }, mode);
    }
  });

  it('p15: the shadow dry-run network is internal and its bridge has no host address either', () => {
    assert.deepEqual(shadowNetworkArgs('quietus-shadow-net-x'), ['network', 'create', '--internal', '--ipv6=false', '-o', 'com.docker.network.bridge.inhibit_ipv4=true', 'quietus-shadow-net-x']);
  });

  it('refuses a copy without its network and a service already called quietus-proxy', () => {
    const noNet = input();
    noNet.compose.networks = {};
    assert.equal(applyNetworkMode(noNet).ok, false);
    const taken = input();
    taken.compose.services[PROXY_SERVICE] = { image: 'x', networks: { 'qreh-r1-net': null } };
    const t = applyNetworkMode(taken);
    assert.ok(!t.ok);
    assert.match(t.reason, /taken/);
  });

  it('refuses any mode unless the copy has exactly its one internal network and every service is on it alone', () => {
    for (const mode of ['sealed', 'downloads', 'open'] as const) {
      const notInternal = input({ mode });
      notInternal.compose.networks!['qreh-r1-net']!.internal = false;
      assert.equal(applyNetworkMode(notInternal).ok, false, `${mode}: not internal`);
      const hostAddress = input({ mode });
      delete hostAddress.compose.networks!['qreh-r1-net']!.driver_opts;
      assert.equal(applyNetworkMode(hostAddress).ok, false, `${mode}: the bridge has a host address`);
      const ipv6 = input({ mode });
      delete ipv6.compose.networks!['qreh-r1-net']!.enable_ipv6;
      assert.equal(applyNetworkMode(ipv6).ok, false, `${mode}: IPv6 is not switched off`);
      const extra = input({ mode });
      extra.compose.networks!.lan = { name: 'lan' };
      assert.equal(applyNetworkMode(extra).ok, false, `${mode}: extra network`);
      const onTwo = input({ mode });
      onTwo.compose.services.app!.networks = { 'qreh-r1-net': null, lan: null };
      assert.equal(applyNetworkMode(onTwo).ok, false, `${mode}: service on two networks`);
      const hostMode = input({ mode });
      hostMode.compose.services.app = { image: 'app@x', network_mode: 'host' };
      assert.equal(applyNetworkMode(hostMode).ok, false, `${mode}: host network`);
    }
    const shared = input({ mode: 'sealed' });
    shared.compose.services.app = { image: 'app@x', network_mode: 'service:db' };
    shared.compose.services.side = { image: 'side@x', network_mode: 'none' };
    assert.ok(applyNetworkMode(shared).ok);
  });

  it('keeps container names off the proxy and switches updaters off on the proxy container', () => {
    const i = input();
    i.compose.services.app!.container_name = 'qreh-r1-app';
    const r = applyNetworkMode(i);
    assert.ok(r.ok);
    assert.match((r.compose.services.app!.environment as Record<string, string>).NO_PROXY ?? '', /(^|,)qreh-r1-app(,|$)/);
    const labels = r.compose.services[PROXY_SERVICE]!.labels as Record<string, string>;
    assert.equal(labels['com.centurylinklabs.watchtower.enable'], 'false');
    assert.equal(labels['traefik.enable'], 'false');
  });
});
