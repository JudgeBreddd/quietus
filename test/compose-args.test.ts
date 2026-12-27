import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkStacksMount, composeArgs, containerIdFromMountinfo, isInsideDir, StacksMountMismatchError } from '../src/server/compose-args.js';
import { DockerClient, UNLOCKED_FOR_TESTS } from '../src/server/docker.js';

function tmpStacks(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qt-stacks-'));
}

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A DockerClient that records every docker command instead of running it. */
class RecordingDocker extends DockerClient {
  calls: string[][] = [];
  inspects = 0;
  /** inspectContainer throws this many times before it answers. */
  failInspects = 0;
  constructor(private readonly self: { Mounts: Array<{ Source: string; Destination: string }>; Id?: string; Hostname?: string }) {
    super('/nonexistent.sock', () => []);
    this.setStackLocks(UNLOCKED_FOR_TESTS);
  }
  protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push(args);
    return { stdout: '{"services":{}}', stderr: '' };
  }
  override async inspectContainer(): Promise<Awaited<ReturnType<DockerClient['inspectContainer']>>> {
    this.inspects += 1;
    if (this.failInspects > 0) {
      this.failInspects -= 1;
      throw new Error('connect ECONNREFUSED /var/run/docker.sock');
    }
    return { Id: this.self.Id ?? 'self', Name: '/quietus', Mounts: this.self.Mounts, ...(this.self.Hostname ? { Config: { Hostname: this.self.Hostname } } : {}) };
  }
}

describe('composeArgs (R03)', () => {
  it('a stack with two config files and a custom project name gives -p, --project-directory and both -f in order', () => {
    const stacks = tmpStacks();
    const dir = path.join(stacks, 'app');
    const base = write(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    const extra = write(path.join(dir, 'docker-compose.prod.yml'), 'services: {}\n');
    const args = composeArgs({
      stackName: 'app',
      stacksDir: stacks,
      labels: {
        'com.docker.compose.project': 'custom-proj',
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.project.config_files': `${base},${extra}`,
      },
    });
    assert.deepEqual(args, ['-p', 'custom-proj', '--project-directory', dir, '-f', base, '-f', extra]);
  });

  it('with no labels: the stack folder, its base file, then its override file; project from the name: key', () => {
    const stacks = tmpStacks();
    const dir = path.join(stacks, 'Web App');
    const base = write(path.join(dir, 'compose.yaml'), 'name: my-web\nservices: {}\n');
    const over = write(path.join(dir, 'compose.override.yaml'), 'services: {}\n');
    assert.deepEqual(composeArgs({ stackName: 'Web App', stacksDir: stacks }), [
      '-p', 'my-web', '--project-directory', dir, '-f', base, '-f', over,
    ]);
    fs.writeFileSync(base, 'services: {}\n');
    assert.equal(composeArgs({ stackName: 'Web App', stacksDir: stacks })[1], 'webapp');
  });

  it('a `<stacks>-evil` working_dir is not trusted, a `<stacks>/../x` label file is refused, `..foo` is inside', () => {
    const stacks = tmpStacks();
    const base = write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const evilDir = path.join(`${stacks}-evil`, 'app');
    write(path.join(evilDir, 'docker-compose.yml'), 'services: {}\n');
    const evil = composeArgs({
      stackName: 'app',
      stacksDir: stacks,
      labels: {
        'com.docker.compose.project': 'app',
        'com.docker.compose.project.working_dir': evilDir,
        'com.docker.compose.project.config_files': path.join(evilDir, 'docker-compose.yml'),
      },
    });
    assert.deepEqual(evil, ['-p', 'app', '--project-directory', path.join(stacks, 'app'), '-f', base]);
    assert.ok(!evil.join(' ').includes('-evil'));
    assert.throws(
      () =>
        composeArgs({
          stackName: 'app',
          stacksDir: stacks,
          labels: {
            'com.docker.compose.project': 'app',
            'com.docker.compose.project.working_dir': path.join(stacks, 'app'),
            'com.docker.compose.project.config_files': `${stacks}/../x/docker-compose.yml`,
          },
        }),
      /outside its folder/,
    );
    assert.equal(isInsideDir(stacks, path.join(stacks, '..foo', 'docker-compose.yml')), true);
    assert.equal(isInsideDir(stacks, `${stacks}-evil/app`), false);
    assert.equal(isInsideDir(stacks, path.join(stacks, '..', 'x')), false);
  });
});

describe('stacks mount check (R03, D1 a)', () => {
  it('finds its own container id in /proc/self/mountinfo', () => {
    const id = 'a'.repeat(64);
    const line = `612 590 8:2 /var/lib/docker/containers/${id}/hostname /etc/hostname rw,relatime - ext4 /dev/sda2 rw`;
    assert.equal(containerIdFromMountinfo(`1 2 3 / / rw - overlay overlay rw\n${line}\n`), id);
    assert.equal(containerIdFromMountinfo('1 2 3 / / rw - ext4 /dev/sda2 rw\n'), null);
  });

  it('one failed self-inspect at boot is not cached: the next compose call checks again and runs', async () => {
    const stacks = tmpStacks();
    write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const docker = new RecordingDocker({ Mounts: [{ Source: stacks, Destination: stacks }] });
    docker.failInspects = 1;
    const res = await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: 'b'.repeat(64), hostname: 'h' });
    assert.equal(res.ok, false);
    await docker.composeDown({ stackName: 'app', stacksDir: stacks });
    assert.equal(docker.inspects, 2);
    assert.equal(docker.calls.length, 1);
    // Verified now: no more inspects.
    await docker.composeDown({ stackName: 'app', stacksDir: stacks });
    assert.equal(docker.inspects, 2);
  });

  it('a container it cannot identify (no id in mountinfo, hostname not found) warns and runs compose, never refuses', async () => {
    const stacks = tmpStacks();
    write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const docker = new RecordingDocker({ Mounts: [] });
    docker.failInspects = 99;
    const res = await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: null, hostname: 'some-host' });
    assert.equal(res.ok, true);
    assert.match(res.ok ? (res.warning ?? '') : '', /not checked/);
    await docker.composeDown({ stackName: 'app', stacksDir: stacks });
    assert.equal(docker.calls.length, 1);
  });

  it('by hostname, a namesake container (another container named like the custom hostname) is not judged: warns, never refuses', async () => {
    const stacks = tmpStacks();
    write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const namesake = new RecordingDocker({ Mounts: [{ Source: '/elsewhere', Destination: '/data' }], Id: 'f'.repeat(64), Hostname: 'f'.repeat(12) });
    const res = await namesake.checkOwnStacksMount(stacks, { inContainer: true, selfId: null, hostname: 'quietus' });
    assert.equal(res.ok, true);
    assert.match(res.ok ? (res.warning ?? '') : '', /is not this one/);
    await namesake.composeDown({ stackName: 'app', stacksDir: stacks });
    assert.equal(namesake.calls.length, 1);
    // The same mismatch on a container whose own hostname is "quietus" is Quietus: refused as before.
    const itself = new RecordingDocker({ Mounts: [{ Source: '/elsewhere', Destination: stacks }], Id: 'f'.repeat(64), Hostname: 'quietus' });
    assert.equal((await itself.checkOwnStacksMount(stacks, { inContainer: true, selfId: null, hostname: 'quietus' })).ok, false);
  });

  it('same-path mount is ok; not in a container is ok; a translated mount names the fix', () => {
    assert.deepEqual(checkStacksMount({ Mounts: [{ Source: '/opt/stacks', Destination: '/opt/stacks' }] }, '/opt/stacks'), { ok: true });
    assert.deepEqual(checkStacksMount(null, '/stacks'), { ok: true });
    const bad = checkStacksMount({ Mounts: [{ Source: '/opt/stacks', Destination: '/stacks' }] }, '/stacks');
    assert.equal(bad.ok, false);
    assert.match(bad.ok ? '' : bad.message, /- \/opt\/stacks:\/opt\/stacks/);
    const missing = checkStacksMount({ Mounts: [{ Source: '/srv/data', Destination: '/data' }] }, '/stacks');
    assert.equal(missing.ok, false);
  });

  it('a mismatched mount makes every compose lifecycle call refuse, with nothing executed', async () => {
    const stacks = tmpStacks();
    write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const docker = new RecordingDocker({ Mounts: [{ Source: '/opt/stacks', Destination: stacks }] });
    const res = await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: 'self', hostname: 'h' });
    assert.equal(res.ok, false);
    const t = { stackName: 'app', stacksDir: stacks };
    const calls: Array<() => Promise<unknown>> = [
      () => docker.composeUp(t),
      () => docker.composeUp(t, 'web'),
      () => docker.composeDown(t),
      () => docker.composePull(t),
      () => docker.composeRestart(t),
      () => docker.composeStop(t),
      () => docker.composePurge(t, { removeVolumes: true, removeImages: false }),
      () => docker.composeCleanOrphans(t),
    ];
    for (const call of calls) {
      await assert.rejects(call(), (err: unknown) => err instanceof StacksMountMismatchError && /\/opt\/stacks:\/opt\/stacks/.test(err.message));
    }
    const valid = await docker.composeConfigValidate(t);
    assert.equal(valid.ok, false);
    assert.deepEqual(docker.calls, []);
    assert.equal(docker.inspects, 1); // a real mismatch is cached, not re-inspected
  });

  it('a same-path mount lets compose run with the stack args', async () => {
    const stacks = tmpStacks();
    const file = write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const docker = new RecordingDocker({ Mounts: [{ Source: stacks, Destination: stacks }] });
    assert.deepEqual(await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: 'self', hostname: 'h' }), { ok: true });
    await docker.composeDown({ stackName: 'app', stacksDir: stacks });
    assert.deepEqual(docker.calls, [
      ['compose', '-p', 'app', '--project-directory', path.join(stacks, 'app'), '-f', file, 'down', '--remove-orphans'],
    ]);
  });

  it('R05 P3: the tag-edit image check activates every profile, so a profiled service sharing the variable is seen', async () => {
    const stacks = tmpStacks();
    const file = write(path.join(stacks, 'app', 'docker-compose.yml'), 'services: {}\n');
    const docker = new RecordingDocker({ Mounts: [{ Source: stacks, Destination: stacks }] });
    await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: 'self', hostname: 'h' });
    await docker.composeServiceImages({ stackName: 'app', stacksDir: stacks });
    assert.deepEqual(
      docker.calls.filter((c) => c.includes('config')),
      [['compose', '-p', 'app', '--project-directory', path.join(stacks, 'app'), '-f', file, '--profile', '*', 'config', '--format', 'json']],
    );
  });

  it("R05 FIX P3: when config under --profile '*' fails, it runs again without the flag, and refuses only if a service has profiles", async () => {
    class NoStarProfile extends RecordingDocker {
      protected override async runDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
        this.calls.push(args);
        if (args.includes('--profile')) throw new Error("invalid profile '*'");
        return { stdout: '{"services":{"web":{"image":"example/web:1"}}}', stderr: '' };
      }
    }
    const settle = (p: Promise<Record<string, string>>) => p.then((res) => ({ res, err: null }), (err: unknown) => ({ res: null, err: err instanceof Error ? err.message : String(err) }));
    const stacks = tmpStacks();
    write(path.join(stacks, 'plain', 'docker-compose.yml'), 'services:\n  web:\n    image: example/web:1\n');
    write(path.join(stacks, 'prof', 'docker-compose.yml'), 'services:\n  web:\n    image: example/web:1\n  debug:\n    image: example/web:1\n    profiles: [debug]\n');
    const docker = new NoStarProfile({ Mounts: [{ Source: stacks, Destination: stacks }] });
    await docker.checkOwnStacksMount(stacks, { inContainer: true, selfId: 'self', hostname: 'h' });

    const plain = await settle(docker.composeServiceImages({ stackName: 'plain', stacksDir: stacks }));
    assert.deepEqual(plain, { res: { web: 'example/web:1' }, err: null });
    assert.deepEqual(docker.calls.filter((c) => c.includes('config')).map((c) => c.includes('--profile')), [true, false]);

    const prof = await settle(docker.composeServiceImages({ stackName: 'prof', stacksDir: stacks }));
    assert.equal(prof.res, null);
    assert.match(prof.err ?? '', /invalid profile.*debug sit behind a profile/);
  });
});
