// C04 data check: Postgres row counts per table, else file count and bytes per writable mount; anything else is "not proven".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareData, dataSnapshot } from '../src/server/data-check.js';
import type { StackRecord } from '../src/shared/types.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

type Exec = (name: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const docker = (fn: Exec) => {
  const calls: Array<[string, string[]]> = [];
  return { calls, execInContainer: async (name: string, args: string[]) => (calls.push([name, args]), fn(name, args)) };
};
const stack = (containers: StackRecord['containers']): StackRecord => ({ ...makeStack({ name: 's1' }), backupDriver: 'auto', containers });

describe('C04 data check', () => {
  it('postgres: one exact count per table of its own database, read with psql as POSTGRES_USER', async () => {
    const pg = makeContainer({ name: 's1-db-1', stackName: 's1', serviceName: 'db', image: 'postgres:16', envHints: { POSTGRES_USER: 'app', POSTGRES_DB: 'appdb' } });
    const d = docker(async () => ({ stdout: 'public.users\t10\npublic.posts\t0\n', stderr: '' }));
    assert.deepEqual(await dataSnapshot(d, stack([pg])), { data: { 'appdb.public.users rows': 10, 'appdb.public.posts rows': 0 } });
    const [name, args] = d.calls[0]!;
    assert.equal(name, 's1-db-1');
    assert.deepEqual(args.slice(0, 5), ['psql', '-U', 'app', '-d', 'appdb']);
    assert.match(args.at(-1)!, /count\(\*\)/);
  });

  it('postgres with no tables, or a line that is not a count: not proven', async () => {
    const pg = makeContainer({ name: 's1-db-1', stackName: 's1', serviceName: 'db', image: 'postgres:16' });
    assert.match(String((await dataSnapshot(docker(async () => ({ stdout: '', stderr: '' })), stack([pg])) as { notProven?: string }).notProven), /database postgres has no tables/);
    assert.match(String((await dataSnapshot(docker(async () => ({ stdout: 'ERROR x\n', stderr: '' })), stack([pg])) as { notProven?: string }).notProven), /not a table count/);
  });

  it('no database: file count and bytes of each writable mount of a running container; read-only and stopped are left out', async () => {
    const app = makeContainer({
      name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1',
      mounts: [
        { type: 'volume', name: 'appdata', source: '/var/lib/docker/volumes/appdata/_data', destination: '/data' },
        { type: 'bind', source: '/srv/conf', destination: '/conf', readOnly: true },
      ],
    });
    const done = makeContainer({ name: 's1-init-1', stackName: 's1', serviceName: 'init', image: 'example/init:1', state: 'exited', mounts: [{ type: 'volume', name: 'initdata', source: '/v/init', destination: '/init' }] });
    const d = docker(async () => ({ stdout: '3 1200\n', stderr: '' }));
    assert.deepEqual(await dataSnapshot(d, stack([app, done])), { data: { 'app /data files': 3, 'app /data bytes': 1200 } });
    assert.deepEqual(d.calls.map(([n, a]) => [n, a[0], a.at(-1)]), [['s1-app-1', 'sh', '/data']]);
  });

  it('a check that cannot run, MySQL, or nothing to count: not proven, never equal', async () => {
    const app = makeContainer({ name: 's1-app-1', stackName: 's1', serviceName: 'app', image: 'example/app:1', mounts: [{ type: 'volume', name: 'a', source: '/v/a', destination: '/data' }] });
    const failing = docker(async () => {
      throw new Error('OCI runtime exec failed: sh not found');
    });
    assert.match(String((await dataSnapshot(failing, stack([app])) as { notProven?: string }).notProven), /could not run \(OCI runtime exec failed/);
    const my = makeContainer({ name: 's1-db-1', stackName: 's1', serviceName: 'db', image: 'mariadb:11' });
    assert.match(String((await dataSnapshot(docker(async () => ({ stdout: '', stderr: '' })), stack([my])) as { notProven?: string }).notProven), /no data check for a mysql backup/);
    const bare = makeContainer({ name: 's1-x-1', stackName: 's1', serviceName: 'x', image: 'example/x:1', mounts: [] });
    assert.match(String((await dataSnapshot(docker(async () => ({ stdout: '', stderr: '' })), stack([bare])) as { notProven?: string }).notProven), /no database and no writable mount/);
  });

  it('compareData: equal, or the counts that differ (a table gone counts too)', () => {
    assert.deepEqual(compareData({ a: 1, b: 2 }, { b: 2, a: 1 }), { equal: true, detail: '2 counts equal' });
    assert.deepEqual(compareData({ a: 1, b: 2 }, { a: 1, c: 2 }), { equal: false, detail: 'b 2 -> none; c none -> 2' });
  });

  it('review P2-3: a difference only in file counts is not proven (null), a row count difference is not equal', () => {
    assert.deepEqual(compareData({ 'app /data files': 5, 'app /data bytes': 10 }, { 'app /data files': 6, 'app /data bytes': 10 }), { equal: null, detail: 'app /data files 5 -> 6' });
    assert.equal(compareData({ 'q.public.t rows': 5, 'app /data files': 5 }, { 'q.public.t rows': 4, 'app /data files': 6 }).equal, false);
  });
});
