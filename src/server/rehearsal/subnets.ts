/**
 * Rehearsal networks get an explicit small subnet from Quietus's own pool (setting `rehearsalSubnetPool`),
 * never one of Docker's default address pools: a host with many stacks can have those all used up, and
 * changing them needs a Docker restart. Allocation reads the subnets every existing network uses (not a
 * counter in the database), so a network left behind by a crash is simply skipped until the sweep removes it.
 */

/** Default pool: outside Docker's defaults (172.17/16-172.31/16, 192.168/16), Tailscale (100.64/10) and the usual LANs. */
export const DEFAULT_SUBNET_POOL = '10.213.0.0/16';
/** /27: 30 addresses, room for the biggest stack copy plus its proxy. */
export const SUBNET_PREFIX = 27;

function parseCidr(cidr: string): { base: number; bits: number } | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr.trim());
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (o.some((x) => x > 255) || bits > 32) return null;
  const ip = (((o[0] ?? 0) << 24) | ((o[1] ?? 0) << 16) | ((o[2] ?? 0) << 8) | (o[3] ?? 0)) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (ip & mask) >>> 0, bits };
}

/** Is this IPv4 address inside one of these subnets (CIDR)? Junk on either side is no. */
export function inSubnets(ip: string, subnets: readonly string[]): boolean {
  const a = parseCidr(ip + '/32');
  return a !== null && subnets.some((s) => {
    const n = parseCidr(s);
    return n !== null && a.base >= n.base && a.base < n.base + 2 ** (32 - n.bits);
  });
}

const fmt = (n: number, bits: number): string => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}/${bits}`;
const size = (bits: number): number => 2 ** (32 - bits);
const overlaps = (a: { base: number; bits: number }, b: { base: number; bits: number }): boolean =>
  a.base < b.base + size(b.bits) && b.base < a.base + size(a.bits);

/**
 * `count` free /27s from `pool`, skipping every subnet that overlaps one in `inUse` (IPv6 and junk are ignored).
 * Throws with a plain message when the pool is not a valid IPv4 range or has too few free subnets.
 */
export function allocateSubnets(pool: string, inUse: readonly string[], count: number, prefix = SUBNET_PREFIX): string[] {
  const p = parseCidr(pool);
  if (!p || p.bits > prefix) throw new Error(`rehearsal subnet pool "${pool}" is not an IPv4 range of /${prefix} or larger`);
  const used = inUse.map(parseCidr).filter((u): u is { base: number; bits: number } => u !== null);
  const out: string[] = [];
  const total = size(p.bits) / size(prefix);
  for (let i = 0; i < total && out.length < count; i++) {
    const c = { base: p.base + i * size(prefix), bits: prefix };
    if (!used.some((u) => overlaps(u, c))) out.push(fmt(c.base, prefix));
  }
  if (out.length < count) {
    throw new Error(`rehearsal subnet pool ${pool} is full: ${count} /${prefix} needed, ${out.length} free; remove old qreh- networks or widen the pool setting`);
  }
  return out;
}

/** Gives every network of a copy definition its own subnet (`ipam.config`), in name order. */
export function assignSubnets<C extends { networks?: Record<string, Record<string, unknown>> }>(compose: C, subnets: readonly string[]): C {
  const names = Object.keys(compose.networks ?? {}).sort();
  if (names.length > subnets.length) throw new Error(`${names.length} networks, ${subnets.length} subnets`);
  const networks = Object.fromEntries(names.map((n, i) => [n, { ...compose.networks?.[n], ipam: { driver: 'default', config: [{ subnet: subnets[i] }] } }]));
  return { ...compose, networks };
}

/**
 * IPv4 routes of the host from `/proc/net/route` (read by a `--network host` helper): a LAN or VPN route that
 * Docker does not know about must not get a rehearsal subnet either. Hex fields are little-endian; the
 * default route (0.0.0.0/0) is left out, or nothing would ever be free.
 */
export function parseProcRoute(text: string): string[] {
  const ip = (hex: string): number => {
    const n = Number.parseInt(hex, 16) >>> 0;
    return (((n & 255) << 24) | (((n >>> 8) & 255) << 16) | (((n >>> 16) & 255) << 8) | (n >>> 24)) >>> 0;
  };
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 8 && /^[0-9A-Fa-f]{8}$/.test(f[1] ?? '') && /^[0-9A-Fa-f]{8}$/.test(f[7] ?? ''))
    .map((f) => ({ dest: ip(f[1] ?? ''), mask: ip(f[7] ?? '') }))
    .filter((r) => r.mask !== 0)
    .map((r) => fmt(r.dest, Math.clz32(~r.mask))); // prefix length = leading ones of the mask
}

/** Subnets of every Docker network, from `docker network inspect` JSON. */
export function subnetsInUse(inspect: readonly { IPAM?: { Config?: { Subnet?: string }[] | null } }[]): string[] {
  return inspect.flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '').filter(Boolean));
}
