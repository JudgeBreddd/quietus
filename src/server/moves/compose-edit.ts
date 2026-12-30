/**
 * 0.3.0: a move applied to a compose text. The YAML document is edited in place, so the owner's comments and order stay.
 * Nothing the author wrote becomes a mount, a port or a privilege: the folders, the healthcheck and the password name of a
 * helper are made here.
 */
import path from 'node:path';
import YAML from 'yaml';
import { type Move, fillPasswords } from './move.js';

export interface FolderMove {
  service: string;
  /** Where the data is now; null for a helper (there was none). */
  from: string | null;
  to: string;
}
export interface MoveEdit {
  text: string;
  /** New folders, none of which may exist yet. */
  folders: FolderMove[];
  /** helper -> the variable in `.env` that holds its password. */
  passwordVars: Record<string, string>;
}

/** The major version in a postgres tag (`postgres:18-alpine`, `postgres:16.4`); null when the tag does not start with one. */
export function postgresMajor(image: string): number | null {
  const tag = /:([^:@/]+)(?:@.*)?$/.exec(image)?.[1] ?? '';
  const m = /^(?:pg)?(\d{1,2})(?:[.-]|$)/.exec(tag);
  return m ? Number(m[1]) : null;
}
/** Since 18 the image keeps its data one level lower and refuses a mount at the old place. */
export const postgresDataDir = (major: number): string => (major >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data');

interface Vol { index: number; source: string; target: string }

/** Host folder and container path of each bind of a service, in the short or the long form. */
function binds(doc: YAML.Document, svc: string, stackDir: string): Vol[] {
  const node = doc.getIn(['services', svc, 'volumes']);
  if (!YAML.isSeq(node)) return [];
  return node.items.flatMap((item, index) => {
    const v = YAML.isMap(item) ? (item.toJSON() as { type?: string; source?: string; target?: string }) : String(YAML.isScalar(item) ? item.value : item);
    const [source, tgt] = typeof v === 'string' ? v.split(':') : [v.source, v.target];
    if (!source || !tgt || !/^[./~]/.test(source) || source.startsWith('~')) return [];
    return [{ index, source: path.resolve(stackDir, source), target: tgt.replace(/\/+$/, '') || '/' }];
  });
}

function setMount(doc: YAML.Document, svc: string, v: Vol, source: string, target: string): void {
  const at = ['services', svc, 'volumes', v.index];
  if (YAML.isMap(doc.getIn(at))) {
    doc.setIn([...at, 'source'], source);
    doc.setIn([...at, 'target'], target);
    return;
  }
  const mode = String(doc.getIn(at)).split(':')[2];
  doc.setIn(at, [source, target, ...(mode ? [mode] : [])].join(':'));
}

function setEnv(doc: YAML.Document, svc: string, name: string, value: string): void {
  const at = ['services', svc, 'environment'];
  const env = doc.getIn(at);
  if (YAML.isSeq(env)) {
    const i = env.items.findIndex((x) => String(YAML.isScalar(x) ? x.value : x).split('=')[0] === name);
    if (i >= 0) doc.setIn([...at, i], `${name}=${value}`);
    else env.add(doc.createNode(`${name}=${value}`));
  } else doc.setIn([...at, name], value);
}

/**
 * A PGDATA inside the service's own data folder only names a subfolder. The move drops it: the new image keeps its data in
 * the new folder by itself. Any other PGDATA (another place, a variable) stays refused: the data may be elsewhere.
 */
function dropOwnPgdata(doc: YAML.Document, svc: string, target: string): void {
  const at = ['services', svc, 'environment'];
  const env = doc.getIn(at);
  const text = (x: unknown): string => String(YAML.isScalar(x) ? x.value : x);
  let value: string | null = null;
  if (YAML.isMap(env) && env.has('PGDATA')) value = text(env.get('PGDATA'));
  else if (YAML.isSeq(env)) {
    const own = env.items.map(text).filter((x) => x.split('=')[0]?.trim() === 'PGDATA');
    if (own.length === 1) value = own[0]?.slice('PGDATA='.length) ?? '';
    else if (own.length) value = '';
  }
  if (value === null) {
    // Named in a way this does not read (a merge, a nested alias): not ours to guess.
    if (JSON.stringify(env ?? '').includes('PGDATA')) throw new Error(`${svc}: sets PGDATA itself; Quietus cannot tell where the new data goes`);
    return;
  }
  const dir = path.posix.normalize(value).replace(/\/+$/, '');
  if (value.includes('$') || (dir !== target && !dir.startsWith(`${target}/`))) throw new Error(`${svc}: sets PGDATA to a place outside its data folder; Quietus cannot tell where the new data goes`);
  if (YAML.isMap(env)) env.delete('PGDATA');
  else if (YAML.isSeq(env)) env.items = env.items.filter((x) => text(x).split('=')[0]?.trim() !== 'PGDATA');
  if ((YAML.isMap(env) || YAML.isSeq(env)) && !env.items.length) doc.deleteIn(at);
}

export const passwordVar = (helper: string): string => `${helper.replaceAll('-', '_').toUpperCase()}_PASSWORD`;

/** Compose reads `$` as the start of a variable; what the author wrote is text, only our own `${VAR}` is one. */
const literal = (v: string): string => v.replaceAll('$', '$$$$');

export function applyMove(text: string, move: Move, o: { stackDir: string }): MoveEdit {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error(`the compose file does not parse: ${doc.errors[0]?.message}`);
  const parsed = YAML.parseDocument(text);
  const folders: FolderMove[] = [];
  const passwordVars: Record<string, string> = {};
  const need = (svc: string): void => {
    if (!YAML.isMap(doc.getIn(['services', svc]))) throw new Error(`service ${svc} is not in the compose file`);
    // An anchor or a merge would carry an edit to a service nobody named.
    if (YAML.isAlias(doc.getIn(['services', svc], true)) || YAML.isAlias(doc.getIn(['services', svc, 'volumes'], true)) || YAML.isAlias(doc.getIn(['services', svc, 'environment'], true)) || doc.hasIn(['services', svc, '<<'])) {
      throw new Error(`service ${svc} shares its settings with another through a YAML alias; Quietus does not edit that`);
    }
  };
  for (const s of move.steps) {
    if (s.type === 'postgres-major') {
      need(s.service);
      const old = postgresMajor(String(doc.getIn(['services', s.service, 'image']) ?? ''));
      const neu = postgresMajor(s.image);
      if (!old || !neu) throw new Error(`${s.service}: the Postgres major version cannot be read from the image tag`);
      if (neu <= old) throw new Error(`${s.service}: ${neu} is not newer than ${old}`);
      const data = binds(doc, s.service, o.stackDir).filter((b) => b.target === postgresDataDir(old) || b.target === '/var/lib/postgresql');
      const only = data[0];
      if (!only || data.length !== 1) throw new Error(`${s.service}: expected one data folder of its own, found ${data.length}`);
      const to = `${only.source.replace(/-\d{1,2}$/, '')}-${neu}`;
      dropOwnPgdata(doc, s.service, only.target);
      setMount(doc, s.service, only, to, postgresDataDir(neu));
      doc.setIn(['services', s.service, 'image'], s.image);
      folders.push({ service: s.service, from: only.source, to });
    } else if (s.type === 'add-service') {
      if (doc.hasIn(['services', s.name])) throw new Error(`service ${s.name} already exists`);
      const major = postgresMajor(s.image);
      if (!major) throw new Error(`${s.name}: the Postgres major version cannot be read from the image tag`);
      need(move.service);
      // Beside the app's own data: next to the folder it stops using, else next to its first one.
      const dropped = move.steps.flatMap((x) => (x.type === 'drop-mount' ? [x.target.replace(/\/+$/, '')] : []));
      const own = binds(parsed, move.service, o.stackDir);
      const beside = own.find((b) => dropped.includes(b.target)) ?? own[0];
      const to = path.join(beside ? path.dirname(beside.source) : o.stackDir, `${s.name}-${major}`);
      const v = passwordVar(s.name);
      passwordVars[s.name] = v;
      doc.setIn(['services', s.name], doc.createNode({
        image: s.image,
        environment: { POSTGRES_DB: s.database, POSTGRES_USER: s.user, POSTGRES_PASSWORD: `\${${v}:?set ${v} in .env}` },
        volumes: [`${to}:${postgresDataDir(major)}`],
        healthcheck: { test: ['CMD', 'pg_isready', '-U', s.user, '-d', s.database], interval: '10s', timeout: '5s', retries: 10 },
        security_opt: ['no-new-privileges:true'],
        restart: 'unless-stopped',
      }));
      // The helper joins the app's networks, so its name resolves for the app and for nothing else new.
      const nets = doc.getIn(['services', move.service, 'networks']);
      const names = YAML.isSeq(nets) ? (nets.toJSON() as string[]) : YAML.isMap(nets) ? Object.keys(nets.toJSON() as object) : [];
      if (names.length) doc.setIn(['services', s.name, 'networks'], doc.createNode(names));
      const deps = doc.getIn(['services', move.service, 'depends_on']);
      if (YAML.isSeq(deps)) doc.setIn(['services', move.service, 'depends_on'], doc.createNode(Object.fromEntries((deps.toJSON() as string[]).map((d) => [d, { condition: 'service_started' }]))));
      doc.setIn(['services', move.service, 'depends_on', s.name], doc.createNode({ condition: 'service_healthy' }));
      folders.push({ service: s.name, from: null, to });
    } else if (s.type === 'set-image') {
      need(s.service);
      doc.setIn(['services', s.service, 'image'], s.image);
    } else if (s.type === 'set-env') {
      need(s.service);
      setEnv(doc, s.service, s.name, fillPasswords(literal(s.value), (h) => `\${${passwordVars[h]}}`));
    } else if (s.type === 'drop-mount') {
      need(s.service);
      const v = binds(doc, s.service, o.stackDir).find((b) => b.target === s.target.replace(/\/+$/, ''));
      if (!v) throw new Error(`${s.service} has no folder at ${s.target}`);
      doc.deleteIn(['services', s.service, 'volumes', v.index]);
    } else if ('service' in s) need(s.service);
  }
  for (const [i, f] of folders.entries()) if (folders.some((g, j) => j !== i && g.to === f.to)) throw new Error(`two services would share the new folder ${f.to}`);
  return { text: doc.toString({ lineWidth: 0 }), folders, passwordVars };
}
