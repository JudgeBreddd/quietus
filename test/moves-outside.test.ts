import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { outsideLook } from '../src/server/moves/outside.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

it('finds the script that opens the database file, the one that asks its container and the container that mounts it; never the line', async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'mv-'));
  const put = async (f: string, text: string) => {
    await mkdir(path.dirname(path.join(d, f)), { recursive: true });
    await writeFile(path.join(d, f), text);
  };
  await put('nag/nag.py', '# nag\nDB = "/data/todo/db/production.sqlite3"  # pw hunter2\n');
  await put('bk/backup.sh', 'docker exec todo-db pg_dump\n');
  await put('bk/other.sh', 'docker exec todo-db-2 pg_dump\n');
  await put('notes.md', 'production.sqlite3 is the database\n');
  await put('node_modules/x.js', 'production.sqlite3');
  await put('stacks/todo/docker-compose.yml', '- /data/todo/db:/app/db');
  const c = (name: string, source: string) => makeContainer({ name, mounts: [{ type: 'bind', source, destination: '/x' }] });
  const stacks = [makeStack({ name: 'todo', containers: [c('todo', '/data/todo/db')] }), makeStack({ name: 'web', containers: [c('viewer', '/data/todo'), c('far', '/data/todos')] })];
  const r = await outsideLook({ stack: 'todo', folders: ['/data/todo/db'], files: ['production.sqlite3'], containers: ['todo-db'], stacks, scanDirs: [d, path.join(d, 'nowhere')], ownDir: path.join(d, 'stacks/todo') });
  assert.deepEqual(r.hits.map((h) => h.where.replace(`${d}/`, '')).sort(), ['bk/backup.sh:1', 'container viewer (web)', 'nag/nag.py:2']);
  assert.ok(!JSON.stringify(r).includes('hunter2'));
  assert.deepEqual(r.unread, [path.join(d, 'nowhere')]);
});
