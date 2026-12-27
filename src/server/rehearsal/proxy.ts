/**
 * C01 branch 2: the allowlist proxy a rehearsal copy uses in `downloads` mode (spec-phase-13 § a5).
 * Node only (node:http, node:net, node:dns), no new dependency.
 *
 * Rules, in order: port 80 or 443 only; the host is on the allowlist (exact, or a subdomain at a dot
 * boundary); DNS is resolved here; any private, loopback, link-local, CGNAT (Tailscale), ULA, multicast
 * or reserved address refuses the request; the connection goes to the resolved IP, so a second DNS
 * answer cannot move it. Every decision is one JSON line on stdout, which the rehearsal report reads.
 *
 * Run as a container command: `node dist/server/rehearsal/proxy.js` with QREH_ALLOW (comma list),
 * QREH_EXACT=1 (no subdomains) and QREH_PORT (default 3128). With QREH_SOCK_LISTEN set it also serves the filtered Docker socket
 * (sock-proxy.ts) for copies whose stack mounted docker.sock.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { startSockProxy } from './sock-proxy.js';

export const PROXY_PORT = 3128;
export const DEFAULT_ALLOW_HOSTS = [
  'pypi.org',
  'files.pythonhosted.org',
  'github.com',
  'objects.githubusercontent.com',
  'plugins.traefik.io',
  'wheels.home-assistant.io',
];

const blocked = new net.BlockList();
for (const [net4, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net4, bits, 'ipv4');
for (const [net6, bits] of [
  // The two NAT64 prefixes, 6to4 and Teredo embed an IPv4 address that may be private.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net6, bits, 'ipv6');
// ::/96 (IPv4-compatible) and ::ffff:0:0/96 (mapped) are matched on the canonical text instead: BlockList
// checks an IPv4 address against IPv6 rules as ::ffff:a.b.c.d, so those two rules would block every IPv4 address.
const EMBEDS_V4 = /^::(ffff:(0:)?)?[0-9a-f]{1,4}(:[0-9a-f]{1,4})?$/; // also ::ffff:0:0/96 (SIIT, IPv4-translated)

/** True for any address a copy must never reach through the proxy. Unparseable counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const addr = mapped ? mapped[1]! : ip;
  const family = net.isIP(addr);
  if (family === 4) return blocked.check(addr, 'ipv4');
  if (family === 6) return blocked.check(addr, 'ipv6') || EMBEDS_V4.test(canonical6(addr));
  return true;
}

function canonical6(addr: string): string {
  try {
    return new URL(`http://[${addr}]`).hostname.slice(1, -1);
  } catch {
    return '::1'; // unparseable (e.g. a zone id): counts as private
  }
}

/**
 * Exact match, or a subdomain at a dot boundary (`evilpypi.org` does not match `pypi.org`). With `exact`
 * (the agent sandbox, QREH_EXACT=1) subdomains do not match either.
 */
export function hostAllowed(host: string, allow: readonly string[], exact = false): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || net.isIP(h)) return false;
  return allow.some((entry) => {
    const e = entry.trim().toLowerCase().replace(/\.$/, '');
    return e !== '' && (h === e || (!exact && h.endsWith(`.${e}`)));
  });
}

export type ProxyDecision = { ok: true; ip: string; ips: string[] } | { ok: false; reason: string };

/** The whole rule, pure: host, port and the addresses DNS gave for the host. */
export function decide(host: string, port: number, addrs: readonly string[], allow: readonly string[], exact = false): ProxyDecision {
  if (port !== 443 && port !== 80) return { ok: false, reason: `port ${port} not allowed` };
  if (!hostAllowed(host, allow, exact)) return { ok: false, reason: 'host not on the allowlist' };
  if (addrs.length === 0) return { ok: false, reason: 'no address' };
  const bad = addrs.find(isPrivateAddress);
  if (bad) return { ok: false, reason: `resolves to a private address ${bad}` };
  // IPv4 first: a host without IPv6 routing would otherwise wait out every v6 address before the first v4 one.
  const ips = [...addrs.filter((a) => net.isIP(a) === 4), ...addrs.filter((a) => net.isIP(a) !== 4)];
  return { ok: true, ip: ips[0]!, ips };
}

export const CONNECT_TRY_MS = 3000;

/**
 * Connect to the first checked address that answers, 3 s each: a CDN name gives several addresses and one
 * dead edge must not fail the request (seen on the live check). Only addresses `decide` passed are tried.
 * Each failed try is logged, so a timeout and a refusal can be told apart.
 */
function connectAny(
  ips: readonly string[],
  port: number,
  done: (sock: net.Socket | undefined) => void,
  onFail: (ip: string, why: string) => void,
  i = 0,
): void {
  const ip = ips[i];
  if (ip === undefined) {
    done(undefined);
    return;
  }
  const s = net.connect({ host: ip, port, timeout: CONNECT_TRY_MS });
  let moved = false;
  const next = (why: string) => {
    if (moved) return;
    moved = true;
    s.destroy();
    onFail(ip, why);
    connectAny(ips, port, done, onFail, i + 1);
  };
  s.once('error', (err: NodeJS.ErrnoException) => next(err.code ?? err.message));
  s.once('timeout', () => next('timeout'));
  s.once('connect', () => {
    moved = true;
    s.setTimeout(0);
    done(s);
  });
}

export interface ProxyOptions {
  allow: readonly string[];
  /** Hosts must match an entry exactly, no subdomains. */
  exact?: boolean;
  /** Resolves a host to its addresses; tests stub it. */
  lookup?: (host: string) => Promise<string[]>;
  log?: (entry: Record<string, unknown>) => void;
}

async function defaultLookup(host: string): Promise<string[]> {
  return (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

async function resolveAndDecide(host: string, port: number, opts: ProxyOptions): Promise<ProxyDecision> {
  if (!hostAllowed(host, opts.allow, opts.exact)) return { ok: false, reason: 'host not on the allowlist' };
  let addrs: string[];
  try {
    addrs = await (opts.lookup ?? defaultLookup)(host);
  } catch (err) {
    return { ok: false, reason: `dns: ${(err as Error).message}` };
  }
  return decide(host, port, addrs, opts.allow, opts.exact);
}

export function createAllowlistProxy(opts: ProxyOptions): http.Server {
  const log = opts.log ?? ((e) => process.stdout.write(`${JSON.stringify(e)}\n`));
  const note = (kind: string, host: string, port: number, d: ProxyDecision) =>
    log({ at: new Date().toISOString(), kind, host, port, allowed: d.ok, ...(d.ok ? { ip: d.ip } : { reason: d.reason }) });

  // Plain HTTP: the client sends an absolute URL.
  const server = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('absolute URL required\n');
      return;
    }
    const port = Number(url.port || 80);
    const d = url.protocol === 'http:' ? await resolveAndDecide(url.hostname, port, opts) : { ok: false as const, reason: 'not http' };
    note('http', url.hostname, port, d);
    if (!d.ok) {
      res.writeHead(403).end(`refused: ${d.reason}\n`);
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = http.request({ host: d.ip, port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (r) => {
      r.on('error', () => res.destroy());
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end('upstream error\n')));
    req.on('error', () => up.destroy());
    res.on('error', () => up.destroy());
    // The client went away (or the answer is done): never leave the upstream connection open behind it.
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  // HTTPS: CONNECT host:port, then a raw tunnel to the resolved IP.
  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '');
    const host = m?.[1] ?? '';
    const port = Number(m?.[2] ?? 0);
    const d = m ? await resolveAndDecide(host, port, opts) : { ok: false as const, reason: 'bad CONNECT target' };
    note('connect', host, port, d);
    if (!d.ok) {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nrefused: ${d.reason}\n`);
      return;
    }
    connectAny(d.ips, port, (up) => {
      if (!up) {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      up.on('error', () => client.destroy());
      up.on('close', () => client.destroy());
      client.on('close', () => up.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    }, (ip, why) => log({ at: new Date().toISOString(), kind: 'connect-try', host, port, ip, failed: why }));
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.QREH_ALLOW !== undefined) {
    const allow = process.env.QREH_ALLOW.split(',').map((h) => h.trim()).filter(Boolean);
    createAllowlistProxy({ allow, exact: process.env.QREH_EXACT === '1' }).listen(Number(process.env.QREH_PORT || PROXY_PORT), '0.0.0.0');
  }
  if (process.env.QREH_SOCK_LISTEN && process.env.QREH_ID) {
    startSockProxy({
      listenPath: process.env.QREH_SOCK_LISTEN,
      upstreamPath: process.env.QREH_SOCK_UPSTREAM || '/var/run/docker.sock',
      id: process.env.QREH_ID,
    });
  }
}
