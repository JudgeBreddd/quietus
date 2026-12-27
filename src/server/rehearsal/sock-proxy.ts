/**
 * C01 branch 2: a read-only Docker socket for a rehearsal copy whose live stack mounted docker.sock
 * (spec-phase-13 § a5). GET/HEAD on a short list of paths only; list and event calls get a
 * `label=quietus.rehearsal=<id>` filter added, and a container inspect answers 404 unless the
 * container carries this rehearsal's label. Everything else is 403. Node only, no dependency.
 */
import fs from 'node:fs';
import http from 'node:http';

const LABEL = 'quietus.rehearsal';
const PATHS: RegExp[] = [
  /^\/_ping$/,
  /^\/version$/,
  /^\/info$/,
  /^\/events$/,
  /^\/containers\/json$/,
  /^\/containers\/[A-Za-z0-9_.-]+\/json$/,
  /^\/networks$/,
];
/** /networks is label-filtered too: the copy sees its own network only. (Swarm /services and /tasks are gone: unfiltered.) */
const FILTERED = new Set(['/containers/json', '/events', '/networks']);
/** Before API 1.28 the /networks list carried every attached container's name and address. */
const MIN_API = [1, 28] as const;

export type SockDecision =
  | { ok: true; path: string; checkLabel: boolean }
  | { ok: false; status: 403; reason: string };

/** The whole request rule, pure. `url` is the request path with query, as the client sent it. */
export function sockDecision(method: string, url: string, id: string): SockDecision {
  if (method !== 'GET' && method !== 'HEAD') return { ok: false, status: 403, reason: `method ${method} refused` };
  const u = new URL(url, 'http://docker');
  const verMatch = /^\/v(\d+)\.(\d+)(?=\/)/.exec(u.pathname);
  const ver = verMatch?.[0] ?? '';
  if (verMatch) {
    const [maj, min] = [Number(verMatch[1]), Number(verMatch[2])];
    if (maj < MIN_API[0] || (maj === MIN_API[0] && min < MIN_API[1])) return { ok: false, status: 403, reason: `API ${maj}.${min} refused, ${MIN_API.join('.')} or newer` };
  }
  const bare = u.pathname.slice(ver.length);
  if (!PATHS.some((p) => p.test(bare))) return { ok: false, status: 403, reason: `path ${bare} refused` };
  if (FILTERED.has(bare)) {
    let filters: Record<string, unknown> = {};
    const raw = u.searchParams.get('filters');
    if (raw) {
      try {
        filters = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return { ok: false, status: 403, reason: 'bad filters' };
      }
      // JSON, but not a map (null, a number, a string, an array): the label filter below could not be added to it.
      if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return { ok: false, status: 403, reason: 'bad filters' };
    }
    // Every key in Docker's map form ({"status":{"running":true}}), whichever form the caller used: Docker refuses a
    // mix of it and the old list form as "invalid filter" (p15: watchtower sends the map form).
    for (const [k, v] of Object.entries(filters)) {
      filters[k] = Array.isArray(v) ? Object.fromEntries(v.map((x) => [String(x), true])) : v && typeof v === 'object' ? v : {};
    }
    filters.label = { ...(filters.label as Record<string, unknown>), [`${LABEL}=${id}`]: true };
    u.searchParams.set('filters', JSON.stringify(filters));
  }
  return { ok: true, path: `${ver}${bare}${u.search}`, checkLabel: bare.startsWith('/containers/') && bare !== '/containers/json' };
}

/** True when an inspect body belongs to this rehearsal. */
export function inspectAllowed(body: string, id: string): boolean {
  try {
    const labels = (JSON.parse(body) as { Config?: { Labels?: Record<string, string> | null } }).Config?.Labels;
    return labels?.[LABEL] === id;
  } catch {
    return false;
  }
}

/**
 * p15: the note for the owner when a copy asked the Docker socket for something the proxy refused. `log` is the
 * proxy's own output (one JSON line per call, written by startSockProxy). Null when nothing was refused.
 */
export function sockRefusalNote(log: string): string | null {
  const refused = log.split('\n').flatMap((l) => {
    try {
      const e = JSON.parse(l) as { kind?: string; method?: string; url?: string; allowed?: boolean };
      return e.kind === 'docker' && e.allowed === false ? [{ method: String(e.method), url: String(e.url) }] : [];
    } catch {
      return [];
    }
  });
  if (!refused.length) return null;
  const writes = refused.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');
  const first = writes[0];
  // The url is the copy's own request: kept short, and without its query (a filter may carry anything).
  const what = first ? `${writes.length} of them writes (first: ${first.method} ${(first.url.split('?')[0] ?? '').slice(0, 120)})` : 'none of them writes';
  return `docker socket: ${refused.length} call${refused.length === 1 ? '' : 's'} refused on the copy, ${what}; a copy cannot start, stop or change containers`;
}

export interface SockProxyOptions {
  listenPath: string;
  upstreamPath: string;
  id: string;
}

export function startSockProxy(opts: SockProxyOptions): http.Server {
  const server = http.createServer((req, res) => {
    const d = sockDecision(req.method ?? '', req.url ?? '/', opts.id);
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), kind: 'docker', method: req.method, url: req.url, allowed: d.ok, ...(d.ok ? {} : { reason: d.reason }) })}\n`);
    if (!d.ok) {
      res.writeHead(d.status, { 'content-type': 'application/json' }).end(JSON.stringify({ message: d.reason }));
      return;
    }
    const up = http.request({ socketPath: opts.upstreamPath, method: req.method, path: d.path, headers: { host: 'docker' } }, (r) => {
      r.on('error', () => res.destroy());
      if (!d.checkLabel) {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (r.statusCode === 200 && inspectAllowed(body, opts.id)) res.writeHead(200, { 'content-type': 'application/json' }).end(body);
        else res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'no such container' }));
      });
    });
    up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.on('error', () => up.destroy());
    res.on('error', () => up.destroy());
    // A copy that drops an /events stream must not leave dockerd connections piling up behind it.
    res.on('close', () => up.destroy());
    up.end();
  });
  fs.rmSync(opts.listenPath, { force: true });
  // A copy's service may run as any uid; connect() needs write permission on the socket file.
  server.on('listening', () => fs.chmodSync(opts.listenPath, 0o666));
  return server.listen(opts.listenPath);
}
