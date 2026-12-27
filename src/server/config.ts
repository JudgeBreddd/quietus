import path from 'node:path';

export interface RuntimeConfig {
  port: number;
  host: string;
  dataDir: string;
  stacksDir: string;
  backupsDir: string;
  dockerSocket: string;
  publicUrl: string;
  trustProxyHeader: string;
  /** How many reverse proxies in front add an X-Forwarded-For entry (QUIETUS_TRUST_PROXY_HOPS); unset = 0, the socket is the client. */
  trustProxyHops?: number;
  dbPath: string;
  /** Update-window scheduler tick; unset = 15 minutes. QUIETUS_WINDOW_TICK_MS, for live checks that need two real ticks. */
  windowTickMs?: number;
}

export function loadConfig(): RuntimeConfig {
  const dataDir = path.resolve(process.env.QUIETUS_DATA_DIR || './data');
  const stacksDir = path.resolve(process.env.QUIETUS_STACKS_DIR || '/stacks');
  const backupsDir = path.resolve(process.env.QUIETUS_BACKUPS_DIR || './backups');
  const port = Number(process.env.QUIETUS_PORT || 8088);
  const tick = Number(process.env.QUIETUS_WINDOW_TICK_MS);
  const trustProxyHeader = (process.env.QUIETUS_TRUST_PROXY_HEADER || '').trim();
  if (trustProxyHeader) {
    console.warn(
      `[quietus] QUIETUS_TRUST_PROXY_HEADER is set: any request carrying a "${trustProxyHeader}" header is logged in as that user. ` +
        'Only safe when nothing but your reverse proxy can reach this port directly. Unset it and restart to turn this off.',
    );
  }
  const hops = Number(process.env.QUIETUS_TRUST_PROXY_HOPS || 0);
  return {
    ...(Number.isInteger(hops) && hops >= 1 && hops <= 10 ? { trustProxyHops: hops } : {}),
    // 1 s to 24 h: over 2^31-1 ms setInterval fires every 1 ms.
    ...(Number.isInteger(tick) && tick >= 1000 && tick <= 86_400_000 ? { windowTickMs: tick } : {}),
    port: Number.isFinite(port) && port > 0 ? port : 8088,
    host: process.env.QUIETUS_HOST || '0.0.0.0',
    dataDir,
    stacksDir,
    backupsDir,
    dockerSocket: process.env.DOCKER_HOST || process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    publicUrl: process.env.QUIETUS_PUBLIC_URL || `http://127.0.0.1:${port}`,
    trustProxyHeader,
    dbPath: path.join(dataDir, 'quietus.db'),
  };
}
