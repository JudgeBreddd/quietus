/**
 * C01 branch 1: build the compose definition of a sealed rehearsal copy from a stack's
 * resolved config (`docker compose config --format json`). Pure: no Docker, no disk.
 *
 * Safety rules held here (spec-phase-13 § a1, § f):
 * - Service keys are an allowlist. Anything else is dropped, and the drop is reported
 *   unless it is a key the copy replaces anyway (ports, labels, restart, ...).
 * - No live mount passes through. docker.sock, /run/dbus, /dev, /sys and /proc are dropped;
 *   every other mount must come from the caller's classification (§ a2) as a bind under the
 *   scratch dir or a `qreh-<id>-` volume. An unclassified mount makes the copy `not rehearsed`.
 * - Every service gets the `qreh-<id>-<service>` name, restart "no", resource caps, the
 *   `quietus.rehearsal=<id>` label, one internal network, and its image by digest.
 */
import path from 'node:path';

export interface ComposeMount {
  type: string;
  source?: string;
  target: string;
  read_only?: boolean;
  [key: string]: unknown;
}

export interface ComposeService {
  image?: string;
  volumes?: ComposeMount[];
  networks?: Record<string, { aliases?: string[] } | null> | string[];
  security_opt?: string[];
  [key: string]: unknown;
}

export interface ComposeConfig {
  name?: string;
  services: Record<string, ComposeService>;
  [key: string]: unknown;
}

export interface CopyDefInput {
  /** Rehearsal id: lower-case letters, digits and dashes. */
  id: string;
  config: ComposeConfig;
  /** service -> image pinned by digest (`repo@sha256:...`) for this run (old digest for the baseline, new for the candidate). */
  images: Record<string, string>;
  /** Absolute host path of this rehearsal's scratch dir; every replacement bind must be inside it. */
  scratchDir: string;
  /** service -> mount target -> the mount the copy uses instead (from mount classification). */
  mounts: Record<string, Record<string, ComposeMount>>;
  /** service -> mounts the copy gets on top (e.g. a database dump in /docker-entrypoint-initdb.d); same rules. */
  extraMounts?: Record<string, ComposeMount[]>;
  limits?: { cpus?: number; memory?: string; pids?: number };
}

export interface CopyDef {
  project: string;
  network: string;
  compose: ComposeConfig;
  /** Things the copy runs without, e.g. "zigbee: dropped devices". */
  dropped: string[];
  /** Non-empty = the result must be `not rehearsed`, with these reasons. */
  notRehearsed: string[];
}

export const REHEARSAL_LABEL = 'quietus.rehearsal';
/**
 * p15: the copy's bridge gets no address on the host. `internal` alone stops routing out, but the host's own
 * listeners (sshd, a live container on the host network) still answer at the bridge's gateway address.
 */
export const NO_HOST_ADDRESS = 'com.docker.network.bridge.inhibit_ipv4';
export const REHEARSAL_PREFIX = 'qreh-';

/** Keys copied as they are. */
const KEEP = new Set([
  'command', 'entrypoint', 'environment', 'working_dir', 'user', 'healthcheck', 'depends_on', 'tmpfs',
  'stop_signal', 'stop_grace_period', 'init', 'shm_size', 'ulimits', 'hostname', 'domainname', 'tty',
  'stdin_open', 'read_only', 'cap_drop', 'links', 'expose', 'platform', 'group_add',
]);
/** Keys the copy rebuilds itself (image, volumes, networks, security_opt) or replaces with its own value. */
const HANDLED = new Set(['image', 'volumes', 'networks', 'security_opt']);
/** Dropped without a report line: the copy sets its own value, or the key means nothing on a sealed network. */
const QUIET = new Set([
  'ports', 'labels', 'container_name', 'restart', 'deploy', 'mem_limit', 'mem_reservation', 'memswap_limit',
  'cpus', 'cpu_shares', 'cpu_quota', 'cpu_period', 'cpuset', 'pids_limit', 'profiles', 'extra_hosts', 'logging',
  'env_file', 'build', 'pull_policy', 'dns', 'dns_search', 'dns_opt', 'mac_address', 'annotations', 'attach',
  'scale', 'develop',
]);
/** Keys that bring host files or other containers' data in a way the copy cannot reproduce yet. */
const NOT_REHEARSABLE = new Set(['secrets', 'configs', 'volumes_from']);
/** Bind sources a copy never gets, at any depth. */
const FORBIDDEN_SOURCES = ['/var/run/docker.sock', '/run/docker.sock', '/run/dbus', '/var/run/dbus', '/dev', '/sys', '/proc'];

// A registry digest (repo@sha256:...) or a local image ID (sha256:...): both name exact bytes, a tag never does.
const DIGEST_REF = /(^|@)sha256:[a-f0-9]{64}$/;
/** No dash at all (ids are generated): with one, id `a` + service `b-c` and id `a-b` + service `c` both give `qreh-a-b-c`. */
const ID = /^[a-z0-9]{1,40}$/;
/** Report wording for the keys a copy runs without (spec § a1): "rehearsed without <thing>". */
const WITHOUT: Record<string, string> = { privileged: 'privileged', devices: 'devices', cap_add: 'added capabilities' };
/** Image labels still apply to a container; these switch the usual updaters and routers off for the copy. */
export const OFF_LABELS = { 'com.centurylinklabs.watchtower.enable': 'false', 'diun.enable': 'false', 'traefik.enable': 'false', 'wud.watch': 'false' };

function isUnder(p: string, dir: string): boolean {
  const rel = path.relative(dir, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Why a host path may never reach a copy, or undefined. "is under X": copy-def drops the mount.
 * "holds X": a bind of /, /var, /run, ... can neither pass nor be dropped safely. Callers check this before
 * measuring, so no `du` ever walks / or the whole RAID.
 */
export function forbiddenSource(src: string): string | undefined {
  const under = FORBIDDEN_SOURCES.find((f) => isUnder(src, f));
  if (under) return `is under ${under}`;
  const holds = FORBIDDEN_SOURCES.find((f) => isUnder(f, src));
  return holds ? `holds ${holds}` : undefined;
}

function aliasesOf(networks: ComposeService['networks']): string[] {
  if (!networks || Array.isArray(networks)) return [];
  return Object.values(networks).flatMap((n) => n?.aliases ?? []);
}

export function buildCopyDefinition(input: CopyDefInput): CopyDef {
  const { id, config, scratchDir } = input;
  if (!ID.test(id)) throw new Error(`invalid rehearsal id "${id}"`);
  if (!path.isAbsolute(scratchDir)) throw new Error(`scratch dir must be absolute: ${scratchDir}`);
  const project = `${REHEARSAL_PREFIX}${id}`;
  const network = `${project}-net`;
  // Per field, so an explicit undefined cannot remove a cap.
  const limits = { cpus: input.limits?.cpus ?? 2, memory: input.limits?.memory ?? '2g', pids: input.limits?.pids ?? 512 };
  // 0 or -1 means "unlimited" to Docker; a cap must be a real cap.
  const memNum = /^(\d+(?:\.\d+)?)[bkmg]?$/i.exec(limits.memory)?.[1];
  if (!(limits.cpus > 0) || !(limits.pids > 0) || !(Number(memNum) > 0)) {
    throw new Error(`rehearsal limits must be above 0: ${JSON.stringify(limits)}`);
  }
  const dropped: string[] = [];
  const notRehearsed: string[] = [];
  const volumes: Record<string, { name: string; external: true }> = {};
  const services: Record<string, ComposeService> = {};

  /** A mount the copy gets: a bind inside the scratch dir, or a `qreh-<id>-<svc>-` volume (declared external). */
  const checked = (svc: string, rep: ComposeMount): ComposeMount => {
    if (rep.type === 'bind') {
      if (!rep.source || !isUnder(path.resolve(rep.source), scratchDir)) {
        throw new Error(`${svc}: replacement bind for ${rep.target} is outside the scratch dir: ${rep.source}`);
      }
    } else if (rep.type === 'volume') {
      if (!rep.source?.startsWith(`${project}-${svc}-`)) {
        throw new Error(`${svc}: replacement volume for ${rep.target} must be named ${project}-${svc}-*: ${rep.source}`);
      }
      volumes[rep.source] = { name: rep.source, external: true };
    } else {
      throw new Error(`${svc}: replacement for ${rep.target} has unsupported type ${rep.type}`);
    }
    return rep;
  };

  for (const [svc, def] of Object.entries(config.services)) {
    const out: ComposeService = {};
    for (const [key, value] of Object.entries(def)) {
      const without = WITHOUT[key];
      if (KEEP.has(key)) out[key] = value;
      else if (NOT_REHEARSABLE.has(key)) notRehearsed.push(`${svc}: uses ${key}`);
      else if (without !== undefined) {
        if (value && !(Array.isArray(value) && value.length === 0)) dropped.push(`${svc}: rehearsed without ${without}`);
      } else if (key === 'pid' || key === 'ipc') {
        dropped.push(value === 'host' ? `${svc}: rehearsed without host ${key}` : `${svc}: dropped ${key}`);
      } else if (key === 'network_mode') {
        const mode = String(value);
        const shared = /^service:(.+)$/.exec(mode)?.[1];
        if (mode === 'host') dropped.push(`${svc}: rehearsed without host network`);
        else if (mode === 'none' || (shared !== undefined && shared in config.services)) out.network_mode = mode;
        else if (mode.startsWith('container:') || shared !== undefined) notRehearsed.push(`${svc}: uses network_mode ${mode}`);
        // bridge / default: replaced by the copy's own network, nothing lost.
      } else if (!HANDLED.has(key) && !QUIET.has(key)) dropped.push(`${svc}: dropped ${key}`);
    }

    // With its key a copy would dial the main Quietus; without it, it would be one with no owner yet, and an `open`
    // rehearsal has a way out.
    const env = def.environment as Record<string, unknown> | string[] | undefined;
    if (Object.keys(Array.isArray(env) ? Object.fromEntries(env.map((e) => e.split('='))) : (env ?? {})).includes('QUIETUS_JOIN'))
      notRehearsed.push(`${svc}: is a helper of another Quietus, and a second one cannot run beside it. Update it without a rehearsal`);

    const image = input.images[svc];
    if (!image || !DIGEST_REF.test(image)) notRehearsed.push(`${svc}: no image digest`);
    else out.image = image;

    const keptOpts = (def.security_opt ?? []).filter((o) => o.startsWith('no-new-privileges'));
    if (keptOpts.length) out.security_opt = keptOpts;
    if ((def.security_opt ?? []).length > keptOpts.length) dropped.push(`${svc}: dropped security_opt`);

    const mounts: ComposeMount[] = [];
    for (const m of def.volumes ?? []) {
      if (m.type === 'tmpfs') {
        mounts.push(m);
        continue;
      }
      const src = m.source ?? '';
      if (m.type === 'bind' && FORBIDDEN_SOURCES.some((f) => isUnder(src, f))) {
        dropped.push(`${svc}: dropped mount ${src}`);
        continue;
      }
      // A bind of /, /var, /run, ... holds a forbidden path: it can neither pass nor be dropped safely.
      const holds = m.type === 'bind' ? FORBIDDEN_SOURCES.find((f) => isUnder(f, src)) : undefined;
      if (holds) {
        notRehearsed.push(`${svc}: mount ${src} holds ${holds}`);
        continue;
      }
      const rep = input.mounts[svc]?.[m.target];
      if (!rep) {
        notRehearsed.push(`${svc}: mount ${m.target} not classified`);
        continue;
      }
      if (rep.target !== m.target) throw new Error(`${svc}: replacement for ${m.target} targets ${rep.target}`);
      mounts.push(checked(svc, rep));
    }
    for (const extra of input.extraMounts?.[svc] ?? []) {
      if (mounts.some((m) => m.target === extra.target)) throw new Error(`${svc}: extra mount ${extra.target} clashes with a mount`);
      mounts.push(checked(svc, extra));
    }
    if (mounts.length) out.volumes = mounts;

    const aliases = aliasesOf(def.networks);
    // A service sharing another copy service's network namespace (or none) must not also list networks.
    if (out.network_mode === undefined) out.networks = { [network]: aliases.length ? { aliases } : null };
    out.container_name = `${project}-${svc}`;
    out.restart = 'no';
    out.cpus = limits.cpus;
    out.mem_limit = limits.memory;
    out.pids_limit = limits.pids;
    out.labels = { ...OFF_LABELS, [REHEARSAL_LABEL]: id, [`${REHEARSAL_LABEL}.service`]: svc };
    services[svc] = out;
  }

  const compose: ComposeConfig = {
    name: project,
    services,
    networks: { [network]: { name: network, internal: true, enable_ipv6: false, driver_opts: { [NO_HOST_ADDRESS]: 'true' }, labels: { [REHEARSAL_LABEL]: id } } },
    ...(Object.keys(volumes).length ? { volumes } : {}),
  };
  return { project, network, compose, dropped, notRehearsed };
}
