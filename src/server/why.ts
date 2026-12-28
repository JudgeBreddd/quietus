import type { ContainerWhy, ContainerRecord } from '../shared/types.js';

/** The part of `docker inspect` that says which networks and host ports a container asked for and which it got. */
export interface NetworkView {
  HostConfig?: { NetworkMode?: string; PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null };
  NetworkSettings?: {
    Networks?: Record<string, unknown> | null;
    Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
  };
}

export const NO_NETWORK = 'No network';

/** Host ports the container asked for, once each (IPv4 and IPv6 are one); a random host port has no number to show. */
function wantedPorts(v: NetworkView): Array<{ host: string; container: string }> {
  const seen = new Map<string, { host: string; container: string }>();
  for (const [container, binds] of Object.entries(v.HostConfig?.PortBindings ?? {})) {
    for (const b of binds ?? []) if (b.HostPort) seen.set(`${b.HostPort}->${container}`, { host: b.HostPort, container });
  }
  return [...seen.values()];
}

/**
 * A container that lost its network runs on and Docker calls it healthy, but nobody can reach it (seen when another
 * container held its port while it was recreated). Null when it has one, wants no port, or shares another's network.
 */
export function noNetworkDiagnosis(v: NetworkView): string | null {
  const mode = v.HostConfig?.NetworkMode ?? '';
  if (mode === 'host' || mode === 'none' || mode.startsWith('container:')) return null;
  const networks = v.NetworkSettings?.Networks;
  if (!v.NetworkSettings || Object.keys(networks ?? {}).length) return null;
  const ports = wantedPorts(v).map((p) => p.host);
  if (!ports.length) return null;
  return `${NO_NETWORK}: it runs, but Docker attached it to no network, so port ${ports.join(', ')} is not open. Usually another container held the port when this one started. Free the port or change it, then recreate the stack.`;
}

/** The host port of a listed port (`3010->3000/tcp`), else null. */
const hostPort = (listed: string): string | null => /^(\d+)->/.exec(listed)?.[1] ?? null;
const proto = (port: string): string => port.split('/')[1] ?? 'tcp';

/** What the owner needs to see why a container cannot be reached: its networks, its ports, and who holds a wanted port. */
export function whyOf(ct: ContainerRecord, view: NetworkView, all: readonly ContainerRecord[]): ContainerWhy {
  const mode = view.HostConfig?.NetworkMode ?? '';
  const open = view.NetworkSettings?.Ports ?? {};
  return {
    name: ct.name,
    state: ct.state,
    networks: Object.keys(view.NetworkSettings?.Networks ?? {}),
    sharesNetwork: mode === 'host' || mode === 'none' || mode.startsWith('container:') ? mode : null,
    ports: wantedPorts(view).map((p) => {
      const isOpen = ct.state === 'running' && (open[p.container] ?? []).some((b) => b.HostPort === p.host);
      const holder = isOpen ? undefined : all.find((o) => o.id !== ct.id && o.ports.some((l) => hostPort(l) === p.host && proto(l) === proto(p.container)));
      return { ...p, open: isOpen, heldBy: holder ? { container: holder.name, stack: holder.stackName } : null };
    }),
    diagnosis: ct.diagnosis,
  };
}
