/** 0.3.0: two facts a wait names: whether a backup of the app was really restored, and where to read about the update. */
import { PROOF_DAYS } from '../../shared/waits.js';
import type { BackupRecord, ContainerRecord } from '../../shared/types.js';
import { parseImageRef } from '../registry.js';
import { githubRepo } from '../watchers.js';

/** Why the backups of a protected app do not carry a move yet, or null. `backups` newest first; a try that could not run says nothing. */
export function restoredBackup(backups: readonly Pick<BackupRecord, 'proof'>[], now = Date.now()): string | null {
  const last = backups.find((b) => b.proof && b.proof.state !== 'not-tried')?.proof;
  if (!last) {
    const tried = backups.find((b) => b.proof)?.proof;
    return `no backup of it has been restored in a copy yet${tried ? ` (${tried.detail})` : ''}`;
  }
  if (last.state !== 'restored') return `its last backup could not be restored (${last.detail})`;
  return now - Date.parse(last.at) > PROOF_DAYS * 86_400_000 ? `its last restored backup is from ${last.at.slice(0, 10)}` : null;
}

/** The releases on GitHub when the image names its project, else the image's page on Docker Hub; null for another registry. */
export function releaseLink(c: Pick<ContainerRecord, 'image' | 'labels'> | undefined, tag: string): string | null {
  if (!c) return null;
  const repo = githubRepo(c.image, c.labels['org.opencontainers.image.source']);
  if (repo) return `https://github.com/${repo}/releases`;
  const ref = parseImageRef(c.image);
  if (ref.registry !== 'docker.io') return null;
  return `https://hub.docker.com/${ref.repo.startsWith('library/') ? `_/${ref.repo.slice(8)}` : `r/${ref.repo}`}/tags?name=${encodeURIComponent(tag)}`;
}
