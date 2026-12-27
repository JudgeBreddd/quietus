import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { composeArgs } from '../src/server/compose-args.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { DockerClient, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';
import { StackUpdater } from '../src/server/updater.js';
import type { BackupRecord } from '../src/shared/types.js';
import {
  containerShape,
  diffContainerConfig,
  diffServiceShapes,
  MissingBindSourceError,
  replicaKeys,
  type InspectForShape,
  type ServiceShapes,
} from '../src/server/redeploy-guard.js';
import { UnlockedFakeDocker } from './helpers/fake-docker.js';

function tmpStacks(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qt-guard-'));
}

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const inspect = (over: { source?: string; image?: string; env?: string[] } = {}): InspectForShape => ({
  Config: { Image: over.image ?? 'nextcloud:30', Env: over.env ?? ['PATH=/usr/bin', 'PHP_MEMORY_LIMIT=1G'] },
  Mounts: [
    { Type: 'bind', Source: over.source ?? '/opt/stacks/nextcloud/php-custom.ini', Destination: '/usr/local/etc/php/conf.d/custom.ini' },
    { Type: 'volume', Name: 'nextcloud_html', Source: '/var/lib/docker/volumes/nextcloud_html/_data', Destination: '/var/www/html' },
  ],
  HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '8080' }] }, Memory: 1 << 30 },
  NetworkSettings: { Networks: { nextcloud_default: {} } },
});

/**
 * Records docker commands; `compose config` answers with the given resolved config. `where` sets what it believes
 * about itself: 'host' (judges every path), 'verified' (in a container with a same-path stacks mount), 'unknown'
 * (in a container it cannot identify).
 */
class RecordingDocker extends DockerClient {
  calls: string[][] = [];
  constructor(private readonly config: unknown) {
    super('/nonexistent.sock', () => []);
    this.setStackLocks(UNLOCKED_FOR_TESTS);
  }
  async as(where: 'host' | 'verified' | 'unknown', stacks: string): Promise<this> {
    this.where = where;
    this.stacks = stacks;
    await this.checkOwnStacksMount(stacks, { inContainer: where !== 'host', selfId: null, hostname: 'self' });
    return this;
  }
  private where = 'host';
  private stacks = '';
  override async inspectContainer(): Promise<Awaited<ReturnType<DockerClient['inspectContainer']>>> {
    if (this.where === 'unknown') throw new Error('no such container: self');
    return { Id: 'self', Name: '/quietus', Mounts: [{ Source: this.stacks, Destination: this.stacks }] };
  }
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push(args);
    return { stdout: args.includes('config') ? JSON.stringify(this.config) : '', stderr: '' };
  }
}

/** A stack the updater can work on, with a recorded backup manager (create returns b1; restores are counted). */
function updaterFixture(tags: string[]) {
  const dir = tmpStacks();
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'nextcloud', 'services:\n  app:\n    image: nextcloud:30\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  const now = new Date().toISOString();
  db.upsertDiscoveredContainers([
    {
      id: 'c1', name: 'nextcloud', stackName: 'nextcloud', serviceName: 'app', image: 'nextcloud:30', currentTag: '30',
      state: 'running', health: 'healthy', exitCode: null, diagnosis: null, startedAt: now, composeFile: composePath,
      ports: [], mounts: [], envHints: {}, labels: {}, lastSeenAt: now,
    },
  ]);
  const stack = db.updateStack('nextcloud', { startupGraceSec: 1, tags })!;
  const restores: string[] = [];
  class RecordedBackups extends BackupManager {
    override async createBackup(): Promise<BackupRecord | null> {
      return { id: 'b1', stackName: 'nextcloud', driver: 'none', backend: 'zstd', fromTag: '30', location: '', sizeBytes: 0, createdAt: now, verified: true };
    }
    override async restoreBackup(_s: unknown, id: string): Promise<void> {
      restores.push(id);
    }
  }
  const make = (docker: UnlockedFakeDocker) => new StackUpdater(db, docker, new RecordedBackups(db, docker, path.join(dir, 'backups')), stacksDir);
  return { composePath, stack, restores, make };
}

describe('redeploy guard (R03b)', () => {
  it('the before/after comparison flags a changed bind source and ignores the image tag on an update', () => {
    const before = containerShape(inspect(), ['PATH=/usr/bin']);
    const moved = containerShape(inspect({ source: '/stacks/nextcloud/php-custom.ini' }), ['PATH=/usr/bin']);
    const drift = diffContainerConfig(before, moved, { ignoreImage: true });
    assert.equal(drift.length, 1);
    assert.match(drift[0]!, /- bind:\/opt\/stacks\/nextcloud\/php-custom\.ini.*\+ bind:\/stacks\/nextcloud\/php-custom\.ini/);

    // A new image (with one more env var of its own) on an update job: no drift.
    const updated = containerShape(inspect({ image: 'nextcloud:31', env: ['PATH=/usr/bin', 'NEW_IMG_VAR=1', 'PHP_MEMORY_LIMIT=1G'] }), [
      'PATH=/usr/bin',
      'NEW_IMG_VAR=1',
    ]);
    assert.deepEqual(diffContainerConfig(before, updated, { ignoreImage: true }), []);
    // ...nor one that adds an anonymous volume from a new VOLUME line.
    const withAnon = inspect({ image: 'nextcloud:31' });
    withAnon.Mounts!.push({ Type: 'volume', Name: 'a'.repeat(64), Destination: '/cache' });
    assert.deepEqual(diffContainerConfig(before, containerShape(withAnon, ['PATH=/usr/bin']), { ignoreImage: true }), []);
    assert.deepEqual(diffContainerConfig(before, updated, { ignoreImage: false }), ['image: nextcloud:30 -> nextcloud:31']);

    // A lost env var and a lost limit are drift.
    const lost = inspect({ env: ['PATH=/usr/bin'] });
    lost.HostConfig!.Memory = 0;
    assert.deepEqual(diffContainerConfig(before, containerShape(lost, ['PATH=/usr/bin']), { ignoreImage: true }), [
      'envNames: - PHP_MEMORY_LIMIT',
      `Memory: ${1 << 30} -> 0`,
    ]);

    // Lost privileged, cap_add, a device or the user is drift: exactly what a wrong compose file drops.
    const secure = inspect();
    secure.HostConfig = { ...secure.HostConfig, Privileged: true, CapAdd: ['NET_ADMIN'], Devices: [{ PathOnHost: '/dev/dri', PathInContainer: '/dev/dri' }] };
    secure.Config!.User = '1000:1000';
    assert.deepEqual(diffContainerConfig(containerShape(secure), containerShape(inspect()), { ignoreImage: true }), [
      'security: - cap_add:NET_ADMIN, - device:/dev/dri -> /dev/dri, - privileged, - user:1000:1000',
    ]);
  });

  it('an env name the compose file sets is not drift when the new (or old) image also sets it', () => {
    // User sets TZ in compose; the new image adds ENV TZ. Before: env [TZ], image []. After: env [TZ], image [TZ].
    const tzInspect = inspect({ env: ['TZ=Europe/Berlin'] });
    const noImageTz = containerShape(tzInspect, []);
    const imageTz = containerShape(tzInspect, ['TZ=UTC']);
    assert.deepEqual(diffContainerConfig(noImageTz, imageTz, { ignoreImage: true }), []);
    // And the reverse: the old image set TZ, the new one does not.
    assert.deepEqual(diffContainerConfig(imageTz, noImageTz, { ignoreImage: true }), []);
    // A compose-set name neither image brings is still compared.
    assert.deepEqual(diffContainerConfig(noImageTz, containerShape(inspect({ env: [] }), []), { ignoreImage: true }), ['envNames: - TZ']);
  });

  it('a 2-replica service is compared replica by replica, and a changed replica count is a named difference', () => {
    const one = containerShape(inspect(), ['PATH=/usr/bin']);
    const moved = containerShape(inspect({ source: '/stacks/nextcloud/php-custom.ini' }), ['PATH=/usr/bin']);
    const before = new Map([['1', one], ['2', one]]);
    // Replica 1 fine, replica 2 lost its bind source: only replica 2 is named.
    const drift = diffServiceShapes(before, new Map([['1', one], ['2', moved]]), { ignoreImage: true });
    assert.equal(drift.length, 1);
    assert.match(drift[0]!, /^replica 2: mounts: - bind:\/opt\/stacks/);
    assert.deepEqual(diffServiceShapes(before, new Map([['2', one], ['1', one]]), { ignoreImage: true }), []);
    // Scaled 2 -> 1: the count and the missing replica are named, not a silent pass on replica 1.
    assert.deepEqual(diffServiceShapes(before, new Map([['1', one]]), { ignoreImage: true }), [
      'replicas: 2 -> 1',
      'replica 2: gone after the recreate',
    ]);
    // Single replica: no prefix.
    assert.match(diffServiceShapes(new Map([['1', one]]), new Map([['1', moved]]), { ignoreImage: true })[0]!, /^mounts: /);
  });

  it('a bind source missing on the host is refused before up, with nothing but compose config executed', async () => {
    const stacks = tmpStacks();
    const dir = path.join(stacks, 'nextcloud');
    write(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    write(path.join(dir, 'present.ini'), 'x');
    const docker = await new RecordingDocker({
      services: {
        nextcloud: {
          volumes: [
            { type: 'bind', source: path.join(dir, 'present.ini'), target: '/a.ini' },
            { type: 'bind', source: path.join(dir, 'php-custom.ini'), target: '/usr/local/etc/php/conf.d/custom.ini' },
            { type: 'volume', source: 'html', target: '/var/www/html' },
          ],
        },
        other: { volumes: [{ type: 'bind', source: path.join(dir, 'also-missing'), target: '/x' }] },
      },
    }).as('host', stacks);
    const t = { stackName: 'nextcloud', stacksDir: stacks };
    for (const run of [() => docker.composeUp(t, 'nextcloud'), () => docker.composeUp(t), () => docker.composeCleanOrphans(t)]) {
      await assert.rejects(run(), (err: unknown) => err instanceof MissingBindSourceError && /php-custom\.ini/.test(err.message));
    }
    assert.ok(docker.calls.length > 0 && docker.calls.every((c) => c.includes('config') && !c.includes('up')), JSON.stringify(docker.calls));

    fs.writeFileSync(path.join(dir, 'php-custom.ini'), 'memory_limit=1G');
    await docker.composeUp(t, 'nextcloud');
    assert.deepEqual(docker.calls.at(-1)!.slice(-5), ['up', '-d', '--remove-orphans', '--no-deps', 'nextcloud']);
  });

  it('a symlink whose target only the host has is not missing; paths it cannot see are listed as not checked', async () => {
    const stacks = tmpStacks();
    const dir = path.join(stacks, 'app');
    write(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    fs.symlinkSync('/host-only/certs', path.join(dir, 'certs'));
    const config = {
      services: {
        app: {
          volumes: [
            { type: 'bind', source: path.join(dir, 'certs'), target: '/certs' },
            { type: 'bind', source: '/srv/media', target: '/media' },
            { type: 'bind', source: path.join(dir, 'gone.ini'), target: '/gone.ini' },
          ],
        },
      },
    };
    const t = { stackName: 'app', stacksDir: stacks };
    // Verified same-path mount: inside the stacks folder is judged (gone.ini refused, the symlink is not), outside is not.
    const verified = await new RecordingDocker(config).as('verified', stacks);
    await assert.rejects(verified.composeUp(t), (err: unknown) => err instanceof MissingBindSourceError && /gone\.ini/.test(err.message) && !/certs/.test(err.message));
    fs.writeFileSync(path.join(dir, 'gone.ini'), 'x');
    assert.match(await verified.composeUp(t), /^Bind sources not checked \(Quietus cannot see them as the host does\): app: \/srv\/media -> \/media\n/);
    // In a container it cannot identify: nothing is judged ("not checked"), never "all missing".
    fs.rmSync(path.join(dir, 'gone.ini'));
    const unknown = await new RecordingDocker(config).as('unknown', stacks);
    const out = await unknown.composeUp(t);
    assert.match(out, /not checked.*certs.*\/srv\/media.*gone\.ini/);
    assert.ok(unknown.calls.at(-1)!.includes('up'));
  });

  it('compose config output that is not JSON is refused without echoing it (it can hold interpolated secrets)', async () => {
    const stacks = tmpStacks();
    write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    class BadJson extends RecordingDocker {
      protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
        this.calls.push(args);
        return { stdout: 'DB_PASSWORD=hunter2 not json', stderr: '' };
      }
    }
    const docker = await new BadJson({}).as('host', stacks);
    await assert.rejects(docker.composeUp({ stackName: 'app', stacksDir: stacks }), (err: unknown) => {
      assert.ok(err instanceof Error && !/hunter2/.test(err.message), String(err));
      return /did not return JSON/.test(err.message);
    });
  });

  it('a working_dir label outside the stacks folder: each label file is mapped into the stack folder, none dropped', () => {
    const stacks = tmpStacks();
    const dir = path.join(stacks, 'miniflux');
    const base = write(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    const gpu = write(path.join(dir, 'docker-compose.gpu.yml'), 'services: {}\n');
    const labels = {
      'com.docker.compose.project': 'miniflux',
      'com.docker.compose.project.working_dir': '/stacks/miniflux',
      'com.docker.compose.project.config_files': '/stacks/miniflux/docker-compose.yml,/stacks/miniflux/docker-compose.gpu.yml',
    };
    assert.deepEqual(composeArgs({ stackName: 'miniflux', stacksDir: stacks, labels, composeFile: base }), [
      '-p', 'miniflux', '--project-directory', dir, '-f', base, '-f', gpu,
    ]);
    // The second file gone: refused by name, not silently dropped (`up --remove-orphans` would remove its services).
    fs.rmSync(gpu);
    assert.throws(() => composeArgs({ stackName: 'miniflux', stacksDir: stacks, labels }), /docker-compose\.gpu\.yml.*does not exist/);
  });

  it('an update whose recreate moves a bind source fails and rolls back, and the rollback is checked against before', async () => {
    const before: ServiceShapes = new Map([['1', containerShape(inspect())]]);
    const moved: ServiceShapes = new Map([['1', containerShape(inspect({ source: '/stacks/nextcloud/php-custom.ini', image: 'nextcloud:31' }))]]);
    for (const rollbackRestores of [true, false]) {
      const { composePath, stack, restores, make } = updaterFixture(['blue-green']);
      let ups = 0;
      const docker = new UnlockedFakeDocker({
        // R30: the updater reads the pulled tag before the pull; no such local image here.
        imageId: async () => null,
        composeConfigValidate: async () => ({ ok: true }),
        pullImage: async () => 'pulled',
        // before the update, after it, after the rollback
        serviceShape: async () => (ups === 0 ? before : ups === 1 || !rollbackRestores ? moved : before),
        composeUp: async () => {
          ups += 1;
          return 'up';
        },
        listContainers: async () => stack.containers,
      });
      const res = await make(docker).executeUpdate(stack, 'app', '31');
      assert.equal(res.ok, false);
      assert.match(res.message, /changed settings the update did not ask for: mounts: - bind:\/opt\/stacks/);
      assert.equal(ups, 2);
      assert.match(fs.readFileSync(composePath, 'utf8'), /image: nextcloud:30/);
      assert.deepEqual(restores, []); // blue-green: no backup
      // "Rolled back" only when the container matches its before-shape again.
      assert.equal(res.rolledBack, rollbackRestores);
      if (!rollbackRestores) assert.match(res.message, /rollback incomplete: .*image: nextcloud:30 -> nextcloud:31/);
    }
  });

  it('a failure before up ran (shape read, or a missing bind source) never restores the backup over the untouched container', async () => {
    const before: ServiceShapes = new Map([['1', containerShape(inspect())]]);
    const cases: Array<{ name: string; backupId: string | null; serviceShape: () => Promise<ServiceShapes>; composeUp: () => Promise<string> }> = [
      { name: 'shape read throws', backupId: null, serviceShape: async () => Promise.reject(new Error('socket hang up')), composeUp: async () => 'up' },
      { name: 'bind source missing', backupId: 'b1', serviceShape: async () => before, composeUp: async () => Promise.reject(new MissingBindSourceError('bind source missing: ./php.ini')) },
    ];
    for (const c of cases) {
      const { composePath, stack, restores, make } = updaterFixture([]);
      const docker = new UnlockedFakeDocker({
        // R30: the updater reads the pulled tag before the pull; no such local image here.
        imageId: async () => null,
        composeConfigValidate: async () => ({ ok: true }),
        pullImage: async () => 'pulled',
        serviceShape: c.serviceShape,
        composeUp: c.composeUp,
      });
      const res = await make(docker).executeUpdate(stack, 'app', '31');
      assert.equal(res.ok, false, c.name);
      assert.equal(res.backupId, c.backupId, c.name);
      assert.deepEqual(restores, [], `${c.name}: restoreBackup must not run`);
      assert.ok(docker.called().filter((m) => m === 'composeUp').length <= 1, `${c.name}: no rollback up`);
      assert.match(fs.readFileSync(composePath, 'utf8'), /image: nextcloud:30/, c.name);
    }
    // Control: a failure after up ran does restore it.
    const { stack, restores, make } = updaterFixture([]);
    let ups = 0;
    const docker = new UnlockedFakeDocker({
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => 'pulled',
      serviceShape: async () => before,
      composeUp: async () => {
        ups += 1;
        if (ups === 1) throw new Error('container exited 1');
        return 'up';
      },
    });
    await make(docker).executeUpdate(stack, 'app', '31');
    assert.deepEqual(restores, ['b1']);
  });

  it('a stale renamed container with the same replica number never stands in for the real replica, in either list order', () => {
    const real = { Id: 'r'.repeat(64), Names: ['/app-web-1'], Labels: { 'com.docker.compose.container-number': '1' } };
    const stale = { Id: 's'.repeat(64), Names: ['/0123456789ab_app-web-1'], Labels: { 'com.docker.compose.container-number': '1' } };
    const two = { Id: 't'.repeat(64), Names: ['/app-web-2'], Labels: { 'com.docker.compose.container-number': '2' } };
    for (const list of [[real, stale, two], [stale, real, two]]) {
      assert.deepEqual(replicaKeys(list, 'app', 'web'), [{ id: real.Id, key: '1' }, { id: two.Id, key: '2' }]);
    }
    // Compose v1 names (app_web_1) are Compose's own too; no number at all falls back to the id.
    const v1 = { Id: 'v'.repeat(64), Names: ['/app_web_1'], Labels: { 'com.docker.compose.container-number': '1' } };
    assert.deepEqual(replicaKeys([stale, v1], 'app', 'web'), [{ id: v1.Id, key: '1' }]);
    assert.deepEqual(replicaKeys([{ Id: 'x' }], 'app', 'web'), [{ id: 'x', key: 'x' }]);
  });
});
