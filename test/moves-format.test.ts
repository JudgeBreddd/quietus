import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import YAML from 'yaml';
import { applyMove, postgresMajor } from '../src/server/moves/compose-edit.js';
import { fillPasswords, parseMove } from '../src/server/moves/move.js';

const D = `@sha256:${'a'.repeat(64)}`;
const PG18 = `postgres:18-alpine${D}`;
const pg = { type: 'postgres-major', service: 'db', image: PG18 };
const add = { type: 'add-service', name: 'app-db', engine: 'postgres', image: PG18, database: 'app', user: 'app' };
const env = { type: 'set-env', service: 'app', name: 'DATABASE_URL', value: 'postgres://app:{{password:app-db}}@app-db:5432/app' };
const exp = { type: 'app-export', service: 'app', run: 'node', script: 'x' };
const imp = { type: 'app-import', service: 'app', run: 'node', script: 'y' };
const carry = { type: 'carry', table: 'users', key: ['email'], columns: ['password_digest'], rows: 'existing' };
const move = (...steps: object[]) => ({ v: 1, stack: 's', service: 'app', steps });
const refused = (steps: object[], re: RegExp) => assert.throws(() => parseMove(move(...steps)), re);

describe('parseMove refuses what a move must never carry', () => {
  it('takes the two moves done by hand', () => {
    assert.equal(parseMove(move(pg)).steps.length, 1);
    assert.equal(parseMove(move(add, env, { type: 'drop-mount', service: 'app', target: '/app/db' }, exp, imp, carry)).steps.length, 6);
  });
  for (const key of ['ports', 'privileged', 'cap_add', 'devices', 'network_mode', 'pid', 'volumes', 'command', 'labels']) {
    it(`a helper with ${key}`, () => refused([{ ...add, [key]: key === 'privileged' ? true : ['x'] }], new RegExp(`Unrecognized key.*${key}`)));
  }
  it('an unknown step, and an unknown key on the move', () => {
    refused([{ type: 'exec', service: 'app', cmd: ['sh'] }], /steps\.0\.type/);
    assert.throws(() => parseMove({ ...move(pg), allow: 'all' }), /Unrecognized key/);
  });
  it('an image without a digest, and a helper that is not the official postgres', () => {
    refused([{ ...pg, image: 'postgres:18' }], /digest/);
    refused([{ ...add, image: `evil/postgres:18${D}` }], /official postgres/);
    refused([{ ...add, image: `ghcr.io/library/postgres:18${D}` }], /official postgres/);
  });
  it('a folder path that climbs out, or carries a mount option', () => {
    refused([{ type: 'drop-mount', service: 'app', target: '/app/../etc' }], /\.\./);
    refused([{ type: 'drop-mount', service: 'app', target: '/a:/b' }], /path in the container/);
  });
  it('a password of a helper that is not there, and an unknown placeholder', () => {
    refused([env], /names no helper/);
    refused([add, { ...env, value: '{{secret:x}}' }], /placeholder/);
  });
  it('steps in an order that cannot work', () => {
    refused([add, imp, exp], /before app-import/);
    refused([add, exp], /needs an app-import/);
    refused([exp, imp], /exactly one add-service/);
    refused([add, carry, exp, imp], /carry comes after/);
    refused([pg, pg], /twice/);
  });
  it('fills a password without reading its $ as a pattern', () => assert.equal(fillPasswords('a{{password:x}}b', () => "$&$'"), "a$&$'b"));
});

const COMPOSE = `# my app
services:
  db:
    image: postgres:15-alpine # keep
    environment:
      - POSTGRES_USER=app
    volumes:
      - /data/app-db:/var/lib/postgresql/data
  app:
    image: app:1
    networks: [web]
    depends_on: [db]
    environment:
      - DATABASE_URL=old
      - TZ=UTC
    volumes:
      - ./up:/app/up
      - /data/old:/app/db
networks:
  web: {}
`;
const at = { stackDir: '/stacks/app' };
const parse = (t: string) => YAML.parse(t) as { services: Record<string, Record<string, unknown>> };

describe('applyMove', () => {
  it('Postgres 15 to 18: image, new folder and the new place in the container; the rest is untouched', () => {
    const e = applyMove(COMPOSE, parseMove(move(pg)), at);
    assert.deepEqual(e.folders, [{ service: 'db', from: '/data/app-db', to: '/data/app-db-18' }]);
    const was = parse(COMPOSE);
    was.services.db = { ...was.services.db, image: PG18, volumes: ['/data/app-db-18:/var/lib/postgresql'] };
    assert.deepEqual(parse(e.text), was);
    assert.match(e.text, /^# my app/);
  });
  it('a PGDATA inside its own data folder is dropped with the old folder, in both ways to write it', () => {
    const list = applyMove(COMPOSE.replace('      - POSTGRES_USER=app\n', '      - POSTGRES_USER=app\n      - PGDATA=/var/lib/postgresql/data/pgdata\n'), parseMove(move(pg)), at);
    assert.equal(list.text, applyMove(COMPOSE, parseMove(move(pg)), at).text);
    const map = COMPOSE.replace('      - POSTGRES_USER=app\n', '      POSTGRES_USER: app\n      PGDATA: /var/lib/postgresql/data/pgdata\n');
    assert.deepEqual(parse(applyMove(map, parseMove(move(pg)), at).text).services.db, { image: PG18, environment: { POSTGRES_USER: 'app' }, volumes: ['/data/app-db-18:/var/lib/postgresql'] });
    const only = COMPOSE.replace('POSTGRES_USER=app', 'PGDATA=/var/lib/postgresql/data');
    assert.equal(parse(applyMove(only, parseMove(move(pg)), at).text).services.db?.environment, undefined);
  });
  it('a folder named after the old version gets the new number, not a second one', () => {
    const e = applyMove(COMPOSE.replace('/data/app-db:', '/data/app-db-15:'), parseMove(move(pg)), at);
    assert.equal(e.folders[0]?.to, '/data/app-db-18');
  });
  it('a helper gets no port, no privilege, the app networks, and its password only by name', () => {
    const e = applyMove(COMPOSE, parseMove(move(add, env)), at);
    const s = parse(e.text).services;
    assert.deepEqual(Object.keys(s['app-db'] ?? {}).sort(), ['environment', 'healthcheck', 'image', 'networks', 'restart', 'security_opt', 'volumes']);
    assert.deepEqual(s['app-db']?.networks, ['web']);
    assert.deepEqual(s.app?.environment, ['DATABASE_URL=postgres://app:${APP_DB_PASSWORD}@app-db:5432/app', 'TZ=UTC']);
    assert.deepEqual(s.app?.depends_on, { db: { condition: 'service_started' }, 'app-db': { condition: 'service_healthy' } });
    assert.deepEqual(e.passwordVars, { 'app-db': 'APP_DB_PASSWORD' });
    assert.equal(e.folders[0]?.to, '/stacks/app/app-db-18');
    assert.equal(applyMove(COMPOSE, parseMove(move(add, { type: 'drop-mount', service: 'app', target: '/app/db' })), at).folders[0]?.to, '/data/app-db-18');
  });
  it('a $ the author wrote is text, never a variable of the server', () => {
    const e = applyMove(COMPOSE, parseMove(move({ type: 'set-env', service: 'app', name: 'X', value: '${HOME}' })), at);
    assert.match(e.text, /X=\$\$\{HOME\}/);
  });
  it('drops one mount and keeps the others', () => {
    const e = applyMove(COMPOSE, parseMove(move({ type: 'drop-mount', service: 'app', target: '/app/db' })), at);
    assert.deepEqual(parse(e.text).services.app?.volumes, ['./up:/app/up']);
  });
  it('refuses a downgrade, a missing service, a taken name, its own PGDATA and a YAML alias', () => {
    const no = (text: string, step: object, re: RegExp) => assert.throws(() => applyMove(text, parseMove(move(step)), at), re);
    no(COMPOSE.replace(':15-', ':18-'), pg, /not newer/);
    no(COMPOSE, { ...pg, service: 'gone' }, /not in the compose file/);
    no(COMPOSE, { ...add, name: 'db' }, /already exists/);
    for (const v of ['=/x', '=/var/lib/postgresql/data/../x', '=/var/lib/postgresql/database', '=${WHERE}', '=/var/lib/postgresql/data/${V}', '=', '']) no(COMPOSE.replace('POSTGRES_USER=app', `PGDATA${v}`), pg, /PGDATA/);
    no('services:\n  db: &d\n    image: postgres:15\n  app: *d\n', { type: 'set-image', service: 'app', image: PG18 }, /alias|not in the compose/);
  });
  it('reads the major version from a tag', () => {
    assert.deepEqual(['postgres:15-alpine', 'postgres:16.4', 'pgvector/pgvector:pg17', 'postgres:latest', `postgres:18${D}`].map(postgresMajor), [15, 16, 17, null, 18]);
  });
});
