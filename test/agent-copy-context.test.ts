import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { MountStep } from '../src/server/rehearsal/mounts.js';
import { bindLayout, copyFiles, copyTargets, HelperFailed } from '../src/server/rehearsal/recipe-copy.js';
import type { CopySession } from '../src/server/rehearsal/runner.js';
import { harness, NEW, OLD } from './helpers/runner-harness.js';
import { tmpDir } from './helpers/tmp.js';

// p14: the real agent knew Garage's fix and could not find the file. What it is told about the copy's mounts must
// say the same thing edit-config-line enforces (copyTargets), so "editable" here is never a promise the step breaks.
describe('p14 A: the bind mounts of a copy, as the agent is told them', () => {
  it('each bind is container path <- stack-relative source, editable by the rule edit-config-line enforces', async (t) => {
    const root = tmpDir(t, 'quietus-p14-');
    const stack = path.join(root, 'stacks', 'bigcapital');
    mkdirSync(path.join(stack, 'src/docker/garage'), { recursive: true });
    mkdirSync(path.join(stack, 'data/meta'), { recursive: true });
    mkdirSync(path.join(stack, 'mysql'), { recursive: true });
    mkdirSync(path.join(stack, 'big'), { recursive: true });
    mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    writeFileSync(path.join(stack, 'src/docker/garage/garage.toml'), 'replication_mode = "none"\n');
    writeFileSync(path.join(stack, 'data/meta/a.conf'), 'a = 1\n');
    writeFileSync(path.join(root, 'elsewhere/out.conf'), 'x\n');
    symlinkSync(path.join(root, 'elsewhere/out.conf'), path.join(stack, 'leak.conf'));
    const m = (svc: string, target: string, hostPath: string, isFile: boolean, type: 'bind' | 'volume' = 'bind') => ({ svc, target, type, hostPath, isFile });
    const mounts = [
      m('garage', '/etc/garage.toml', path.join(stack, 'src/docker/garage/garage.toml'), true),
      m('garage', '/var/lib/garage', path.join(stack, 'data'), false),
      m('garage', '/big', path.join(stack, 'big'), false),
      m('mysql', '/var/lib/mysql', path.join(stack, 'mysql'), false),
      m('garage', '/media', path.join(root, 'elsewhere'), false),
      m('garage', '/leak.conf', path.join(stack, 'leak.conf'), true),
      m('redis', '/data', '/var/lib/docker/volumes/x/_data', false, 'volume'),
    ];
    const steps: MountStep[] = [
      { kind: 'copy', svc: 'garage', target: '/etc/garage.toml', from: path.join(stack, 'src/docker/garage/garage.toml'), to: path.join(root, 'scratch/1'), isFile: true },
      { kind: 'copy', svc: 'garage', target: '/var/lib/garage', from: path.join(stack, 'data'), to: path.join(root, 'scratch/2'), isFile: false },
      { kind: 'overlay', svc: 'garage', target: '/big', volume: 'qreh-x-big', lower: path.join(stack, 'big'), upper: 'u', work: 'w' },
      { kind: 'dump', svc: 'mysql', engine: 'mysql', dir: 'd', file: 'f', loadScript: 'l' },
      { kind: 'copy', svc: 'garage', target: '/media', from: path.join(root, 'elsewhere'), to: path.join(root, 'scratch/3'), isFile: false },
      { kind: 'copy', svc: 'garage', target: '/leak.conf', from: path.join(stack, 'leak.conf'), to: path.join(root, 'scratch/4'), isFile: true },
    ];
    const got = bindLayout(stack, mounts, steps);
    assert.deepEqual(got, {
      garage: [
        { target: '/etc/garage.toml', source: 'src/docker/garage/garage.toml', kind: 'file', editable: true },
        { target: '/var/lib/garage', source: 'data', kind: 'folder', editable: true },
        { target: '/big', source: 'big', kind: 'folder', editable: true },
        // Outside the stack folder: no path is given (edit-config-line names stack files only), never editable.
        { target: '/media', source: null, kind: 'folder', editable: false },
        // A symlink out of the stack folder: the jail refuses it, so it is not offered.
        { target: '/leak.conf', source: 'leak.conf', kind: 'file', editable: false },
      ],
      // A database folder is dumped, not copied: nothing to edit there.
      mysql: [{ target: '/var/lib/mysql', source: 'mysql', kind: 'folder', editable: false }],
    });
    // The same rule as the step: every source marked editable resolves in copyTargets, and a file under an editable
    // folder does too.
    assert.equal(copyTargets(stack, 'src/docker/garage/garage.toml', steps).length, 1);
    assert.equal(copyTargets(stack, 'data/meta/a.conf', steps).length, 1);
    assert.throws(() => copyTargets(stack, 'leak.conf', steps), /outside the stack folder/);
    // Review P3-5: a failed helper is its own kind of error (the agent API answers a fixed reason for it); a
    // refusal by the rule above keeps its plain message.
    writeFileSync(path.join(stack, 'compose.yml'), 'services: {}\n');
    const files = copyFiles({ run: async () => { throw new Error('Command failed: docker run -v /host/path:/d:ro img'); }, id: 'a', image: 'img', owner: 'me', stackDir: stack, steps, staging: path.join(root, 'staging') });
    await assert.rejects(async () => files.readFile('src/docker/garage/garage.toml'), (e: Error) => e instanceof HelperFailed && /docker run/.test(e.message));
    await assert.rejects(async () => files.readFile('compose.yml'), (e: Error) => !(e instanceof HelperFailed) && /in no copied mount/.test(e.message));
  });
});

describe('p14 A, B, C: what the runner gives an agent session about its copy', () => {
  it('the update is the rehearsal\'s own service with its old and new registry digests; the layout names every service', async () => {
    const h = await harness();
    const got: { update?: CopySession['update']; layout?: ReturnType<CopySession['layout']> } = {};
    const { done } = h.runner.start({ stack: 's1', service: 'app', newDigest: NEW, session: async (copy) => {
      got.update = copy.update;
      got.layout = copy.layout();
    } });
    const rep = await done;
    assert.deepEqual(got.update, { service: 'app', oldDigest: `app@${OLD}`, newDigest: `app@${NEW}` }, rep.log.join('\n'));
    assert.deepEqual(got.layout, [{ service: 'app', image: `app@${OLD}`, mounts: [] }]);
  });

  it('with no new digest the update says so (null), never the old digest dressed as a candidate', async () => {
    const h = await harness();
    const got: { update?: CopySession['update'] } = {};
    await h.runner.start({ stack: 's1', service: 'app', session: async (copy) => void (got.update = copy.update) }).done;
    assert.deepEqual(got.update, { service: 'app', oldDigest: `app@${OLD}`, newDigest: null });
  });

  it('readFile reads through the stack-file jail and only what a copied mount holds', async () => {
    const h = await harness();
    const got: { out?: string; no?: string } = {};
    await h.runner.start({ stack: 's1', service: 'app', session: async (copy) => {
      got.out = await copy.readFile('../s2/secret.env').then(() => 'read', (e: Error) => e.message);
      got.no = await copy.readFile('compose.yml').then(() => 'read', (e: Error) => e.message);
    } }).done;
    assert.match(got.out ?? '', /inside the stack folder/);
    assert.match(got.no ?? '', /in no copied mount/);
    assert.ok(!h.calls.some((c) => c.join(' ').includes('secret.env')), 'a refused read reached Docker');
  });
});

// Review P1-1: the pass rule drops an address only when it is inside the copy's own subnets; the runner is what
// knows them (it allocates them for the copy definition), so this runs a whole rehearsal through it.
describe('review P1-1: the runner gives the pass rule the copy\'s own subnets', () => {
  const candidateUp = (calls: string[][]): boolean => calls.some((c) => c.includes('up') && c.some((x) => x.endsWith('candidate.json')));
  it('an old error whose copy address changed is not new; the same error now on loopback is', async () => {
    const moved = await harness({}, (_c, calls) => `Error: connect ECONNREFUSED ${candidateUp(calls) ? '10.213.0.6' : '10.213.0.5'}:3306`);
    const rep = await moved.runner.start({ stack: 's1', service: 'app', newDigest: NEW }).done;
    assert.ok(moved.calls.some((c) => c.some((x) => x.endsWith('candidate.json'))), rep.log.join('\n'));
    assert.doesNotMatch(rep.reasons.join('\n'), /new error/, rep.reasons.join('\n'));
    const loop = await harness({}, (_c, calls) => `Error: connect ECONNREFUSED ${candidateUp(calls) ? '127.0.0.1' : '10.213.0.5'}:3306`);
    const bad = await loop.runner.start({ stack: 's1', service: 'app', newDigest: NEW }).done;
    assert.equal(bad.result, 'failed');
    assert.match(bad.reasons.join('\n'), /new error: Error: connect ECONNREFUSED 127\.0\.0\.1:/);
    // Another pool: an address of the default pool is then an outside address and stays.
    const other = await harness({ rehearsalSubnetPool: '10.99.0.0/16' }, (_c, calls) => `Error: connect ECONNREFUSED ${candidateUp(calls) ? '10.213.0.6' : '10.213.0.5'}:3306`);
    assert.match((await other.runner.start({ stack: 's1', service: 'app', newDigest: NEW }).done).reasons.join('\n'), /new error/);
  });
});
