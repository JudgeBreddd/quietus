/**
 * C03: floating tags (`latest`, `stable`, a bare major such as `15`) are checked against their registry by digest.
 * The running digest is the digest the compose file pins (`repo:latest@sha256:...`, the form Quietus's own update
 * writes), else the image's RepoDigests entry for the compose repo;
 * the remote one is the registry's Docker-Content-Digest for the same tag (a HEAD, which Docker Hub does not count as
 * a pull). For a multi-arch tag both are the index digest, so they compare directly. Read-only: nothing is pulled.
 * One GET does count as a Docker Hub pull: the index read by digest (indexDigests), only for a pinned service whose pin
 * differs from the remote digest, once per index digest per Quietus process (app.ts keeps the answer).
 */
import { createHash } from 'node:crypto';
import type { QuietusDB } from './db.js';
import type { ContainerRecord } from '../shared/types.js';
import { isFailedUpdate } from '../shared/failed-update.js';
import { databaseHold, namesMajor } from './database-guard.js';

/** Tags that move. A tag with no digit (`alpine`) and a bare major (`15`, `15-alpine`) float too (isFloatingTag). */
export const DEFAULT_FLOATING_TAGS: readonly string[] = ['latest', 'stable', 'main', 'master', 'nightly', 'edge', 'release', 'lts'];

export type RemoteDigest = { digest: string } | { error: string };

export interface ImageRef {
  /** `docker.io`, `ghcr.io`, `127.0.0.1:5000`, ... */
  registry: string;
  /** The host the registry API answers on (`registry-1.docker.io` for Docker Hub). */
  apiHost: string;
  /** `library/nginx` for a bare Docker Hub name. */
  repo: string;
  tag: string;
  /** False when the reference names no tag (`busybox`, `busybox@sha256:...`): `tag` is then the implied `latest`. */
  hasTag: boolean;
  digest?: string;
  /** `registry/repo:tag`: one registry lookup per key. */
  key: string;
}

export type FloatingState = 'pinned' | 'floating-current' | 'floating-behind' | 'could-not-check' | 'unpinnable';

export interface FloatingCheck {
  stackName: string;
  serviceName: string;
  containerName: string;
  image: string;
  tag: string;
  state: FloatingState;
  runningDigest?: string;
  remoteDigest?: string;
  error?: string;
}

/**
 * A tag floats when it is listed, has no digit, or is a bare major (one to three digits, optionally `-variant`:
 * `15`, `15-alpine`). `1.2.3`, `3.19-alpine`, `v2`, `prod1` and dates such as `20240101` are versions.
 */
export function isFloatingTag(tag: string, list: readonly string[] = DEFAULT_FLOATING_TAGS): boolean {
  return list.includes(tag) || !/\d/.test(tag) || /^\d{1,3}(-[a-z][a-z0-9.]*)?$/i.test(tag);
}

/**
 * The one floating decision (the registry check, and the `floating` flag on every container the UI gets): the image's
 * tag floats. A floating tag with a digest (`busybox:latest@sha256:...`, what Quietus's own update writes) still
 * floats: it is checked against that digest. A digest with no tag (`busybox@sha256:...`) or a version tag with one
 * (`busybox:1.36@sha256:...`) is pinned. The `pinned` tier still means never update, whatever the reference.
 */
export function imageFloats(image: string, list: readonly string[] = DEFAULT_FLOATING_TAGS): boolean {
  const ref = parseImageRef(image);
  return (!ref.digest || ref.hasTag) && isFloatingTag(ref.tag, list);
}

/** `nginx` -> docker.io library/nginx:latest; `ghcr.io/o/r:1.2@sha256:...`; `127.0.0.1:5000/busybox`. */
export function parseImageRef(ref: string): ImageRef {
  const at = ref.indexOf('@');
  const digest = at >= 0 ? ref.slice(at + 1) : undefined;
  const nameTag = at >= 0 ? ref.slice(0, at) : ref;
  const colon = nameTag.lastIndexOf(':');
  const hasTag = colon > nameTag.lastIndexOf('/');
  const name = hasTag ? nameTag.slice(0, colon) : nameTag;
  const tag = hasTag ? nameTag.slice(colon + 1) : 'latest';
  const first = name.split('/')[0] ?? '';
  const explicit = name.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  let registry = explicit ? first : 'docker.io';
  let repo = explicit ? name.slice(first.length + 1) : name;
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && !repo.includes('/')) repo = `library/${repo}`;
  const apiHost = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
  return { registry, apiHost, repo, tag, hasTag, ...(digest ? { digest } : {}), key: `${registry}/${repo}:${tag}` };
}

/**
 * The plain reason a registry pending update with no digest waits (C03): updating would pull by tag. Asked by
 * executeUpdate for every caller, the owner's click included; one with a digest is applied by repo@digest.
 */
/** The hold reason of an update whose service has no container while others run (executeUpdate); the check clears it. */
export function noContainerReason(serviceName: string, stackName: string): string {
  return `Update of ${serviceName} refused: the stack "${stackName}" has no container for that service`;
}

export function registryUpdateHeld(tag: string): string {
  return (
    `Quietus found a newer image behind the floating tag ${tag}, but the registry sent no digest for it: the update would pull by tag, ` +
    'which moves the local tag, and a failed update could not put the old image back. Pull and recreate by hand, or wait for the next check to read the digest.'
  );
}

/** Link-local addresses (169.254.0.0/16, fe80::/10) hold cloud metadata services: never a registry. */
function linkLocal(host: string): boolean {
  let h: string;
  try {
    // The URL parser writes every spelling of an address one way: 0xa9.0xfe.0xa9.0xfe and 169.254.169.254. are
    // 169.254.169.254, [::ffff:169.254.169.254] is [::ffff:a9fe:a9fe]. NAT64 (64:ff9b::/96) reaches it through a gateway.
    h = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return true;
  }
  return /^169\.254\./.test(h) || /^fe[89ab][0-9a-f]:/.test(h) || /^::(ffff:)?a9fe:/.test(h) || /^64:ff9b::a9fe:/.test(h);
}

/** A response body as text, refused past `max` bytes (a token answer is a few KB). */
async function cappedText(res: Response, max: number): Promise<string | null> {
  if (Number(res.headers.get('content-length') ?? 0) > max) return null;
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** At most `n` of the returned function's calls run at once; the rest wait their turn. */
export function limitConcurrency(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (fn) => {
    // A freed slot goes straight to the next waiter, so a call arriving before that waiter resumes cannot take it too.
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');

export interface RemoteDigestOptions {
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

/** `Bearer realm="...",service="...",scope="..."` -> its parameters; null for another scheme. */
function bearerChallenge(h: string | null): Record<string, string> | null {
  if (!h || !/^bearer\s/i.test(h)) return null;
  const out: Record<string, string> = {};
  for (const m of h.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]!.toLowerCase()] = m[2]!;
  return out.realm ? out : null;
}

const TOKEN_MAX_BYTES = 64 * 1024;
/** A manifest index lists a few dozen platforms at most; a few KB each way. */
const INDEX_MAX_BYTES = 1024 * 1024;

/**
 * One HEAD (or with `method` GET, the manifest body too), with one anonymous Bearer token round when the registry asks
 * for it. `final`: a retry cannot help.
 */
async function headOnce(url: string, ref: ImageRef, fetch: typeof globalThis.fetch, timeoutMs: number, method: 'HEAD' | 'GET' = 'HEAD'): Promise<(RemoteDigest & { final?: boolean }) | { body: string; more?: boolean }> {
  // No redirects: a registry must not be able to bounce Quietus to another address.
  const head = (auth?: string) =>
    fetch(url, { method, redirect: 'error', headers: { Accept: ACCEPT, ...(auth ? { Authorization: auth } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
  let res = await head();
  if (res.status === 401) {
    const ch = bearerChallenge(res.headers.get('WWW-Authenticate'));
    if (!ch) return { error: 'registry needs login (no Bearer challenge)', final: true };
    let tokenUrl: URL;
    try {
      tokenUrl = new URL(ch.realm!);
    } catch {
      return { error: 'the registry sent a token address that is not a URL', final: true };
    }
    // The realm is the registry's word: https only (a local http registry may name its own scheme and host), and never
    // a link-local address.
    const reg = new URL(url);
    const sameHost = tokenUrl.protocol === reg.protocol && tokenUrl.host === reg.host;
    if ((tokenUrl.protocol !== 'https:' && !sameHost) || linkLocal(tokenUrl.host)) {
      return { error: `refused the registry's token address ${tokenUrl.protocol}//${tokenUrl.host} (https only, or the registry's own address)`, final: true };
    }
    if (ch.service) tokenUrl.searchParams.set('service', ch.service);
    tokenUrl.searchParams.set('scope', ch.scope ?? `repository:${ref.repo}:pull`);
    const tr = await fetch(tokenUrl.toString(), { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!tr.ok) return { error: `token HTTP ${tr.status}` };
    const text = await cappedText(tr, TOKEN_MAX_BYTES);
    if (text === null) return { error: `the token answer is over ${TOKEN_MAX_BYTES / 1024} KB`, final: true };
    let body: { token?: unknown; access_token?: unknown } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      // no token below
    }
    const token = typeof body.token === 'string' ? body.token : typeof body.access_token === 'string' ? body.access_token : '';
    if (!token) return { error: 'the token answer had no token' };
    res = await head(`Bearer ${token}`);
    // An anonymous token is all Quietus asks for: a second 401 is a private image, and retrying will not change that.
    if (res.status === 401) return { error: 'registry needs login', final: true };
  }
  if (res.status === 404) return { error: `HTTP 404: ${ref.repo}:${ref.tag} is not in ${ref.registry}`, final: true };
  if (!res.ok) return { error: `HTTP ${res.status}` };
  if (method === 'GET') {
    const body = await cappedText(res, INDEX_MAX_BYTES);
    return body === null ? { error: `the manifest is over ${INDEX_MAX_BYTES / 1024} KB`, final: true } : { body, more: /rel="?next/i.test(res.headers.get('Link') ?? '') };
  }
  const digest = res.headers.get('Docker-Content-Digest');
  return digest?.startsWith('sha256:') ? { digest } : { error: 'the registry sent no Docker-Content-Digest' };
}

/** The registry's digest for `ref`'s tag. Three tries (1 s, 3 s apart); a failure is an error, never "up to date". */
export async function remoteDigest(ref: ImageRef, opts: RemoteDigestOptions = {}): Promise<RemoteDigest> {
  const fetch = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // ponytail: plain http only for a registry on this machine (localhost, 127.0.0.1); every other one is https.
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(ref.apiHost) ? 'http' : 'https';
  if (linkLocal(ref.apiHost)) return { error: `refused: ${ref.apiHost} is a link-local address, not a registry` };
  const url = `${scheme}://${ref.apiHost}/v2/${ref.repo}/manifests/${ref.tag}`;
  let last = '';
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(i === 1 ? 1000 : 3000);
    try {
      const r = await headOnce(url, ref, fetch, opts.timeoutMs ?? 10_000);
      if ('body' in r) return { error: 'unexpected manifest body' };
      if ('digest' in r) return { digest: r.digest };
      if (r.final) return { error: r.error };
      last = r.error;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
  }
  return { error: `${last} (3 tries)` };
}

/**
 * The platform digests the manifest index (or manifest list) `digest` of `ref`'s repo lists; [] for a single-platform
 * manifest. One GET, by digest: what it names never changes, so a caller may keep the answer. A failure is an error.
 */
export async function indexDigests(ref: ImageRef, digest: string, opts: RemoteDigestOptions = {}): Promise<string[] | { error: string }> {
  const m = await indexManifests(ref, digest, opts);
  return Array.isArray(m) ? m.map((x) => x.digest).filter((d): d is string => typeof d === 'string') : m;
}

/**
 * The version the index `digest` states for this machine's platform (`16.16`, `19.0-alpine3.25`), or null.
 * ponytail: reads the index annotation only (Docker's official images carry it); an image that states its version just
 * in its config label reads as null, and callers then compare digests.
 */
export async function indexVersion(ref: ImageRef, digest: string, opts: RemoteDigestOptions = {}): Promise<string | null> {
  const m = await indexManifests(ref, digest, opts);
  if (!Array.isArray(m)) return null;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const v = m.find((x) => x.platform?.architecture === arch)?.annotations?.['org.opencontainers.image.version'];
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : null;
}

/** At most this many pages of 1000 names each. */
const TAG_PAGES = 10;

/** Every tag name of `ref`'s repo (GETs of the list, which Docker Hub does not count as pulls), up to TAG_PAGES pages. */
export async function listTags(ref: ImageRef, opts: RemoteDigestOptions = {}): Promise<string[] | { error: string }> {
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(ref.apiHost) ? 'http' : 'https';
  if (linkLocal(ref.apiHost)) return { error: `refused: ${ref.apiHost} is a link-local address, not a registry` };
  const all: string[] = [];
  try {
    for (let page = 0; page < TAG_PAGES; page++) {
      // The next page is asked by name, never by the address the registry sends.
      const last = all.at(-1);
      const url = `${scheme}://${ref.apiHost}/v2/${ref.repo}/tags/list?n=1000${last ? `&last=${encodeURIComponent(last)}` : ''}`;
      const r = await headOnce(url, ref, opts.fetch ?? globalThis.fetch, opts.timeoutMs ?? 10_000, 'GET');
      if (!('body' in r)) return { error: 'error' in r ? r.error : 'no tag list' };
      const tags = (JSON.parse(r.body) as { tags?: unknown }).tags;
      const names = Array.isArray(tags) ? tags.filter((x): x is string => typeof x === 'string') : [];
      all.push(...names);
      if (!r.more || !names.length) break;
    }
    return all;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

interface IndexEntry {
  digest?: unknown;
  platform?: { architecture?: unknown };
  annotations?: Record<string, unknown>;
}

async function indexManifests(ref: ImageRef, digest: string, opts: RemoteDigestOptions): Promise<IndexEntry[] | { error: string }> {
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(ref.apiHost) ? 'http' : 'https';
  if (linkLocal(ref.apiHost)) return { error: `refused: ${ref.apiHost} is a link-local address, not a registry` };
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return { error: `${digest} is not a sha256 digest` };
  try {
    const r = await headOnce(`${scheme}://${ref.apiHost}/v2/${ref.repo}/manifests/${digest}`, ref, opts.fetch ?? globalThis.fetch, opts.timeoutMs ?? 10_000, 'GET');
    if (!('body' in r)) return { error: 'error' in r ? r.error : 'no manifest body' };
    // What a digest names never changes only if the body is that digest: a mismatch is an error (not kept, reads behind).
    const got = `sha256:${createHash('sha256').update(r.body).digest('hex')}`;
    if (got !== digest) return { error: `the registry sent ${got.slice(0, 19)} for ${digest.slice(0, 19)}` };
    return (JSON.parse(r.body) as { manifests?: IndexEntry[] }).manifests ?? [];
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export interface FloatingDeps {
  floatingTags: readonly string[];
  /** RepoDigests of the image the container runs (`repo@sha256:...`). */
  repoDigests: (containerName: string) => Promise<string[]>;
  remoteDigest: (ref: ImageRef) => Promise<RemoteDigest>;
  /** The platform digests the remote index lists (indexDigests); asked only for a pin that differs from the remote. */
  indexDigests?: (ref: ImageRef, digest: string) => Promise<string[] | { error: string }>;
}

/** The floating state of one container. A version tag asks nobody; a locally built image does not ask the registry. */
export async function checkContainerFloating(c: ContainerRecord, deps: FloatingDeps): Promise<FloatingCheck> {
  const ref = parseImageRef(c.image);
  const base = { stackName: c.stackName, serviceName: c.serviceName || c.name, containerName: c.name, image: c.image, tag: ref.tag };
  // `busybox@sha256:...` and `busybox:1.36@sha256:...` are the operator's pin: that image runs whatever upstream does.
  if (!imageFloats(c.image, deps.floatingTags)) return { ...base, state: 'pinned' };
  let digests: string[] = [];
  try {
    digests = await deps.repoDigests(c.name);
  } catch (err) {
    // With a pin the running digest is known without Docker.
    if (!ref.digest) return { ...base, state: 'could-not-check', error: `could not read the running image: ${err instanceof Error ? err.message : String(err)}` };
  }
  const own = digests
    .map(parseImageRef)
    .filter((d) => d.digest && d.registry === ref.registry && d.repo === ref.repo)
    .map((d) => d.digest as string);
  // Quietus pins the registry's digest for the tag (an index digest for a multi-arch tag), the same kind the check reads.
  const running = ref.digest ?? own[0];
  if (!running) return { ...base, state: 'unpinnable' };
  const remote = await deps.remoteDigest(ref);
  if ('error' in remote) return { ...base, state: 'could-not-check', runningDigest: running, error: remote.error };
  // The running image also counts as current when one of its RepoDigests is the remote digest (a pin written by hand
  // with another digest form of the same image).
  let current = remote.digest === running || own.includes(remote.digest);
  // A pin by a platform digest of a multi-arch tag: current when the tag's index lists it. A failed index read leaves
  // it behind, as before this lookup existed (one no-op update re-pins it to the index digest on an auto tier).
  if (!current && ref.digest && deps.indexDigests) {
    const listed = await deps.indexDigests(ref, remote.digest).catch((): { error: string } => ({ error: 'index read failed' }));
    current = Array.isArray(listed) && listed.includes(running);
  }
  return { ...base, state: current ? 'floating-current' : 'floating-behind', runningDigest: running, remoteDigest: remote.digest };
}

/**
 * Stores the checks on their stacks. floating-behind: a pending update for the service (diff `unknown`, the new digest,
 * watcher `registry`) unless another container of the service holds it, or a watcher (WUD, Diun) holds it for any tag; the same digest again keeps its time. Not on `pinned`, which ignores updates: there
 * a registry pending update of the container is cleared. floating-current, pinned and unpinnable clear a registry pending update of that container
 * (never a watcher's, never another container's).
 * A stack an operation holds (`isLocked`) is not written: an update may be finishing, and the next round checks again.
 * A new image the owner skipped (`isSkipped`) is not pending: a registry row for it is cleared.
 * could-not-check leaves the pending update alone and is logged once per container and error (`seen`, kept by the
 * caller).
 */
export function recordFloatingChecks(db: QuietusDB, checks: FloatingCheck[], seen: Set<string>, isLocked: (stackName: string) => boolean = () => false, isSkipped: (c: FloatingCheck) => boolean = () => false): void {
  for (const c of checks) {
    const stack = db.getStack(c.stackName);
    if (!stack) continue;
    // R14: each service keeps its own pending update; this check only reads and writes this service's.
    const p = stack.pendingUpdates?.find((x) => x.serviceName === c.serviceName) ?? null;
    if (c.state === 'could-not-check') {
      const key = `${c.containerName}\n${c.error ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      db.addWorkLog({
        queueId: null,
        stackName: c.stackName,
        actor: 'quietus',
        provider: null,
        outcome: 'info',
        summary: `Could not check ${c.containerName} (${c.image}) against its registry: ${c.error ?? 'unknown error'}`,
        details: 'Its pending update, if any, is unchanged. Quietus checks again on the next round.',
      });
      continue;
    }
    // A check that answered: a later failure of this container is news again.
    for (const k of [...seen]) if (k.startsWith(`${c.containerName}\n`)) seen.delete(k);
    if (isLocked(c.stackName)) continue;
    // The check sees this service's container again: a "no container" reason left on its pending row is stale.
    if (p?.recipeHold?.reason === noContainerReason(c.serviceName, c.stackName)) {
      const rest = { ...p };
      delete rest.recipeHold;
      db.updateStack(c.stackName, { pendingUpdate: rest });
    }
    const mine = p?.watcher === 'registry' && p.containerName === c.containerName;
    if (c.state === 'floating-behind' && isSkipped(c)) {
      if (mine) db.clearPendingUpdate(c.stackName, c.serviceName);
      continue;
    }
    if (c.state === 'floating-behind' && c.remoteDigest) {
      // decideUpdateAction's 'ignore' (a held stack only notifies, so it keeps the pending update).
      if (!stack.hold && stack.tier === 'pinned') {
        if (mine) db.clearPendingUpdate(c.stackName, c.serviceName);
        continue;
      }
      if (p && p.containerName !== c.containerName) continue;
      // A watcher's pending update is not replaced, except its jump to another major: that hid the fix within this one
      // (PostgreSQL 16.16 behind "16 -> 19"). The jump comes back once the fix is in (fixBeforeMajor keeps it out until then).
      if (p && p.watcher !== 'registry' && !(p.semverDiff === 'major' && p.currentTag === c.tag && p.newTag !== c.tag)) continue;
      const ev = { containerName: c.containerName, image: c.image, currentTag: c.tag, newTag: c.tag, semverDiff: 'unknown' as const, watcher: 'registry' as const, digest: c.remoteDigest };
      if (p?.digest !== c.remoteDigest) {
        db.updateStack(c.stackName, { pendingUpdate: { serviceName: c.serviceName, containerName: c.containerName, currentTag: c.tag, newTag: c.tag, semverDiff: 'unknown', watcher: 'registry', detectedAt: new Date().toISOString(), digest: c.remoteDigest } });
      }
      // R13 / review r1: auto-minor sends an unclassified update (a new image of a floating tag that does not name its
      // major, 0.3.1) to the agent, as the WUD sync and the webhook do (decideUpdateAction; not imported: watchers.ts imports this file), and auto-all a
      // database whose tag does not say its major (U04). Agent-only sends every
      // update (0.2.2); the agent's update takes this row's digest. The pending update stays too, for the owner's click.
      if (!stack.hold && !stack.operatorStopped && (stack.tier === 'agent-only' || (stack.tier === 'auto-minor' && !namesMajor(c.tag)) || (stack.tier === 'auto-all' && databaseHold(stack, ev))) && !isFailedUpdate(stack, { serviceName: c.serviceName, tag: c.tag, digest: c.remoteDigest })) {
        db.queueAgentUpdate(c.stackName, c.serviceName, ev);
      }
    } else if (mine && (c.state === 'floating-current' || c.state === 'pinned' || c.state === 'unpinnable')) {
      // The container stopped being behind, or stopped floating (the owner pinned a version or a bare digest and upped):
      // a registry pending update kept here would hold the row forever.
      db.clearPendingUpdate(c.stackName, c.serviceName);
    }
  }
}
