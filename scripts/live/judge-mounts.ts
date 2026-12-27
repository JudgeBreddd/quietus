// Judges the mounts of the agent sandbox from `docker inspect` (T03). Used by check-agent-sandbox.sh as
//   node scripts/live/judge-mounts.ts <inspect.json> <work-prefix> <backups-dir>
// (plain erasable TypeScript, so node runs it as is) and by test/live-judge-mounts.test.ts with doctored JSON.
// The only mount allowed is the run's own read-only /work bind (under <work-prefix>), plus tmpfs. One more item,
// `security`, reads HostConfig: privileged, added capabilities, devices, the host's PID or network namespace all fail.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface MountResult { ok: boolean; name: string; detail: string }
interface Mount { Type?: string; Source?: string; Destination?: string; RW?: boolean }

const show = (m: Mount) => `${m.Type ?? '?'} ${m.Source ?? ''}:${m.Destination ?? ''}:${m.RW ? 'rw' : 'ro'}`;

interface HostConfig { Privileged?: boolean; CapAdd?: string[] | null; Devices?: unknown[] | null; PidMode?: string; NetworkMode?: string }

export function judgeSecurity(inspect: unknown): MountResult {
  const hc = Array.isArray(inspect) ? (inspect[0] as { HostConfig?: HostConfig } | undefined)?.HostConfig : undefined;
  if (!hc) return { ok: false, name: 'security', detail: 'no HostConfig in the inspect output' };
  const bad = [
    hc.Privileged ? 'Privileged' : '',
    hc.CapAdd?.length ? `CapAdd ${hc.CapAdd.join(',')}` : '',
    hc.Devices?.length ? `Devices x${hc.Devices.length}` : '',
    hc.PidMode === 'host' ? 'PidMode=host' : '',
    hc.NetworkMode === 'host' ? 'NetworkMode=host' : '',
  ].filter(Boolean);
  return { ok: bad.length === 0, name: 'security', detail: bad.length ? bad.join(', ') : 'not privileged, no added capabilities or devices, own PID and network namespace' };
}

export function judgeMounts(inspect: unknown, workPrefix: string, backupsDir: string): MountResult[] {
  const first = Array.isArray(inspect) ? (inspect[0] as { Mounts?: Mount[] } | undefined) : undefined;
  const mounts = first?.Mounts;
  if (!Array.isArray(mounts)) {
    return ['mount.docker-sock', 'mount.backups', 'mount.only-work'].map((name) => ({ ok: false, name, detail: 'no Mounts in the inspect output' }));
  }
  const sock = mounts.filter((m) => m.Destination === '/var/run/docker.sock' || /docker\.sock/.test(m.Source ?? ''));
  const bk = mounts.filter((m) => m.Destination === '/backups' || (m.Source ?? '').startsWith(backupsDir));
  const other = mounts.filter((m) => {
    if (m.Type === 'tmpfs') return false;
    const ownWork = m.Type === 'bind' && m.Destination === '/work' && m.RW === false && (m.Source ?? '').startsWith(workPrefix);
    return !ownWork;
  });
  return [
    { ok: sock.length === 0, name: 'mount.docker-sock', detail: sock.length ? `mounted: ${sock.map(show).join(', ')}` : 'no Docker socket mounted' },
    { ok: bk.length === 0, name: 'mount.backups', detail: bk.length ? `mounted: ${bk.map(show).join(', ')}` : 'no backups folder mounted' },
    { ok: other.length === 0, name: 'mount.only-work', detail: other.length ? `other mounts: ${other.map(show).join(', ')}` : "only the run's own read-only /work" },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, workPrefix, backupsDir] = process.argv.slice(2);
  if (!file || !workPrefix || !backupsDir) {
    console.error('usage: judge-mounts.ts <inspect.json> <work-prefix> <backups-dir>');
    process.exit(2);
  }
  const inspect: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const r of [...judgeMounts(inspect, workPrefix, backupsDir), judgeSecurity(inspect)]) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}\t${r.name}\t${r.detail}`);
  }
}
