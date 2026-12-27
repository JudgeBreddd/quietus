import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export interface ExtractedHousePatterns {
  scannedStacks: number;
  restartPolicy: string;
  externalNetworks: string[];
  commonEnv: Record<string, string>;
  hasSablier: boolean;
  hasTraefik: boolean;
  hasDiun: boolean;
  volumeBasePrefix: string | null;
}

/**
 * Scans existing compose files in stacksDir to learn the user's real house conventions
 * (external networks, Sablier/Traefik/DIUN labels, TZ/PUID/PGID, restart policy, volume base)
 * without hardcoding any host-specific paths.
 */
export function extractHousePatterns(stacksDir: string): ExtractedHousePatterns {
  const result: ExtractedHousePatterns = {
    scannedStacks: 0,
    restartPolicy: 'unless-stopped',
    externalNetworks: [],
    commonEnv: {},
    hasSablier: false,
    hasTraefik: false,
    hasDiun: false,
    volumeBasePrefix: null,
  };

  if (!fs.existsSync(stacksDir)) return result;

  const netCounts = new Map<string, number>();
  const tzCounts = new Map<string, number>();
  const volPrefixCounts = new Map<string, number>();
  const restartCounts = new Map<string, number>();

  for (const entry of fs.readdirSync(stacksDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidates = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
    const composePath = candidates.map((c) => path.join(stacksDir, entry.name, c)).find((p) => fs.existsSync(p));
    if (!composePath) continue;

    try {
      const parsed = YAML.parse(fs.readFileSync(composePath, 'utf8')) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') continue;
      result.scannedStacks++;

      const networks = parsed.networks as Record<string, Record<string, unknown>> | undefined;
      if (networks && typeof networks === 'object') {
        for (const [netName, netDef] of Object.entries(networks)) {
          if (netDef && netDef.external) {
            netCounts.set(netName, (netCounts.get(netName) ?? 0) + 1);
          }
        }
      }

      const services = parsed.services as Record<string, Record<string, unknown>> | undefined;
      if (!services || typeof services !== 'object') continue;

      for (const svc of Object.values(services)) {
        if (!svc || typeof svc !== 'object') continue;
        if (typeof svc.restart === 'string') {
          restartCounts.set(svc.restart, (restartCounts.get(svc.restart) ?? 0) + 1);
        }

        const labels = svc.labels;
        const labelLines = Array.isArray(labels)
          ? labels.map(String)
          : labels && typeof labels === 'object'
            ? Object.entries(labels as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`)
            : [];
        for (const l of labelLines) {
          if (l.startsWith('sablier.')) result.hasSablier = true;
          if (l.startsWith('traefik.')) result.hasTraefik = true;
          if (l.startsWith('diun.')) result.hasDiun = true;
        }

        const env = svc.environment;
        const envEntries: Array<[string, string]> = Array.isArray(env)
          ? env
              .map(String)
              .filter((s) => s.includes('='))
              .map((s) => {
                const i = s.indexOf('=');
                return [s.slice(0, i), s.slice(i + 1)];
              })
          : env && typeof env === 'object'
            ? Object.entries(env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
            : [];
        for (const [k, v] of envEntries) {
          if (k === 'TZ' && v) tzCounts.set(v, (tzCounts.get(v) ?? 0) + 1);
          if ((k === 'PUID' || k === 'PGID') && v) result.commonEnv[k] = v;
        }

        const volumes = Array.isArray(svc.volumes) ? svc.volumes.map(String) : [];
        for (const v of volumes) {
          const hostPart = v.split(':')[0] ?? '';
          if (hostPart.startsWith('/') && !hostPart.startsWith('/var/run/docker.sock')) {
            const parts = hostPart.split('/').filter(Boolean);
            if (parts.length >= 3) {
              const prefix = '/' + parts.slice(0, -1).join('/');
              volPrefixCounts.set(prefix, (volPrefixCounts.get(prefix) ?? 0) + 1);
            }
          }
        }
      }
    } catch {
      // Skip unparseable compose files
    }
  }

  const topKey = (m: Map<string, number>): string | null =>
    [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  result.restartPolicy = topKey(restartCounts) ?? 'unless-stopped';
  const topTz = topKey(tzCounts);
  if (topTz) result.commonEnv.TZ = topTz;
  result.externalNetworks = [...netCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([n]) => n);
  result.volumeBasePrefix = topKey(volPrefixCounts);
  return result;
}

export function buildComposeFromPatterns(patterns: ExtractedHousePatterns, includeIngressLabels: boolean): string {
  const labels: string[] = [];
  if (includeIngressLabels && patterns.hasSablier) {
    labels.push('      - sablier.enable=true', '      - sablier.group={{STACK_NAME}}');
  }
  if (includeIngressLabels && patterns.hasTraefik) {
    labels.push('      - traefik.enable=true');
  }

  const envLines = Object.entries(patterns.commonEnv).map(([k, v]) => `      ${k}: "${v}"`);
  const volHost = patterns.volumeBasePrefix ? `${patterns.volumeBasePrefix}/{{STACK_NAME}}` : './data';
  const primaryNet = includeIngressLabels ? patterns.externalNetworks[0] : undefined;

  const lines: string[] = [
    'services:',
    '  {{STACK_NAME}}:',
    '    image: {{IMAGE}}',
    '    container_name: {{STACK_NAME}}',
    `    restart: ${patterns.restartPolicy}`,
  ];
  if (labels.length > 0) {
    lines.push('    labels:', ...labels);
  }
  if (envLines.length > 0) {
    lines.push('    environment:', ...envLines);
  }
  lines.push('    volumes:', `      - ${volHost}:/data`);
  if (includeIngressLabels) {
    lines.push('    ports:', '      - "8080:8080"');
  }
  if (primaryNet) {
    lines.push('    networks:', `      - ${primaryNet}`, '', 'networks:', `  ${primaryNet}:`, '    external: true');
  }
  return lines.join('\n') + '\n';
}
