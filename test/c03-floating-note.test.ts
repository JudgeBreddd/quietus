import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as utils from '../src/client/lib/utils.js';
import * as registry from '../src/server/registry.js';
import type { ContainerRecord, StackRecord } from '../src/shared/types.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { stacksViewSource } from './helpers/stacks-view-source.js';

/**
 * C03 (review-fix-plan C03 item 4, gate 13 test 6): the container row of a floating-tag service shows the floating
 * note; a versioned one does not. The flag comes from the server, from the same decision the registry check uses
 * (isFloatingTag with the floatingTags setting; a floating tag with a digest still floats, a bare digest or a version is the operator's pin): the client has no copy
 * of the rule.
 */
const NOTE =
  'Floating tag. Quietus pins it to an exact image so updates are deliberate and can be undone. It cannot tell a minor update from a major one here, so every new image is treated as unclassified.';

async function stacksWith(t: Parameters<typeof protectedRig>[0], images: Record<string, string>, floatingTags?: string[]) {
  const r = await protectedRig(t);
  if (floatingTags) r.db.updateSettings({ floatingTags });
  r.db.upsertDiscoveredContainers(
    Object.entries(images).map(([name, image]) =>
      makeContainer({ name, stackName: 'plain', serviceName: name, image, currentTag: /:([^:@/]+)(@|$)/.exec(image)?.[1] ?? 'latest', composeFile: r.plainPath }),
    ),
  );
  const res = await r.ui('GET', '/api/stacks');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { stacks: StackRecord[] };
  const ctn = (name: string) => body.stacks.find((s) => s.name === 'plain')?.containers.find((c) => c.name === name) as (ContainerRecord & { floating?: boolean }) | undefined;
  return { r, ctn };
}

describe('C03 note: the stack payload says which containers run a floating tag', () => {
  it('latest floats, 1.36 does not; latest@digest (the pin Quietus writes) floats, repo@digest and 1.36@digest do not', async (t) => {
    const { ctn } = await stacksWith(t, {
      'f-latest': 'busybox:latest',
      'f-none': 'busybox',
      'f-ver': 'busybox:1.36',
      'f-pin': `busybox:latest@sha256:${'3'.repeat(64)}`,
      'f-dig': `busybox@sha256:${'3'.repeat(64)}`,
      'f-verdig': `busybox:1.36@sha256:${'3'.repeat(64)}`,
    });
    assert.equal(ctn('f-latest')?.floating, true);
    assert.equal(ctn('f-none')?.floating, true);
    assert.equal(ctn('f-ver')?.floating, false);
    assert.equal(ctn('f-pin')?.floating, true);
    assert.equal(ctn('f-dig')?.floating, false);
    assert.equal(ctn('f-verdig')?.floating, false);
  });

  it('the floatingTags setting decides: a listed version-looking tag floats', async (t) => {
    const { ctn } = await stacksWith(t, { 'f-prod': 'busybox:prod1', 'f-ver': 'busybox:1.36' }, ['prod1']);
    assert.equal(ctn('f-prod')?.floating, true);
    assert.equal(ctn('f-ver')?.floating, false);
  });

  it('the payload and the registry check use one decision', async () => {
    const floats = (registry as Record<string, unknown>).imageFloats as ((image: string, list?: readonly string[]) => boolean) | undefined;
    assert.ok(floats, 'registry.ts exports no imageFloats');
    const deps = { floatingTags: ['latest'], repoDigests: async () => [], remoteDigest: async () => ({ error: 'x' }) };
    for (const image of ['busybox:latest', 'busybox', 'busybox:1.36', 'busybox:15-alpine', `busybox:latest@sha256:${'3'.repeat(64)}`, `busybox@sha256:${'3'.repeat(64)}`, `busybox:1.36@sha256:${'3'.repeat(64)}`]) {
      const c = makeContainer({ name: 'x', stackName: 's', serviceName: 'x', image, currentTag: 'latest', composeFile: null });
      const state = (await registry.checkContainerFloating(c, deps)).state;
      assert.equal(floats(image, ['latest']), state !== 'pinned', image);
    }
  });
});

describe('C03 note: the client shows it on a floating container only', () => {
  it('floatingNote gives the note for floating: true and nothing otherwise', () => {
    const fn = (utils as Record<string, unknown>).floatingNote as ((c: { floating?: boolean }) => string | null) | undefined;
    assert.ok(fn, 'client/lib/utils.ts exports no floatingNote');
    assert.equal(fn({ floating: true }), NOTE);
    assert.equal(fn({ floating: false }), null);
    assert.equal(fn({}), null);
  });

  it('the container row renders it, and the client has no copy of the floating rule', () => {
    const view = stacksViewSource();
    assert.match(view, /data-testid="floating-note"/);
    assert.match(view, /floatingNote\(c\)/);
    const dir = path.resolve(import.meta.dirname, '..', 'src', 'client');
    const copies = (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f))
      // An import statement of the rule, its tag list, or the server's registry module; a comment naming it is fine.
      .filter((f) => /^import[^;]*\b(isFloatingTag|imageFloats|DEFAULT_FLOATING_TAGS)\b|^import[^;]*server\/registry/m.test(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.deepEqual(copies, []);
  });
});
