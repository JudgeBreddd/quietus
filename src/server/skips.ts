import type { PendingUpdate, SkippedUpdate, StackRecord } from '../shared/types.js';
import { type ImageRef, indexVersion, isFloatingTag, parseImageRef, remoteDigest } from './registry.js';

/** What a tag holds right now. Empty when the registry could not say. */
export interface TagContent {
  digest?: string;
  version?: string;
}

/** Reads what `tag` of the container image's repo holds; injected in tests. */
export type ReadTag = (image: string, tag: string) => Promise<TagContent>;

/** The digest the registry names for the tag, and the version its image index states. Never throws. */
export async function readTag(image: string, tag: string): Promise<TagContent> {
  const ref: ImageRef = { ...parseImageRef(image), tag };
  const head = await remoteDigest(ref).catch((err: unknown): { error: string } => ({ error: String(err) }));
  if ('error' in head) return {};
  const version = await indexVersion(ref, head.digest);
  return { digest: head.digest, ...(version ? { version } : {}) };
}

/** `19.0-alpine3.25` and `19.0-alpine3.26` are the same version on another base; `1.0-rc1` and `1.0` are not. */
export function sameVersion(a: string, b: string): boolean {
  const bare = (v: string) => v.trim().replace(/^v/i, '').replace(/-(alpine|slim|trixie|bookworm|bullseye|noble|jammy)[a-z0-9.-]*$/i, '');
  return bare(a) === bare(b);
}

/** The skip that hides this service's updates to this tag, if one is active. */
export function activeSkip(stack: Pick<StackRecord, 'skippedUpdates'>, serviceName: string, tag: string): SkippedUpdate | undefined {
  return (stack.skippedUpdates ?? []).find((s) => !s.ended && s.update.serviceName === serviceName && s.update.newTag === tag);
}

/** Whether other images may come under this update's tag: a floating tag, a rebuild under the running tag, or one that names a Postgres major (`pg17`). */
export function tagMoves(update: Pick<PendingUpdate, 'currentTag' | 'newTag'>, floatingTags: readonly string[]): boolean {
  return isFloatingTag(update.newTag, floatingTags) || update.currentTag === update.newTag || /(?:^|[^a-z0-9])pg\d+/i.test(update.newTag);
}

/**
 * Whether the skip still covers what its tag holds. A version tag is one version. A moving tag (`19-alpine`) is asked:
 * the same digest or the same version is still skipped, anything else is a new update. When the registry says nothing
 * now, or said nothing when it was skipped, the skip stands until the owner ends it: its review date brings it back up.
 */
export async function stillSkipped(skip: SkippedUpdate, image: string, floatingTags: readonly string[], read: ReadTag): Promise<boolean> {
  const tag = skip.update.newTag;
  if (!tagMoves(skip.update, floatingTags) || (!skip.digest && !skip.version)) return true;
  const now = await read(image, tag);
  if (!now.digest || now.digest === skip.digest) return true;
  return Boolean(skip.version && now.version && sameVersion(skip.version, now.version));
}

const isSame = (s: SkippedUpdate, serviceName: string, tag: string) => s.update.serviceName === serviceName && s.update.newTag === tag;

/** The list with this skip in it, in place of an older one for the same service and tag. */
export function withSkip(list: SkippedUpdate[], skip: SkippedUpdate): SkippedUpdate[] {
  return [...list.filter((s) => !isSame(s, skip.update.serviceName, skip.update.newTag)), skip];
}

/** The list with this service's active skip of this tag ended; its reason stays, to show beside the update. */
export function withSkipEnded(list: SkippedUpdate[], serviceName: string, tag: string, by: NonNullable<SkippedUpdate['ended']>['by']): SkippedUpdate[] {
  return list.map((s) => (isSame(s, serviceName, tag) && !s.ended ? { ...s, ended: { at: new Date().toISOString(), by } } : s));
}

/** After an update of the service: a rebuild under its own tag drops that tag's skip only, a move to another tag all of them. */
export function withoutApplied(list: SkippedUpdate[], serviceName: string, fromTag: string, toTag: string): SkippedUpdate[] {
  return list.filter((s) => s.update.serviceName !== serviceName || (fromTag === toTag && s.update.newTag !== toTag));
}

/**
 * A new image under the running tag (a fix within 16) goes before a jump to another major (16 -> 19): a service keeps
 * one waiting update, and the jump would hide the fix.
 */
export function fixBeforeMajor(held: PendingUpdate | null, ev: Pick<PendingUpdate, 'containerName' | 'currentTag' | 'newTag' | 'semverDiff'>): boolean {
  return held?.watcher === 'registry' && Boolean(held.digest) && held.containerName === ev.containerName && held.newTag === held.currentTag && held.currentTag === ev.currentTag && ev.semverDiff === 'major';
}
