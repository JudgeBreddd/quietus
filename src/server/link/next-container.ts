import { z } from 'zod';

/**
 * The container of the next version, made from the one that runs now. Each setting Docker shows is in one of these lists.
 * One that is in none of them, and is set, refuses the update: it is never left out without a word.
 */
const record = z.record(z.string(), z.unknown());
type Rec = z.infer<typeof record>;

/** What an image may bring itself. The same as the old image's: left out, so that the new image's own counts. */
const FROM_IMAGE = ['Cmd', 'Entrypoint', 'Healthcheck', 'WorkingDir', 'User', 'ExposedPorts', 'Volumes', 'StopSignal', 'Shell'];
/** Copied as they are. Env, Labels, Hostname and Image have rules of their own below. */
const CONFIG = ['Domainname', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'Tty', 'OpenStdin', 'StdinOnce', 'NetworkDisabled', 'MacAddress', 'StopTimeout'];
/** What Docker notes about the image or for itself. */
const CONFIG_NOT = ['ArgsEscaped', 'OnBuild'];

const HOST = [
  'Binds', 'Mounts', 'Tmpfs', 'VolumeDriver', 'StorageOpt', 'ReadonlyRootfs', 'ShmSize', 'LogConfig', 'RestartPolicy', 'Init', 'Runtime', 'Isolation', 'Annotations',
  'NetworkMode', 'PortBindings', 'PublishAllPorts', 'Dns', 'DnsOptions', 'DnsSearch', 'ExtraHosts',
  'CapAdd', 'CapDrop', 'Privileged', 'SecurityOpt', 'MaskedPaths', 'ReadonlyPaths', 'GroupAdd', 'Devices', 'DeviceCgroupRules', 'DeviceRequests', 'Sysctls', 'Ulimits', 'OomScoreAdj', 'OomKillDisable',
  'CgroupnsMode', 'Cgroup', 'CgroupParent', 'IpcMode', 'PidMode', 'UTSMode', 'UsernsMode',
  'Memory', 'MemoryReservation', 'MemorySwap', 'MemorySwappiness', 'KernelMemory', 'KernelMemoryTCP', 'NanoCpus', 'CpuShares', 'CpuPeriod', 'CpuQuota', 'CpuRealtimePeriod', 'CpuRealtimeRuntime', 'CpusetCpus', 'CpusetMems', 'CpuCount', 'CpuPercent', 'PidsLimit',
  'BlkioWeight', 'BlkioWeightDevice', 'BlkioDeviceReadBps', 'BlkioDeviceWriteBps', 'BlkioDeviceReadIOps', 'BlkioDeviceWriteIOps', 'IOMaximumIOps', 'IOMaximumBandwidth', 'ConsoleSize',
];
/** Only a note of the command that started it. */
const HOST_NOT = ['ContainerIDFile'];

const NETWORK = ['IPAMConfig', 'Links', 'DriverOpts', 'GwPriority'];
/** What Docker gave it on that network. */
const NETWORK_NOT = ['MacAddress', 'NetworkID', 'EndpointID', 'Gateway', 'IPAddress', 'IPPrefixLen', 'IPv6Gateway', 'GlobalIPv6Address', 'GlobalIPv6PrefixLen', 'DNSNames'];

const unset = (v: unknown): boolean => v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) ? v.every(unset) : typeof v === 'object' && Object.keys(v).length === 0);
const same = (a: unknown, b: unknown): boolean => (unset(a) && unset(b)) || JSON.stringify(a) === JSON.stringify(b);
const pick = (from: Rec, keys: readonly string[]): Rec => Object.fromEntries(keys.filter((k) => from[k] !== null && from[k] !== undefined).map((k) => [k, from[k]]));
function onlyKnown(what: string, from: Rec, known: readonly string[]): void {
  const odd = Object.keys(from).filter((k) => !unset(from[k]) && !known.includes(k));
  if (odd.length) throw new Error(`its container has a setting this version does not know how to copy: ${odd.map((k) => `${what}${k}`).join(', ')}`);
}

/** The parts of `docker container inspect` this reads. */
export const wholeShape = z.object({
  Id: z.string(),
  Name: z.string(),
  Image: z.string(),
  State: z.object({ StartedAt: z.string() }),
  Config: record,
  HostConfig: record,
  Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string() })).nullish(),
  NetworkSettings: z.object({ Networks: z.record(z.string(), record).nullish() }),
});
export type Whole = z.infer<typeof wholeShape>;

const strings = z.array(z.string()).nullish();
const words = z.record(z.string(), z.string()).nullish();

export function nextContainer(old: Whole, oldImage: Rec, image: string): Rec {
  const { Config: c, HostConfig: h } = old;
  onlyKnown('', c, [...FROM_IMAGE, ...CONFIG, ...CONFIG_NOT, 'Env', 'Labels', 'Hostname', 'Image']);
  onlyKnown('', h, [...HOST, ...HOST_NOT, 'AutoRemove', 'Links', 'VolumesFrom']);
  if (h.AutoRemove) throw new Error('it was started with --rm, so Docker deletes it as soon as it stops');
  for (const k of ['Links', 'VolumesFrom']) if (!unset(h[k])) throw new Error(`its container depends on another one (${k})`);
  const mode = String(h.NetworkMode ?? '');
  if (mode.startsWith('container:')) throw new Error('it uses the network of another container');
  // Docker makes a new, empty one for the new container.
  const named = [...(strings.parse(h.Binds) ?? []).map((b) => b.split(':')[0]), ...(z.array(z.object({ Source: z.string().optional() })).nullish().parse(h.Mounts) ?? []).map((m) => m.Source)];
  const loose = (old.Mounts ?? []).find((m) => m.Type === 'volume' && !named.includes(m.Name));
  if (loose) throw new Error(`${loose.Destination} is on a volume without a name, which a new container would not get`);

  const own = pick(c, CONFIG);
  for (const k of FROM_IMAGE) if (!same(c[k], oldImage[k])) own[k] = c[k];
  const [imageEnv, imageLabels] = [strings.parse(oldImage.Env) ?? [], words.parse(oldImage.Labels) ?? {}];
  const hostname = String(c.Hostname ?? '');
  const networks = Object.entries(old.NetworkSettings.Networks ?? {}).map(([name, e]) => {
    onlyKnown(`${name}: `, e, [...NETWORK, ...NETWORK_NOT, 'Aliases']);
    // Docker adds the container's own id as a name; the new one has another.
    const aliases = (strings.parse(e.Aliases) ?? []).filter((a) => !old.Id.startsWith(a));
    return [name, { ...pick(e, NETWORK), ...(aliases.length ? { Aliases: aliases } : {}) }] as const;
  });
  return {
    ...own,
    Image: image,
    Env: (strings.parse(c.Env) ?? []).filter((e) => !imageEnv.includes(e)),
    Labels: Object.fromEntries(Object.entries(words.parse(c.Labels) ?? {}).filter(([k, v]) => imageLabels[k] !== v)),
    // Docker's own choice is the start of the id, or the machine's name on the machine's own network.
    ...(hostname && !old.Id.startsWith(hostname) && mode !== 'host' ? { Hostname: hostname } : {}),
    HostConfig: pick(h, HOST),
    NetworkingConfig: { EndpointsConfig: Object.fromEntries(networks) },
  };
}
