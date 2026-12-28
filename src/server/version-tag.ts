import { type ImageRef, indexVersion, isFloatingTag, limitConcurrency, listTags, remoteDigest, type RemoteDigestOptions } from './registry.js';

/** Digest questions asked for one image at most: the version may be older than the newest tags. */
const MAX_ASKED = 40;

/** Builds for one CPU, and versions that are not releases: never offered from the tag list. */
const NOT_A_RELEASE = /(?:^|[-_.])(?:amd64|arm64|aarch64|arm|armv?\d\w*|386|i386|x86_64|ppc64le|s390x|riscv64|rc|beta|alpha|dev|nightly|pre|snapshot|sig|att|sbom)[-_.\d]*(?=$|[-_.])/i;

const core = (tag: string) => /^v?(\d+(?:\.\d+)+)/i.exec(tag)?.[1] ?? '';
const plain = (tag: string) => /^v?[\d.]+$/i.test(tag);

/** The tags that look like releases: plain versions first (`1.2.3` before `1.2.3-alpine`), the newest first. */
export function releaseTags(tags: readonly string[], floatingTags: readonly string[]): string[] {
  return tags
    .filter((t) => core(t) && !isFloatingTag(t, floatingTags) && !NOT_A_RELEASE.test(t))
    .sort((a, b) => Number(plain(b)) - Number(plain(a)) || core(b).localeCompare(core(a), 'en', { numeric: true }) || a.length - b.length);
}

/**
 * 0.2.2: the version tag that holds the very image a floating tag's container runs: its digest is one of `running`, so
 * switching to it changes no version. First the version the image states itself, then the registry's release tags.
 * Among tags of the same image the most exact one wins (`12.3.1`, not `12.3`, which moves).
 */
export async function versionTagFor(ref: ImageRef, running: readonly string[], stated: string | null, floatingTags: readonly string[], opts: RemoteDigestOptions = {}): Promise<{ tag: string } | { reason: string }> {
  if (!running.length) return { reason: 'This image was built here or has no registry digest, so there is no version tag to compare it with.' };
  const limited = limitConcurrency(4);
  let failed = '';
  const matching = async (tags: string[]): Promise<string | null> => {
    const same = await Promise.all(
      tags.map((tag) =>
        limited(async () => {
          const r = await remoteDigest({ ...ref, tag }, opts);
          if ('digest' in r) return running.includes(r.digest) ? tag : null;
          if (!/HTTP 404/.test(r.error)) failed = r.error;
          return null;
        }),
      ),
    );
    const parts = (t: string) => core(t).split('.').length;
    return same.filter((t): t is string => t !== null).sort((a, b) => parts(b) - parts(a))[0] ?? null;
  };
  const index = await indexVersion(ref, running[0]!, opts);
  const named = [stated, index].flatMap((v) => (v ? [v, /^v/i.test(v) ? v.slice(1) : `v${v}`] : []));
  const byName = await matching([...new Set(named)].filter((t) => /^[\w][\w.-]{0,127}$/.test(t) && !isFloatingTag(t, floatingTags)));
  if (byName) return { tag: byName };
  const tags = await listTags(ref, opts);
  if (!Array.isArray(tags)) return { reason: `The registry could not list its tags: ${tags.error}` };
  const found = await matching(releaseTags(tags, floatingTags).slice(0, MAX_ASKED));
  if (found) return { tag: found };
  return { reason: failed ? `The registry did not answer every question (${failed}). Try again later.` : 'No version tag in the registry holds exactly the image that runs now. After its next update there may be one.' };
}
