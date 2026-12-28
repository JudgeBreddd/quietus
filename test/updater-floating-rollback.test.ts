import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { BackupManager } from '../src/server/backups.js';
import { createStackOnDisk } from '../src/server/compose.js';
import { ComposeNotStartedError } from '../src/server/compose-args.js';
import { QuietusDB } from '../src/server/db.js';
import type { EscalationPayload } from '../src/server/notify.js';
import { StackUpdater } from '../src/server/updater.js';
import type { BackupRecord, StackRecord } from '../src/shared/types.js';
import { resolveComposeImages, UnlockedFakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R30: a by-tag pull of a floating tag moves the local tag, so the rollback's `up` of the restored compose file
 * (still `repo:latest`) would start the image that just failed. The rollback must point the tag back at the image
 * it pointed at before the pull, then `up`.
 */
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
/** An image the owner pointed the tag at by hand; the service never ran it. */
const OTHER = `sha256:${'c'.repeat(64)}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;

interface RigOpts {
  /** `docker tag` fails. */
  tagFails?: boolean;
  /** The stack's tags (blue-green, shadow-dry-run). */
  stackTags?: string[];
  /** Where the local tag points before the update; null = no such local tag. Default: the image the service runs. */
  tagBefore?: string | null;
  /** The service's container before the update. Default running. */
  stateBefore?: 'running' | 'exited';
  /** The pull finds nothing new: the local tag stays where it was. */
  pullMovesNothing?: boolean;
  /** The first `up` is refused before it runs anything (the container is never touched). */
  upRefused?: boolean;
  /** A backup is taken and its restore fails. */
  restoreFails?: boolean;
  /** The read of the local tag before the pull fails with an error that is not "no such image". */
  tagUnreadable?: boolean;
}

/**
 * A host with one service whose update never gets healthy. Local tags behave as Docker's do: a pull by tag moves the
 * tag to the new image, a pull by digest moves none, `tag` points one at an image, and `up` runs whatever the compose
 * file's reference resolves to now. `events` is every pull, tag and up in order. With the `shadow-dry-run` tag the dry
 * run fails.
 */
function rig(t: TestContext, startTag: string, opts: RigOpts = {}) {
  const dir = tmpDir(t, 'quietus-r30-');
  const stacksDir = path.join(dir, 'stacks');
  const ref = `example/app:${startTag}`;
  const composePath = createStackOnDisk(stacksDir, 'floater', ['services:', '  app:', `    image: ${ref}`].join('\n'));
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ name: 'floater', serviceName: 'app', image: ref, currentTag: startTag, composeFile: composePath })]);
  const stack = db.updateStack('floater', { startupGraceSec: 1, tags: opts.stackTags ?? [] })!;

  const tags = new Map<string, string>(opts.tagBefore === null ? [] : [[ref, opts.tagBefore ?? OLD]]);
  let running = OLD;
  let state: string = opts.stateBefore ?? 'running';
  let ups = 0;
  const events: string[] = [];
  const docker = new UnlockedFakeDocker({
    composeConfigValidate: async () => ({ ok: true }),
    serviceShape: async () => new Map(),
    getContainerLogs: async () => '',
    composeStop: async () => 'stopped',
    composeProjectMembers: async () => [],
    inspectContainer: async () => ({ Id: 'c1', Name: 'floater', Image: running, State: { Status: state }, Config: { Image: ref } }),
    imageId: async (r) => {
      if (opts.tagUnreadable && !events.length) throw new Error('GET /images/json failed (500): daemon busy');
      return tags.get(r) ?? null;
    },
    pullImage: async (r) => {
      events.push(`pull ${r}`);
      if (!r.includes('@') && !opts.pullMovesNothing) tags.set(r, NEW);
      return 'pulled';
    },
    tagImage: async (id, r) => {
      events.push(`tag ${id} ${r}`);
      if (opts.tagFails) throw new Error('No such image');
      tags.set(r, id);
    },
    composeUp: async (target) => {
      if (opts.upRefused && ups++ === 0) throw new ComposeNotStartedError('refused before anything ran');
      const image = resolveComposeImages(target).app!;
      // A reference with a digest runs that image whatever the tag says; a plain one runs what the local tag points at.
      running = image.includes('@') ? NEW : (tags.get(image) ?? NEW);
      state = 'running';
      events.push(`up ${image}`);
      return 'up';
    },
    // Only the new image is unhealthy.
    listContainers: async () => [{ ...stack.containers[0]!, ...(running === NEW ? { state: 'exited' as const, health: 'unhealthy' as const, exitCode: 1 } : {}) }],
  });
  class Backups extends BackupManager {
    override async createBackup(s: StackRecord): Promise<BackupRecord | null> {
      if (!opts.restoreFails) return null;
      const b: BackupRecord = { id: 'bk000001', stackName: s.name, driver: 'postgres', backend: 'zstd', fromTag: startTag, location: '', sizeBytes: 1, createdAt: '', verified: true };
      db.addBackup(b);
      return b;
    }
    override async restoreBackup(): Promise<void> {
      throw new Error('Database restore failed (exit 3)');
    }
  }
  const updater = new StackUpdater(db, docker, new Backups(db, docker, path.join(dir, 'backups')), stacksDir, async () => ({ ok: false, summary: 'the dry run did not get healthy', logs: '' }));
  const escalations: EscalationPayload[] = [];
  Object.assign(updater, { escalate: async (p: EscalationPayload) => void escalations.push(p) });
  return { stack, updater, events, db, ref, escalations, running: () => running, tag: () => tags.get(ref) ?? null };
}

describe('R30: the rollback of a by-tag pull runs the image the service had before', () => {
  it('a failed by-tag update of a floating tag: the old image id is tagged back before the rollback up', async (t) => {
    const r = rig(t, 'latest');

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.ok, false);
    assert.deepEqual(r.events, [`pull ${r.ref}`, `up ${r.ref}`, `tag ${OLD} ${r.ref}`, `up ${r.ref}`]);
  });

  it('a failed by-tag update of a floating tag: the container runs the image id it ran before the update', async (t) => {
    const r = rig(t, 'latest');

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(r.running(), OLD);
    assert.equal(res.rolledBack, true);
  });

  it('a failed digest update: the tag never moved, so nothing is re-tagged', async (t) => {
    const r = rig(t, 'latest');

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest', DIGEST);

    assert.equal(res.ok, false);
    assert.deepEqual(r.events, [`pull example/app@${DIGEST}`, `up ${r.ref}@${DIGEST}`, `up ${r.ref}`]);
    assert.equal(r.running(), OLD);
  });

  it('a failed version bump: the old tag still points at the old image, so nothing is re-tagged', async (t) => {
    const r = rig(t, '1.0.0');

    const res = await r.updater.executeUpdate(r.stack, 'app', '2.0.0');

    assert.equal(res.ok, false);
    assert.deepEqual(r.events, ['pull example/app:2.0.0', 'up example/app:2.0.0', `up ${r.ref}`]);
    assert.equal(r.running(), OLD);
  });

  it('a re-tag that fails: the update is not reported as rolled back, and the work log says which image to put back', async (t) => {
    const r = rig(t, 'latest', { tagFails: true });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, false);
    const row = r.db.listWorkLogs(20).find((l) => l.outcome === 'rollback-failed' && /did NOT restore everything/.test(l.summary));
    assert.match(row?.details ?? '', new RegExp(`docker tag ${OLD} ${r.ref}`));
  });

  it('blue/green (no backup): the old image id is tagged back before the rollback up, and runs again', async (t) => {
    const r = rig(t, 'latest', { stackTags: ['blue-green'] });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, true);
    assert.deepEqual(r.events, [`pull ${r.ref}`, `up ${r.ref}`, `tag ${OLD} ${r.ref}`, `up ${r.ref}`]);
    assert.equal(r.running(), OLD);
  });
});

describe('R30 review: the tag goes back to where it was before the pull, and the log says only what happened', () => {
  it('P2-1: a shadow dry-run that fails after its pull points the tag back', async (t) => {
    const r = rig(t, 'latest', { stackTags: ['shadow-dry-run'] });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.ok, false);
    assert.deepEqual(r.events, [`pull ${r.ref}`, `tag ${OLD} ${r.ref}`]);
    assert.equal(r.tag(), OLD);
  });

  it('P2-1: a shadow dry-run that fails and a re-tag that fails: not reported as rolled back, the command is in the message', async (t) => {
    const r = rig(t, 'latest', { stackTags: ['shadow-dry-run'], tagFails: true });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, false);
    assert.match(res.message, new RegExp(`docker tag ${OLD} ${r.ref}`));
  });

  it('P2-2: a service that was not running before the update: the tag still goes back to its image from before the pull', async (t) => {
    const r = rig(t, 'latest', { stateBefore: 'exited' });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.deepEqual(r.events, [`pull ${r.ref}`, `up ${r.ref}`, `tag ${OLD} ${r.ref}`, `up ${r.ref}`]);
    assert.equal(r.running(), OLD);
  });

  it('P3-1: the container was never touched and the re-tag fails: not rolled back, and no rolled-back row', async (t) => {
    const r = rig(t, 'latest', { upRefused: true, tagFails: true });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, false);
    assert.match(res.message, new RegExp(`docker tag ${OLD} ${r.ref}`));
    assert.deepEqual(r.db.listWorkLogs(20).filter((l) => l.outcome === 'rolled-back'), []);
  });

  it('the container was never touched and the re-tag works: rolled back, the tag points at the old image', async (t) => {
    const r = rig(t, 'latest', { upRefused: true });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, true);
    assert.equal(r.tag(), OLD);
  });

  it('P3-2: a rollback whose restore fails and whose re-tag fails: the rollback-failed row and the alert both say so', async (t) => {
    const r = rig(t, 'latest', { restoreFails: true, tagFails: true });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    const row = r.db.listWorkLogs(20).find((l) => l.outcome === 'rollback-failed');
    assert.match(row?.details ?? '', new RegExp(`docker tag ${OLD} ${r.ref}`));
    assert.equal(r.escalations.length, 1);
    assert.match(r.escalations[0]!.workLogDetails ?? '', new RegExp(`docker tag ${OLD} ${r.ref}`));
  });

  it('P3-3: a tag the owner had pointed elsewhere goes back there, not to the image the service ran', async (t) => {
    const r = rig(t, 'latest', { tagBefore: OTHER });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.deepEqual(r.events, [`pull ${r.ref}`, `up ${r.ref}`, `tag ${OTHER} ${r.ref}`, `up ${r.ref}`]);
  });

  it('P3-3: a tag the owner had pointed elsewhere and the pull did not move is left alone', async (t) => {
    const r = rig(t, 'latest', { tagBefore: OTHER, pullMovesNothing: true });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.deepEqual(r.events.filter((e) => e.startsWith('tag ')), []);
    assert.equal(r.tag(), OTHER);
  });

  it('P3-3: the note names the image the tag pointed at before the pull and the one the pull moved it to', async (t) => {
    const r = rig(t, 'latest');

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    const row = r.db.listWorkLogs(20).find((l) => l.outcome === 'rolled-back');
    assert.match(row?.details ?? '', new RegExp(`The pull moved the local tag ${r.ref} from ${OLD.slice(0, 19)} to ${NEW.slice(0, 19)}`));
  });

  it('a floating tag that did not exist locally before the pull is pointed at the image the service ran', async (t) => {
    const r = rig(t, 'latest', { tagBefore: null });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.deepEqual(r.events, [`pull ${r.ref}`, `up ${r.ref}`, `tag ${OLD} ${r.ref}`, `up ${r.ref}`]);
    assert.equal(r.running(), OLD);
  });

  it('a tag that could not be read before the pull is not re-tagged (it may be one the owner moved by hand)', async (t) => {
    const r = rig(t, 'latest', { tagBefore: OTHER, tagUnreadable: true });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.deepEqual(r.events.filter((e) => e.startsWith('tag ')), []);
  });

  it('a tag that could not be read before the pull: the work log says so and gives the command to run by hand', async (t) => {
    const r = rig(t, 'latest', { tagBefore: OTHER, tagUnreadable: true });

    await r.updater.executeUpdate(r.stack, 'app', 'latest');

    const details = r.db.listWorkLogs(20).map((l) => l.details ?? '').join('\n');
    assert.match(details, new RegExp(`the local tag ${r.ref} could not be read before the pull \\(.*daemon busy\\)`));
    assert.match(details, new RegExp(`docker tag <image ID> ${r.ref}`));
  });

  it('a tag that could not be read before the pull: the update is not reported as rolled back', async (t) => {
    const r = rig(t, 'latest', { tagBefore: OTHER, tagUnreadable: true });

    const res = await r.updater.executeUpdate(r.stack, 'app', 'latest');

    assert.equal(res.rolledBack, false);
    assert.deepEqual(r.db.listWorkLogs(20).filter((l) => l.outcome === 'rolled-back'), []);
    assert.equal(r.db.listWorkLogs(20).filter((l) => /did NOT restore everything/.test(l.summary)).length, 1);
  });
});
