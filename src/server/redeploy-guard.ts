import { ComposeNotStartedError } from './compose-args.js';

/**
 * R03b: a redeploy must leave a container's config as it found it.
 * - containerShape/diffContainerConfig: what a recreate must not change unasked (bind sources, mount targets,
 *   published ports, env names, networks, limits, privileged/cap_add/devices/user; the image only when the job did not ask for a new one).
 * - missingBindSources: bind sources that do not exist, found before `up` (Docker would create an empty folder).
 * Pure: the Docker calls that feed them live in docker.ts.
 */

export interface ContainerShape {
  image: string;
  mounts: string[];
  ports: string[];
  /** Every env name the container has, and the ones its image brings; the diff drops both images' names. */
  envNames: string[];
  imageEnvNames: string[];
  networks: string[];
  /** privileged, cap_add, devices, user: what a wrong compose file would silently lose. */
  security: string[];
  limits: Record<string, number>;
  /** Set when Docker reports the container not running (an exited leftover); its image says nothing about the data. */
  stopped?: true;
}

export interface InspectForShape {
  Config?: { Image?: string; Env?: string[]; User?: string };
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }>;
  HostConfig?: {
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
    Privileged?: boolean;
    CapAdd?: string[] | null;
    Devices?: Array<{ PathOnHost?: string; PathInContainer?: string }> | null;
  } & Partial<Record<(typeof LIMIT_KEYS)[number], number>>;
  NetworkSettings?: { Networks?: Record<string, unknown> | null };
}

const LIMIT_KEYS = ['Memory', 'MemoryReservation', 'MemorySwap', 'NanoCpus', 'CpuShares', 'CpuQuota', 'CpuPeriod', 'PidsLimit', 'ShmSize'] as const;

const envName = (e: string) => e.split('=')[0] ?? e;

/** `imageEnv` is the image's own Config.Env, kept apart so the diff can leave out what either image brings. */
export function containerShape(inspect: InspectForShape, imageEnv: string[] = []): ContainerShape {
  const hc = inspect.HostConfig;
  const limits: Record<string, number> = {};
  for (const k of LIMIT_KEYS) limits[k] = inspect.HostConfig?.[k] ?? 0;
  return {
    image: inspect.Config?.Image ?? '',
    // Anonymous volumes (64-hex names) come from the image's VOLUME lines; a new image may add one.
    mounts: (inspect.Mounts ?? [])
      .filter((m) => !(m.Type === 'volume' && /^[0-9a-f]{64}$/.test(m.Name ?? '')))
      .map((m) => `${m.Type}:${m.Type === 'volume' ? m.Name : m.Source} -> ${m.Destination}`)
      .sort(),
    ports: Object.entries(inspect.HostConfig?.PortBindings ?? {})
      .flatMap(([port, binds]) => (binds ?? []).map((b) => `${b.HostIp ?? ''}:${b.HostPort ?? ''} -> ${port}`))
      .sort(),
    envNames: [...new Set((inspect.Config?.Env ?? []).map(envName))].sort(),
    imageEnvNames: [...new Set(imageEnv.map(envName))].sort(),
    networks: Object.keys(inspect.NetworkSettings?.Networks ?? {}).sort(),
    security: [
      ...(hc?.Privileged ? ['privileged'] : []),
      // Docker accepts NET_ADMIN and CAP_NET_ADMIN as the same capability; compose files and the daemon write either.
      ...(hc?.CapAdd ?? []).map((c) => `cap_add:${c.toUpperCase().replace(/^CAP_/, '')}`),
      ...(hc?.Devices ?? []).map((d) => `device:${d.PathOnHost ?? ''} -> ${d.PathInContainer ?? ''}`),
      ...(inspect.Config?.User ? [`user:${inspect.Config.User}`] : []),
    ].sort(),
    limits,
  };
}

/** Differences between two shapes, one line each; empty when the recreate kept everything. */
export function diffContainerConfig(before: ContainerShape, after: ContainerShape, opts: { ignoreImage: boolean }): string[] {
  const out: string[] = [];
  // An env name either image brings is not the compose file's: a new image may add (or drop) one, even one the
  // compose file also sets (TZ), without that being drift.
  const fromImages = new Set([...before.imageEnvNames, ...after.imageEnvNames]);
  const own = (s: ContainerShape) => s.envNames.filter((n) => !fromImages.has(n));
  const pick = (s: ContainerShape, key: 'mounts' | 'ports' | 'envNames' | 'networks' | 'security') => (key === 'envNames' ? own(s) : s[key]);
  const lists = ['mounts', 'ports', 'envNames', 'networks', 'security'] as const;
  for (const key of lists) {
    const removed = pick(before, key).filter((x) => !pick(after, key).includes(x));
    const added = pick(after, key).filter((x) => !pick(before, key).includes(x));
    if (removed.length || added.length) {
      out.push(`${key}: ${[...removed.map((x) => `- ${x}`), ...added.map((x) => `+ ${x}`)].join(', ')}`);
    }
  }
  for (const k of Object.keys({ ...before.limits, ...after.limits })) {
    if ((before.limits[k] ?? 0) !== (after.limits[k] ?? 0)) out.push(`${k}: ${before.limits[k] ?? 0} -> ${after.limits[k] ?? 0}`);
  }
  if (!opts.ignoreImage && before.image !== after.image) out.push(`image: ${before.image} -> ${after.image}`);
  return out;
}

/** One shape per replica of a service, keyed by replica number. */
export type ServiceShapes = Map<string, ContainerShape>;

/**
 * Per-service comparison across all replicas, matched by replica number. A changed replica count is its own
 * difference; a replica present on one side only is named. Lines carry `replica N:` when the service has more than one.
 */
/**
 * Which listed containers are a compose service's replicas, keyed by replica number (com.docker.compose.container-number,
 * else the id). Two containers with one number (a stale `<id>_app-web-1` left by an interrupted recreate next to
 * `app-web-1`) keep the one with Compose's own name, so the stale copy never stands in for the real replica.
 */
export function replicaKeys(
  list: Array<{ Id: string; Names?: string[]; Labels?: Record<string, string> }>,
  project: string,
  service: string,
): Array<{ id: string; key: string }> {
  const picked = new Map<string, { id: string; canonical: boolean }>();
  for (const c of list) {
    const n = c.Labels?.['com.docker.compose.container-number'];
    const key = n ?? c.Id;
    const canonical = n !== undefined && (c.Names ?? []).some((x) => x === `/${project}-${service}-${n}` || x === `/${project}_${service}_${n}`);
    const prev = picked.get(key);
    if (!prev || (canonical && !prev.canonical)) picked.set(key, { id: c.Id, canonical });
  }
  return [...picked].map(([key, v]) => ({ id: v.id, key }));
}

export function diffServiceShapes(before: ServiceShapes, after: ServiceShapes, opts: { ignoreImage: boolean }): string[] {
  const out: string[] = [];
  if (before.size !== after.size) out.push(`replicas: ${before.size} -> ${after.size}`);
  const many = before.size > 1 || after.size > 1;
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  for (const k of keys) {
    const b = before.get(k);
    const a = after.get(k);
    if (!a) out.push(`replica ${k}: gone after the recreate`);
    else if (!b) out.push(`replica ${k}: new after the recreate`);
    else out.push(...diffContainerConfig(b, a, opts).map((d) => (many ? `replica ${k}: ${d}` : d)));
  }
  return out;
}

export class RedeployDriftError extends Error {
  override name = 'RedeployDriftError';
}

/** `up` refused before it ran: nothing was recreated. */
export class MissingBindSourceError extends ComposeNotStartedError {
  override name = 'MissingBindSourceError';
}

/**
 * Bind sources in a resolved compose config (`docker compose config --format json`) that do not exist (`missing`),
 * and the ones this process cannot judge (`unchecked`). `checkable` says which paths this process sees as the host
 * sees them (inside a container: only the same-path stacks folder, once verified).
 */
export function missingBindSources(
  config: unknown,
  opts: { service?: string; checkable: (p: string) => boolean; exists: (p: string) => boolean },
): { missing: string[]; unchecked: string[] } {
  const services = (config as { services?: Record<string, { volumes?: unknown[] }> } | null)?.services ?? {};
  const missing: string[] = [];
  const unchecked: string[] = [];
  for (const [name, svc] of Object.entries(services)) {
    if (opts.service && name !== opts.service) continue;
    for (const v of svc?.volumes ?? []) {
      const vol = v as { type?: string; source?: string; target?: string };
      if (vol.type !== 'bind' || !vol.source) continue;
      const line = `${name}: ${vol.source} -> ${vol.target ?? '?'}`;
      if (!opts.checkable(vol.source)) unchecked.push(line);
      else if (!opts.exists(vol.source)) missing.push(line);
    }
  }
  return { missing, unchecked };
}
