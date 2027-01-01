import type { ContainerRecord, DetectedWatcher, PendingUpdate, StackRecord, UpdateSource, WatcherKind } from '../shared/types.js';
import { databaseHold, namesMajor, postgresMove } from './database-guard.js';
import { DEFAULT_FLOATING_TAGS, isFloatingTag } from './registry.js';

export function detectInstalledWatchers(containers: ContainerRecord[]): DetectedWatcher[] {
  const found: DetectedWatcher[] = [];
  for (const c of containers) {
    const img = c.image.toLowerCase();
    if (img.includes('getwud/wud') || img.includes('whats-up-docker')) {
      found.push({ kind: 'wud', containerName: c.name, stackName: c.stackName, image: c.image, state: c.state });
    } else if (img.includes('crazymax/diun') || img.includes('/diun:')) {
      found.push({ kind: 'diun', containerName: c.name, stackName: c.stackName, image: c.image, state: c.state });
    } else if (img.includes('watchtower') && !c.name.includes('socket-proxy')) {
      found.push({ kind: 'watchtower', containerName: c.name, stackName: c.stackName, image: c.image, state: c.state });
    }
  }
  return found;
}

export interface NormalizedWatcherEvent {
  containerName: string;
  image: string;
  currentTag: string;
  newTag: string;
  semverDiff: PendingUpdate['semverDiff'];
  watcher: UpdateSource;
  /** The new image's digest, when the watcher sends one (R02). */
  digest?: string;
}

/** A non-empty string, else undefined (watcher fields are untyped JSON). */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** C03: a new image under the same floating tag (`latest` -> `latest`) is `unknown`: nothing says how big the change is. */
export function classifySemverDiff(currentTag: string, newTag: string, floating: readonly string[] = DEFAULT_FLOATING_TAGS): PendingUpdate['semverDiff'] {
  if (currentTag === newTag) return isFloatingTag(currentTag, floating) ? 'unknown' : 'digest';
  const parse = (t: string): [number, number, number] | null => {
    const m = t.trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    if (!m?.[1]) return null;
    return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  };
  const a = parse(currentTag);
  const b = parse(newTag);
  if (!a || !b) return 'unknown';
  if (b[0] !== a[0]) return 'major';
  if (b[1] !== a[1]) return 'minor';
  if (b[2] !== a[2]) return 'patch';
  return 'digest';
}

/**
 * Normalizes webhook payloads from WUD, DIUN, or a generic custom webhook.
 */
export function parseWatcherPayload(watcher: WatcherKind, body: Record<string, unknown>, floating: readonly string[] = DEFAULT_FLOATING_TAGS): NormalizedWatcherEvent | null {
  if (watcher === 'wud') {
    const name = String(body.name ?? body.container ?? '').replace(/^\//, '');
    const imageObj = (body.image as Record<string, unknown> | undefined) ?? {};
    const resultObj = (body.result as Record<string, unknown> | undefined) ?? {};
    const tagObj = (imageObj.tag as Record<string, unknown> | undefined) ?? {};
    const currentTag = String(tagObj.value ?? body.currentTag ?? 'latest');
    const newTag = String(resultObj.tag ?? body.newTag ?? currentTag);
    const repo = String(imageObj.name ?? body.image ?? '');
    if (!name) return null;
    // WUD 9.10 (container model, also what its http trigger posts): the remote image digest is result.digest; it is
    // set only when digest watching is on for the container.
    const digest = str(resultObj.digest);
    return {
      containerName: name,
      image: repo,
      currentTag,
      newTag,
      semverDiff: classifySemverDiff(currentTag, newTag, floating),
      watcher: 'wud',
      ...(digest ? { digest } : {}),
    };
  }

  if (watcher === 'diun') {
    const image = String(body.image ?? '');
    const meta = (body.metadata as Record<string, unknown> | undefined) ?? {};
    const containerName = String(meta.ctn_names ?? body.container ?? '').replace(/^\//, '');
    const tagMatch = image.match(/:([^:@/]+)$/);
    const newTag = tagMatch?.[1] ?? 'latest';
    const currentTag = String(meta.current_tag ?? newTag);
    if (!containerName && !image) return null;
    // Diun 4.x webhook body: top-level `digest` of the image it found.
    const digest = str(body.digest);
    return {
      containerName: containerName || image,
      image,
      currentTag,
      newTag,
      semverDiff: classifySemverDiff(currentTag, newTag, floating),
      watcher: 'diun',
      ...(digest ? { digest } : {}),
    };
  }

  // Custom generic webhook: { container, image, currentTag, newTag }
  const containerName = String(body.container ?? body.containerName ?? '').replace(/^\//, '');
  const currentTag = String(body.currentTag ?? 'latest');
  const newTag = String(body.newTag ?? currentTag);
  const image = String(body.image ?? '');
  if (!containerName) return null;
  const digest = str(body.digest);
  return {
    containerName,
    image,
    currentTag,
    newTag,
    semverDiff: classifySemverDiff(currentTag, newTag, floating),
    watcher: 'custom',
    ...(digest ? { digest } : {}),
  };
}

export type UpdateActionDecision = 'ignore' | 'notify-only' | 'auto-update' | 'queue-agent' | 'move';

/**
 * Checks whether the current local machine time falls inside a stack's `window:HH-HH`
 * (or `window:HH:MM-HH:MM` / `window:HH`) scheduling tag.
 * Examples: `window:02-05` (02:00-05:00), `window:22-04` (overnight wrap), `window:03` (03:00-03:59).
 * If no `window:` tag is set, updates are allowed at any hour.
 */
export function isWithinUpdateWindow(tags: string[], now = new Date()): { allowed: boolean; windowTag: string | null } {
  const windowTags = tags.filter((t) => /^window:/i.test(t.trim()));
  if (windowTags.length === 0) return { allowed: true, windowTag: null };

  const curMin = now.getHours() * 60 + now.getMinutes();
  const parsedTags: string[] = [];

  for (const raw of windowTags) {
    const m = raw.trim().match(/^window:(\d{1,2})(?::(\d{2}))?(?:-(\d{1,2})(?::(\d{2}))?)?$/i);
    if (!m) continue;
    const startH = Number(m[1]);
    const startM = Number(m[2] ?? 0);
    const hasEnd = m[3] !== undefined;
    const endH = hasEnd ? Number(m[3]) : (startH + 1) % 24;
    const endM = hasEnd ? Number(m[4] ?? 0) : startM;
    if (startH > 23 || endH > 23 || startM > 59 || endM > 59) continue;

    parsedTags.push(raw.trim());
    const startMin = startH * 60 + startM;
    const endMin = endH * 60 + endM;

    const inWindow =
      startMin === endMin
        ? true
        : startMin < endMin
          ? curMin >= startMin && curMin < endMin
          : curMin >= startMin || curMin < endMin;

    if (inWindow) {
      return { allowed: true, windowTag: raw.trim() };
    }
  }

  // If all window tags were malformed, fail open rather than permanently wedging updates
  if (parsedTags.length === 0) return { allowed: true, windowTag: null };
  return { allowed: false, windowTag: parsedTags[0] ?? null };
}

/** How big the step is. 0.3.1: a sender that leaves out the old version makes a major look like a rebuild: the version that runs decides. */
export function stepSize(stack: Pick<StackRecord, 'containers'>, ev: Pick<PendingUpdate, 'containerName' | 'currentTag' | 'newTag' | 'semverDiff'>): PendingUpdate['semverDiff'] {
  const runs = ev.currentTag === ev.newTag ? stack.containers.find((c) => c.name === ev.containerName)?.currentTag : undefined;
  return runs && classifySemverDiff(runs, ev.newTag) === 'major' ? 'major' : ev.semverDiff;
}

/** An agent read up on this update and said that something has to be moved first. */
export function briefedAsMove(stack: Pick<StackRecord, 'briefings' | 'containers'>, ev: Pick<PendingUpdate, 'containerName' | 'newTag' | 'digest'> & { serviceName?: string }): boolean {
  const service = ev.serviceName ?? stack.containers.find((c) => c.name === ev.containerName)?.serviceName;
  return (stack.briefings ?? []).some((b) => b.serviceName === service && b.newTag === ev.newTag && b.verdict === 'move' && (!b.digest || !ev.digest || b.digest === ev.digest));
}

export function decideUpdateAction(stack: StackRecord, ev: NormalizedWatcherEvent): UpdateActionDecision {
  // R05: a stack held after a failed rollback is only reported until an operator clears the hold.
  if (stack.hold) return 'notify-only';
  // R11: a stack the owner stopped is not started or recreated by Quietus; the update stays pending for the owner's click.
  if (stack.operatorStopped) return 'notify-only';
  switch (stack.tier) {
    case 'unassigned':
      return 'notify-only';
    case 'pinned':
      return 'ignore';
    case 'agent-only':
      return 'queue-agent';
    case 'auto-all':
      // 0.3.0: Quietus moves a Postgres to its new major itself, in the update window (moves/scheduler.ts).
      if (postgresMove(stack, ev) || briefedAsMove(stack, ev)) return 'move';
      // U04: a database's new major never installs by itself, not even on auto-all.
      return databaseHold(stack, ev) ? 'queue-agent' : 'auto-update';
    case 'auto-minor': {
      // 0.3.1: the page says such an update waits, so a small one waits too.
      if (databaseHold(stack, ev) || briefedAsMove(stack, ev)) return 'queue-agent';
      if (stepSize(stack, ev) === 'major') return 'queue-agent';
      // 0.3.1: a new build of the same numbered tag (`9` -> `9`) is small: the number names the major.
      if (ev.currentTag === ev.newTag && namesMajor(ev.newTag)) return 'auto-update';
      // R13: only a proven patch, minor step or rebuild runs by itself. A new image of a floating tag (C03) or any tag
      // pair without versions (`2024.1` -> `latest-ls123`) is unclassified: it may be a major release, so it goes to
      // the agent queue like one.
      if (ev.semverDiff === 'unknown') return 'queue-agent';
      return 'auto-update';
    }
  }
}

export interface WudReport {
  updates: NormalizedWatcherEvent[];
  /** Containers WUD could not check (its registry call failed): it does not know, which is not "up to date". */
  unchecked: Set<string>;
  /** WUD lists no container at all: it has not scanned yet. */
  empty: boolean;
}

/**
 * Pulls live container update status directly from WUD's REST API (GET /api/containers)
 * so Quietus can populate Current -> Latest tags immediately on demand.
 */
export async function fetchWudUpdates(wudApiUrl: string, floating: readonly string[] = DEFAULT_FLOATING_TAGS): Promise<WudReport> {
  const parsed = new URL(wudApiUrl.trim());
  // Credentials in the URL still work; without them, QUIETUS_WUD_USERNAME and QUIETUS_WUD_PASSWORD from the environment
  // (the stack's .env), so the password is not kept in the settings.
  const username = parsed.username ? decodeURIComponent(parsed.username) : (process.env.QUIETUS_WUD_USERNAME ?? '');
  const password = parsed.password ? decodeURIComponent(parsed.password) : (process.env.QUIETUS_WUD_PASSWORD ?? '');
  parsed.username = '';
  parsed.password = '';
  const cleanBase = parsed.toString().replace(/\/+$/, '');

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (username || password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  let res = await fetch(`${cleanBase}/api/containers`, { headers, signal: AbortSignal.timeout(10_000) });

  // Fallback for WUD builds that require session-cookie login instead of direct Basic Auth header
  if (res.status === 401 && (username || password)) {
    const loginRes = await fetch(`${cleanBase}/auth/basic/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    const cookie = loginRes?.headers.get('set-cookie')?.split(';')[0];
    if (cookie) {
      res = await fetch(`${cleanBase}/api/containers`, {
        headers: { Accept: 'application/json', Cookie: cookie },
        signal: AbortSignal.timeout(10_000),
      });
    }
  }

  if (!res.ok) {
    throw new Error(`WUD API ${cleanBase}/api/containers returned HTTP ${res.status}`);
  }
  const rows = (await res.json()) as Array<Record<string, unknown>>;
  const updates: NormalizedWatcherEvent[] = [];
  const unchecked = new Set<string>();
  for (const row of rows) {
    const ev = parseWatcherPayload('wud', row, floating);
    if (!ev) continue;
    if (row.updateAvailable) updates.push(ev);
    else if (row.error) unchecked.add(ev.containerName);
  }
  return { updates, unchecked, empty: rows.length === 0 };
}

export interface ReleaseNotesPreview {
  repo: string | null;
  tag: string;
  url: string | null;
  publishedAt: string | null;
  breakingFlags: string[];
  body: string;
}

/** Images that name no source repository themselves, and where their releases are. */
const KNOWN_REPOS: Record<string, string> = {
  redis: 'redis/redis',
  nextcloud: 'nextcloud-releases/server',
  'valkey/valkey': 'valkey-io/valkey',
  'jc21/nginx-proxy-manager': 'NginxProxyManager/nginx-proxy-manager',
};

/** The GitHub owner/repo of an image: its source label, else a ghcr.io name, else the few known ones. Null when unknown. */
export function githubRepo(image: string, ociSourceUrl?: string): string | null {
  const m = ociSourceUrl?.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
  if (m?.[1]) return m[1].replace(/\.git$/, '');
  const clean = image.split('@sha256:')[0] ?? image;
  const noTag = clean.lastIndexOf(':') > clean.lastIndexOf('/') ? clean.slice(0, clean.lastIndexOf(':')) : clean;
  const ghcr = noTag.match(/^ghcr\.io\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
  return ghcr?.[1] ?? KNOWN_REPOS[noTag.replace(/^docker\.io\//, '').replace(/^library\//, '')] ?? null;
}

/**
 * Resolves a GitHub owner/repo from a container's OCI source label or image ref (e.g. ghcr.io/owner/repo)
 * and fetches the release notes for the pending tag (or latest release), flagging breaking-change keywords.
 */
export async function fetchReleaseNotesPreview(
  image: string,
  targetTag: string,
  ociSourceUrl?: string,
): Promise<ReleaseNotesPreview> {
  const repoSlug = githubRepo(image, ociSourceUrl);
  if (!repoSlug) {
    return {
      repo: null,
      tag: targetTag,
      url: null,
      publishedAt: null,
      breakingFlags: [],
      body: 'No GitHub source repository detected for this image (Docker Hub images without an org.opencontainers.image.source label cannot be auto-resolved).',
    };
  }

  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Quietus-Release-Preview' };
  const candidates = [
    `https://api.github.com/repos/${repoSlug}/releases/tags/${encodeURIComponent(targetTag)}`,
    `https://api.github.com/repos/${repoSlug}/releases/tags/v${encodeURIComponent(targetTag.replace(/^v/, ''))}`,
    `https://api.github.com/repos/${repoSlug}/releases/latest`,
  ];

  for (const url of candidates) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) }).catch(() => null);
    if (!res || !res.ok) continue;
    const data = (await res.json()) as { tag_name?: string; html_url?: string; published_at?: string; body?: string };
    const body = String(data.body ?? '').trim();
    const breakingFlags: string[] = [];
    if (/breaking\s*change/i.test(body)) breakingFlags.push('BREAKING CHANGE mentioned');
    if (/\bmigration\b|\bschema\b/i.test(body)) breakingFlags.push('Database/schema migration mentioned');
    if (/\bdeprecated\b|\bremoved\b/i.test(body)) breakingFlags.push('Deprecation/removal mentioned');
    return {
      repo: repoSlug,
      tag: data.tag_name ?? targetTag,
      url: data.html_url ?? `https://github.com/${repoSlug}/releases`,
      publishedAt: data.published_at ?? null,
      breakingFlags,
      body: body.slice(0, 6000) || 'Release published with empty notes.',
    };
  }

  return {
    repo: repoSlug,
    tag: targetTag,
    url: `https://github.com/${repoSlug}/releases`,
    publishedAt: null,
    breakingFlags: [],
    body: `Could not fetch GitHub release notes for ${repoSlug} (${targetTag}). Open the Releases link above to inspect manually.`,
  };
}
