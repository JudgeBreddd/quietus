/**
 * C01 branch 2: the three network modes of a rehearsal copy (spec-phase-13 § a5). Pure: takes the
 * sealed compose definition (branch 1's output shape, typed structurally here so the branches stay
 * independent) and returns the one for the chosen mode.
 *
 * - sealed: unchanged; one internal network, no way out.
 * - downloads: adds the allowlist proxy (proxy.ts) on the internal network plus one outbound bridge,
 *   and points every service at it with HTTP(S)_PROXY. The services themselves stay internal-only.
 * - open: the internal network is made routable. Refused when any service carries a credential-looking
 *   environment value or the live stack used devices, because a copy that talks to the world with live
 *   credentials or hardware can act on them.
 */
import { NO_HOST_ADDRESS, OFF_LABELS } from './copy-def.js';
import { PROXY_PORT } from './proxy.js';

export type NetworkMode = 'sealed' | 'downloads' | 'open';

type Env = Record<string, string | number | boolean | null> | string[];
interface Service {
  environment?: Env;
  networks?: Record<string, { aliases?: string[] } | null> | string[];
  [key: string]: unknown;
}
interface Compose {
  services: Record<string, Service>;
  networks?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface NetworkModeInput {
  id: string;
  mode: NetworkMode;
  compose: Compose;
  /** Quietus image by digest; the proxy runs `node dist/server/rehearsal/proxy.js` in it. */
  proxyImage: string;
  allow: readonly string[];
  /** True when the live stack had devices (branch 1 reports "dropped devices"). */
  hadDevices?: boolean;
  /** The `rehearsalSecretNames` setting; default DEFAULT_SECRET_NAMES. */
  secretNames?: string;
}

export type NetworkModeResult = { ok: true; compose: Compose } | { ok: false; reason: string };

export const PROXY_SERVICE = 'quietus-proxy';
/** Default of the `rehearsalSecretNames` setting: env name parts that mark a credential (case-insensitive). */
export const DEFAULT_SECRET_NAMES = 'TOKEN|KEY|SECRET|PASSWORD|PASS|PWD|AUTH|CRED|DSN';

/**
 * True when one env entry looks like a credential: its name holds a listed word, its value carries
 * `user:password@`, or its value is a long random-looking token (24+ base64/hex characters mixing letters
 * and digits; a path, which starts with `/`, or a host name, which has dots, never matches).
 * A match only ever makes a copy more closed (open mode refused, the value redacted in reports).
 */
export function looksSecret(name: string, value: string, words: string = DEFAULT_SECRET_NAMES): boolean {
  if (value === '') return false;
  const list = words.split(/[|,\s]+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()[\]\\]/g, '\\$&'));
  if (list.length && new RegExp(list.join('|'), 'i').test(name)) return true;
  if (/[^\s:/@]+:[^\s/@]+@/.test(value)) return true;
  const v = value.trim();
  return !v.startsWith('/') && /^[A-Za-z0-9+/=_-]{24,}$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
}

export function envEntries(env: Env | undefined): [string, string][] {
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => {
      const i = e.indexOf('=');
      return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)];
    });
  }
  return Object.entries(env).map(([k, v]) => [k, v == null ? '' : String(v)]);
}

export const SOCK_SERVICE = 'quietus-sock';
/** Where the sock proxy listens inside its own container; the scratch dir `sockDir` is bound there. */
const SOCK_LISTEN_DIR = '/qsock';
export const SOCK_FILE = 'docker.sock';

/**
 * R1: the GET-only Docker socket (sock-proxy.ts) for services whose live stack mounted docker.sock.
 * The proxy container is the only rehearsal container with the real socket (`:ro`; the method filter is
 * the guard). It has no network at all, a read-only root, and listens in `sockDir` (scratch, rw), whose
 * socket file each listed service gets at its original target. The runner starts this service first and
 * waits for the socket file: Docker refuses a bind whose source does not exist yet.
 */
export function addSockProxy(compose: Compose, id: string, image: string, sockDir: string, users: Record<string, string>): Compose {
  if (compose.services[SOCK_SERVICE]) throw new Error(`service name ${SOCK_SERVICE} is taken`);
  const services: Record<string, Service> = { ...compose.services };
  for (const [svc, target] of Object.entries(users)) {
    const s = services[svc];
    if (!s) continue;
    const volumes = Array.isArray(s.volumes) ? (s.volumes as unknown[]) : [];
    services[svc] = { ...s, volumes: [...volumes, { type: 'bind', source: `${sockDir}/${SOCK_FILE}`, target }] };
  }
  services[SOCK_SERVICE] = {
    image,
    command: ['node', 'dist/server/rehearsal/proxy.js'],
    environment: { QREH_SOCK_LISTEN: `${SOCK_LISTEN_DIR}/${SOCK_FILE}`, QREH_ID: id },
    container_name: `qreh-${id}-sock`,
    network_mode: 'none',
    user: '0:0',
    volumes: [
      { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', read_only: true },
      { type: 'bind', source: sockDir, target: SOCK_LISTEN_DIR },
    ],
    restart: 'no',
    cpus: 0.25,
    mem_limit: '64m',
    pids_limit: 32,
    read_only: true,
    security_opt: ['no-new-privileges:true'],
    cap_drop: ['ALL'],
    labels: { ...OFF_LABELS, 'quietus.rehearsal': id, 'quietus.rehearsal.service': SOCK_SERVICE },
  };
  return { ...compose, services };
}

export function applyNetworkMode(input: NetworkModeInput): NetworkModeResult {
  const { id, mode, compose } = input;
  const net = `qreh-${id}-net`;
  // The input must be branch 1's sealed shape, whatever the mode: one internal network, every service on it alone.
  const nets = Object.keys(compose.networks ?? {});
  const opts = compose.networks?.[net]?.driver_opts as Record<string, unknown> | undefined;
  if (nets.length !== 1 || nets[0] !== net || compose.networks?.[net]?.internal !== true || compose.networks[net].enable_ipv6 !== false || opts?.[NO_HOST_ADDRESS] !== 'true') {
    return { ok: false, reason: `copy must have exactly one network, ${net}, internal with no host address and no IPv6` };
  }
  for (const [svc, s] of Object.entries(compose.services)) {
    const nm = typeof s.network_mode === 'string' ? s.network_mode : undefined;
    const shared = /^service:(.+)$/.exec(nm ?? '')?.[1];
    const ok =
      nm === undefined
        ? !!s.networks && !Array.isArray(s.networks) && Object.keys(s.networks).join() === net
        : !s.networks && (nm === 'none' || (shared !== undefined && shared in compose.services));
    if (!ok) return { ok: false, reason: `${svc}: must be on ${net} only` };
  }

  if (mode === 'sealed') return { ok: true, compose };

  if (mode === 'open') {
    const secrets = Object.entries(compose.services).flatMap(([svc, s]) =>
      envEntries(s.environment).filter(([k, v]) => looksSecret(k, v, input.secretNames)).map(([k]) => `${svc}.${k}`),
    );
    if (secrets.length) return { ok: false, reason: `open network refused: credential-looking environment ${secrets.join(', ')}` };
    if (input.hadDevices) return { ok: false, reason: 'open network refused: the live stack uses devices' };
    // An open copy goes out through its gateway, so its bridge keeps the host address.
    const { driver_opts: _sealedOnly, ...openNet } = compose.networks[net]!;
    return { ok: true, compose: { ...compose, networks: { ...compose.networks, [net]: { ...openNet, internal: false } } } };
  }

  if (compose.services[PROXY_SERVICE]) return { ok: false, reason: `service name ${PROXY_SERVICE} is taken` };
  const out = `qreh-${id}-out`;
  const proxyUrl = `http://${PROXY_SERVICE}:${PROXY_PORT}`;
  // Every name a service can be reached by on the copy's network stays off the proxy.
  const names = Object.entries(compose.services).flatMap(([svc, s]) => [
    svc,
    ...(typeof s.container_name === 'string' ? [s.container_name] : []),
    ...(s.networks && !Array.isArray(s.networks) ? Object.values(s.networks).flatMap((n) => n?.aliases ?? []) : []),
  ]);
  const noProxy = [...new Set(['localhost', '127.0.0.1', ...names])].join(',');
  const services: Record<string, Service> = {};
  for (const [svc, s] of Object.entries(compose.services)) {
    services[svc] = {
      ...s,
      environment: {
        ...Object.fromEntries(envEntries(s.environment)),
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
      },
    };
  }
  services[PROXY_SERVICE] = {
    image: input.proxyImage,
    command: ['node', 'dist/server/rehearsal/proxy.js'],
    environment: { QREH_ALLOW: input.allow.join(','), QREH_PORT: String(PROXY_PORT) },
    container_name: `qreh-${id}-proxy`,
    networks: { [net]: { aliases: [PROXY_SERVICE] }, [out]: null },
    restart: 'no',
    cpus: 0.5,
    mem_limit: '128m',
    pids_limit: 64,
    read_only: true,
    security_opt: ['no-new-privileges:true'],
    cap_drop: ['ALL'],
    labels: { ...OFF_LABELS, 'quietus.rehearsal': id, 'quietus.rehearsal.service': PROXY_SERVICE },
  };
  return {
    ok: true,
    compose: {
      ...compose,
      services,
      networks: { ...compose.networks, [out]: { name: out, labels: { 'quietus.rehearsal': id } } },
    },
  };
}
