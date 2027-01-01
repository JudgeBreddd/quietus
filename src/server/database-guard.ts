import type { PendingUpdate, StackRecord } from '../shared/types.js';
import { containerDbKind, imageDbKind } from './rehearsal/mounts.js';

export type DatabaseHold = NonNullable<PendingUpdate['databaseHold']>;

/** The Postgres major an extension image names in its tag: `pg16`, `0.8.1-pg17`, `latest-pg16`. `pgvectors0.2.0` is not one. */
function pgMajor(tag: string): string | null {
  return /(?:^|[^a-z0-9])pg(\d+)/i.exec(tag)?.[1] ?? null;
}

/** `9`, `v2`, `9-alpine`, `3.19`: the tag names its major, so a new image under the same tag stays within it. `latest` and a commit hash do not. */
export function namesMajor(tag: string): boolean {
  return /^v?\d+(?![a-z0-9])/i.test(tag);
}

/**
 * U04: may this update move a database server to a new major version? A new major cannot read the old one's files, so
 * nothing automatic installs it, on any tier. `major`: the tags prove it. `unproven`: they do not rule it out (`latest`,
 * `pg16` -> `17`). null: not a database, or a step within one major. A pending update is stored without its image, so
 * the container decides; with neither, only a proven small step passes, unless the stack runs other containers and none
 * of them is a database.
 * ponytail: majors by the first number of the tag; a MariaDB or MySQL series (10.6 -> 10.11, 8.0 -> 8.4) reads as minor.
 */
export function databaseHold(stack: Pick<StackRecord, 'containers'>, ev: Pick<PendingUpdate, 'containerName' | 'currentTag' | 'newTag' | 'semverDiff'> & { image?: string }): DatabaseHold | null {
  const c = stack.containers.find((x) => x.name === ev.containerName);
  const others = stack.containers;
  const database = c ? containerDbKind(c) : ev.image ? imageDbKind(ev.image) : !others.length || others.some((x) => containerDbKind(x));
  if (!database) return null;
  const from = pgMajor(ev.currentTag);
  const to = pgMajor(ev.newTag);
  if (from && to && from !== to) return 'major';
  if (ev.semverDiff === 'major') return 'major';
  // A rebuild under the same tag (`17-alpine`, `pg16`) stays in its major only when the tag names one.
  if (ev.currentTag === ev.newTag) return from || /^v?\d/i.test(ev.newTag) ? null : 'unproven';
  return ev.semverDiff === 'unknown' ? (from && to ? null : 'unproven') : from === to ? null : 'unproven';
}

/**
 * 0.3.0: a Postgres that gets a new major version: Quietus knows how to move its data (moves/). Another engine, and a
 * service with no container to read the image from, stay the agent's.
 */
export function postgresMove(stack: Pick<StackRecord, 'containers'>, ev: Parameters<typeof databaseHold>[1]): boolean {
  const c = stack.containers.find((x) => x.name === ev.containerName);
  return c !== undefined && containerDbKind(c) === 'postgres' && databaseHold(stack, ev) === 'major';
}
