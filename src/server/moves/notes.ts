/** 0.3.0: the release notes between two versions, for the author of a move: the big step is often not the last one. */
import { fromGithub, notesText, releasesBetween, versionParts } from '../briefing.js';
import { githubRepo } from '../watchers.js';

const tagOf = (image: string): string => /:([^:@/]+)(?:@.*)?$/.exec(image)?.[1] ?? '';

export async function moveNotes(from: string, to: string, sourceLabel?: string): Promise<{ repo: string | null; notes: string }> {
  const repo = githubRepo(to, sourceLabel);
  if (!repo) return { repo: null, notes: 'Quietus does not know where this image is made, so there are no release notes.' };
  const { releases } = await fromGithub(repo, null);
  if (!releases) return { repo, notes: 'GitHub did not answer, so the release notes are not known.' };
  return { repo, notes: notesText(releasesBetween(releases, versionParts(tagOf(from)), versionParts(tagOf(to))), 60_000) || 'No releases between these versions.' };
}
