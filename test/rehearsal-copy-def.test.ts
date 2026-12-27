import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type ComposeConfig, type CopyDefInput, buildCopyDefinition } from '../src/server/rehearsal/copy-def.js';
import { liveImageRef, recipeImage } from '../src/server/rehearsal/runner.js';
import { ownCompose } from '../src/server/rehearsal/sweep.js';
import { composeRefusal } from './helpers/compose-rules.js';

const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;
const SCRATCH = '/srv/rehearsal/r1';

function liveConfig(): ComposeConfig {
  return {
    name: 'homeauto',
    services: {
      app: {
        image: 'ghcr.io/example/app:2.1',
        container_name: 'homeauto',
        ports: [{ target: 8123, published: '8123' }],
        labels: { 'traefik.enable': 'true' },
        privileged: true,
        devices: ['/dev/ttyUSB0:/dev/ttyUSB0'],
        cap_add: ['NET_ADMIN'],
        network_mode: 'host',
        restart: 'unless-stopped',
        environment: { TZ: 'UTC' },
        healthcheck: { test: ['CMD', 'true'] },
        depends_on: { db: { condition: 'service_healthy' } },
        security_opt: ['no-new-privileges:true', 'apparmor:unconfined'],
        volumes: [
          { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' },
          { type: 'bind', source: '/run/dbus', target: '/run/dbus', read_only: true },
          { type: 'bind', source: '/home/user/stacks/homeauto/config', target: '/config' },
          { type: 'tmpfs', target: '/tmp' },
        ],
      },
      db: {
        image: 'postgres:16',
        networks: { backend: { aliases: ['database'] } },
        volumes: [{ type: 'volume', source: 'homeauto_pg', target: '/var/lib/postgresql/data' }],
      },
    },
  };
}

function input(over: Partial<CopyDefInput> = {}): CopyDefInput {
  return {
    id: 'r1',
    config: liveConfig(),
    images: { app: `ghcr.io/example/app@${D1}`, db: `postgres@${D2}` },
    scratchDir: SCRATCH,
    mounts: {
      app: { '/config': { type: 'bind', source: `${SCRATCH}/app/config`, target: '/config' } },
      db: { '/var/lib/postgresql/data': { type: 'volume', source: 'qreh-r1-db-data', target: '/var/lib/postgresql/data' } },
    },
    ...over,
  };
}

describe('rehearsal copy definition (C01 branch 1)', () => {
  it('strips ports, labels, privileged, devices, cap_add and network_mode, and reports the risky ones', () => {
    const def = buildCopyDefinition(input());
    const app = def.compose.services.app!;
    for (const key of ['ports', 'privileged', 'devices', 'cap_add', 'network_mode']) assert.equal(app[key], undefined, key);
    assert.deepEqual(app.labels, {
      'com.centurylinklabs.watchtower.enable': 'false',
      'diun.enable': 'false',
      'traefik.enable': 'false',
      'wud.watch': 'false',
      'quietus.rehearsal': 'r1',
      'quietus.rehearsal.service': 'app',
    });
    for (const line of ['app: rehearsed without privileged', 'app: rehearsed without devices',
      'app: rehearsed without added capabilities', 'app: rehearsed without host network']) {
      assert.ok(def.dropped.includes(line), line);
    }
    assert.ok(!def.dropped.some((l) => l.includes('ports') || l.includes('labels')), 'replaced keys are not reported');
  });

  it('drops the docker.sock and /run/dbus mounts and reports them', () => {
    const def = buildCopyDefinition(input());
    const targets = (def.compose.services.app!.volumes ?? []).map((m) => m.target);
    assert.deepEqual(targets, ['/config', '/tmp']);
    assert.ok(def.dropped.includes('app: dropped mount /var/run/docker.sock'));
    assert.ok(def.dropped.includes('app: dropped mount /run/dbus'));
  });

  it('sets restart no, the caps, the qreh- name, the label and one internal network on every service', () => {
    const def = buildCopyDefinition(input());
    assert.equal(def.project, 'qreh-r1');
    assert.equal(def.compose.name, 'qreh-r1');
    for (const [svc, s] of Object.entries(def.compose.services)) {
      assert.equal(s.container_name, `qreh-r1-${svc}`);
      assert.equal(s.restart, 'no');
      assert.equal(s.cpus, 2);
      assert.equal(s.mem_limit, '2g');
      assert.equal(s.pids_limit, 512);
      assert.deepEqual(Object.keys(s.networks as object), ['qreh-r1-net']);
    }
    // p15: internal alone leaves the host's own listeners reachable at the bridge's gateway address (sshd answered a
    // probe); with no host address on the bridge there is no such path.
    assert.deepEqual(def.compose.networks, {
      'qreh-r1-net': { name: 'qreh-r1-net', internal: true, enable_ipv6: false, driver_opts: { 'com.docker.network.bridge.inhibit_ipv4': 'true' }, labels: { 'quietus.rehearsal': 'r1' } },
    });
    assert.deepEqual((def.compose.services.db!.networks as Record<string, unknown>)['qreh-r1-net'], { aliases: ['database'] });
  });

  it('runs every service on its image by digest, never a tag', () => {
    const def = buildCopyDefinition(input());
    assert.equal(def.compose.services.app!.image, `ghcr.io/example/app@${D1}`);
    assert.equal(def.compose.services.db!.image, `postgres@${D2}`);
    const noDigest = buildCopyDefinition(input({ images: { app: 'ghcr.io/example/app:2.1', db: `postgres@${D2}` } }));
    assert.ok(noDigest.notRehearsed.includes('app: no image digest'));
    assert.equal(noDigest.compose.services.app!.image, undefined);
  });

  // p13 t5 (bigcapital on the real stack): mysql, redis and a one-shot migration run local builds that were never
  // pushed, so they have no registry digest. Their image ID pins the exact image as strictly; a tag still never does.
  it('a local build with no registry digest runs on its image ID', async () => {
    const def = buildCopyDefinition(input({ images: { app: `ghcr.io/example/app@${D1}`, db: D2 } }));
    assert.deepEqual(def.notRehearsed, []);
    assert.equal(def.compose.services.db!.image, D2);
    const run = async (a: string[]): Promise<string> => (a[0] === 'image' && a[2] === '--format' ? (a[4] === D1 ? JSON.stringify([`app@${D2}`]) : '[]') : '');
    assert.equal(await liveImageRef(run, { Image: D1, Config: { Image: 'app:1' } }), `app@${D2}`);
    assert.equal(await liveImageRef(run, { Image: D2, Config: { Image: 'bigcapital-mysql' } }), D2);
    assert.equal(await liveImageRef(run, { Image: 'sha256:short', Config: { Image: 'x' } }), null);
  });

  it('a recipe set-image names the repo at the new digest, and is refused on a local build (no repo to name)', () => {
    assert.equal(recipeImage('app', `ghcr.io/example/app@${D1}`, 'ghcr.io/example/app:2.1', D2), `ghcr.io/example/app@${D2}`);
    assert.equal(recipeImage('app', undefined, 'ghcr.io/example/app:2.1', D2), `ghcr.io/example/app@${D2}`);
    assert.throws(() => recipeImage('mysql', D1, 'bigcapital-mysql', D2), /mysql runs a local build with no repo; a recipe cannot set its digest/);
  });

  it('keeps what the app needs and only the protective security options', () => {
    const app = buildCopyDefinition(input()).compose.services.app!;
    assert.deepEqual(app.environment, { TZ: 'UTC' });
    assert.deepEqual(app.depends_on, { db: { condition: 'service_healthy' } });
    assert.deepEqual(app.security_opt, ['no-new-privileges:true']);
  });

  it('never passes a live mount through: an unclassified mount is left out and makes the copy not rehearsed', () => {
    const def = buildCopyDefinition(input({ mounts: {} }));
    assert.ok(def.notRehearsed.includes('app: mount /config not classified'));
    assert.ok(def.notRehearsed.includes('db: mount /var/lib/postgresql/data not classified'));
    const text = JSON.stringify(def.compose);
    assert.ok(!text.includes('/home/user/stacks'), 'live bind source leaked');
    assert.ok(!text.includes('homeauto_pg'), 'live volume leaked');
  });

  it('refuses a replacement bind outside the scratch dir and a volume without the qreh-<id>- name', () => {
    assert.throws(() =>
      buildCopyDefinition(input({ mounts: { app: { '/config': { type: 'bind', source: '/home/user/stacks/homeauto/config', target: '/config' } } } })),
    );
    assert.throws(() =>
      buildCopyDefinition(input({ mounts: { app: { '/config': { type: 'bind', source: `${SCRATCH}/../../etc`, target: '/config' } } } })),
    );
    assert.throws(() =>
      buildCopyDefinition(input({ mounts: { db: { '/var/lib/postgresql/data': { type: 'volume', source: 'homeauto_pg', target: '/var/lib/postgresql/data' } } } })),
    );
  });

  it('declares replacement volumes as external so compose never creates or removes a live one', () => {
    const def = buildCopyDefinition(input());
    assert.deepEqual(def.compose.volumes, { 'qreh-r1-db-data': { name: 'qreh-r1-db-data', external: true } });
    // c01 P1: the definition as the runner hands it to Compose (owner labels added) is one Compose accepts.
    const owned = ownCompose(def.compose as never, 'me') as typeof def.compose;
    assert.deepEqual(owned.volumes, def.compose.volumes);
    assert.equal(composeRefusal(owned), null);
    // The fake follows real Compose (checked with docker compose config -q, 2026-12-10): x-* keys pass, labels do not.
    assert.equal(composeRefusal({ volumes: { v: { external: true, name: 'n', 'x-note': 'hi' } } }), null);
    assert.match(composeRefusal({ volumes: { v: { external: true, labels: { a: 'b' } } } }) ?? '', /"external" and "labels"/);
  });

  it('marks secrets, configs and volumes_from as not rehearsable', () => {
    const cfg = liveConfig();
    cfg.services.db!.secrets = ['pg_pass'];
    const def = buildCopyDefinition(input({ config: cfg }));
    assert.ok(def.notRehearsed.includes('db: uses secrets'));
  });

  it('refuses an id that is not a safe name, including any dash', () => {
    assert.throws(() => buildCopyDefinition(input({ id: 'R1; rm' })));
    assert.throws(() => buildCopyDefinition(input({ id: '' })));
    const dbData = (source: string) => ({ db: { '/var/lib/postgresql/data': { type: 'volume', source, target: '/var/lib/postgresql/data' } } });
    assert.throws(() => buildCopyDefinition(input({ id: 'a-', mounts: dbData('qreh-a--db-data') })), /invalid rehearsal id/);
    assert.doesNotThrow(() => buildCopyDefinition(input({ id: 'ab', mounts: dbData('qreh-ab-db-data') })));
  });

  it('cannot give two rehearsals the same container name (id a + service b-c vs id a-b + service c)', () => {
    const cfg = (svc: string): ComposeConfig => ({ services: { [svc]: { image: 'x' } } });
    const one = buildCopyDefinition({ id: 'a', config: cfg('b-c'), images: {}, scratchDir: SCRATCH, mounts: {} });
    assert.equal(one.compose.services['b-c']!.container_name, 'qreh-a-b-c');
    assert.throws(() => buildCopyDefinition({ id: 'a-b', config: cfg('c'), images: {}, scratchDir: SCRATCH, mounts: {} }), /invalid rehearsal id/);
  });

  it('refuses a limit of 0 or below, which Docker reads as unlimited', () => {
    assert.throws(() => buildCopyDefinition(input({ limits: { cpus: 0 } })), /above 0/);
    assert.throws(() => buildCopyDefinition(input({ limits: { pids: -1 } })), /above 0/);
    assert.throws(() => buildCopyDefinition(input({ limits: { memory: '0' } })), /above 0/);
    assert.doesNotThrow(() => buildCopyDefinition(input({ limits: { memory: '0.5g' } })));
  });

  it('a bind of a folder that holds docker.sock or /proc (/, /var/run) makes the copy not rehearsed, even if classified', () => {
    const cfg = liveConfig();
    cfg.services.app!.volumes = [
      { type: 'bind', source: '/var/run', target: '/host-run' },
      { type: 'bind', source: '/', target: '/host' },
    ];
    const def = buildCopyDefinition(input({
      config: cfg,
      mounts: { ...input().mounts, app: { '/host': { type: 'bind', source: `${SCRATCH}/app/host`, target: '/host' } } },
    }));
    assert.ok(def.notRehearsed.includes('app: mount /var/run holds /var/run/docker.sock'), def.notRehearsed.join('; '));
    assert.ok(def.notRehearsed.includes('app: mount / holds /var/run/docker.sock'), def.notRehearsed.join('; '));
    assert.equal(def.compose.services.app!.volumes, undefined);
  });

  it('runs without host pid and ipc, keeps network_mode service:<copy service>, refuses container:<live>', () => {
    const cfg = liveConfig();
    cfg.services.app!.pid = 'host';
    cfg.services.app!.ipc = 'host';
    cfg.services.db!.network_mode = 'service:app';
    const def = buildCopyDefinition(input({ config: cfg }));
    assert.ok(def.dropped.includes('app: rehearsed without host pid'));
    assert.ok(def.dropped.includes('app: rehearsed without host ipc'));
    assert.equal(def.compose.services.app!.pid, undefined);
    assert.equal(def.compose.services.db!.network_mode, 'service:app');
    assert.equal(def.compose.services.db!.networks, undefined);
    cfg.services.db!.network_mode = 'container:live-vpn';
    assert.ok(buildCopyDefinition(input({ config: cfg })).notRehearsed.includes('db: uses network_mode container:live-vpn'));
  });

  it('marks configs and volumes_from as not rehearsable too', () => {
    const cfg = liveConfig();
    cfg.services.app!.configs = ['app_conf'];
    cfg.services.db!.volumes_from = ['app'];
    const def = buildCopyDefinition(input({ config: cfg }));
    assert.ok(def.notRehearsed.includes('app: uses configs'));
    assert.ok(def.notRehearsed.includes('db: uses volumes_from'));
  });

  it('keeps every cap when a limit is passed as undefined', () => {
    const s = buildCopyDefinition(input({ limits: { cpus: undefined, memory: undefined, pids: undefined } })).compose.services.db!;
    assert.deepEqual([s.cpus, s.mem_limit, s.pids_limit], [2, '2g', 512]);
  });

  it('refuses a replacement volume named for another service', () => {
    assert.throws(() =>
      buildCopyDefinition(input({ mounts: { db: { '/var/lib/postgresql/data': { type: 'volume', source: 'qreh-r1-app-data', target: '/var/lib/postgresql/data' } } } })),
    );
  });
});
