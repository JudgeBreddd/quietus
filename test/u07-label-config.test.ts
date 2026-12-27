import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { DockerClient } from '../src/server/docker.js';
import { labelConfig } from '../src/server/label-config.js';
import type { ContainerRecord } from '../src/shared/types.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

const box = (labels: Record<string, string>, over: Partial<ContainerRecord> = {}): ContainerRecord =>
  makeContainer({ name: 'blog-web', stackName: 'blog', serviceName: 'web', labels, ...over });
const newDb = (t: TestContext): QuietusDB => new QuietusDB(path.join(tmpDir(t, 'quietus-u07-'), 'quietus.db'), '');
const disk = [{ name: 'blog', composeFile: 'compose.yaml' }];
const ALL = { 'quietus.tier': 'auto-minor', 'quietus.tags': 'media, window:02-05,media', 'quietus.backup': 'daily-03', 'quietus.probe': 'http://blog:8080/health' };

describe('U07: labels as config', () => {
  it('a labelled stack is discovered with its tier, tags, backup schedule and probe, in a fresh database too', (t) => {
    for (const db of [newDb(t), newDb(t)]) {
      db.upsertDiscoveredContainers([box(ALL)], disk);
      const s = db.getStack('blog')!;
      assert.deepEqual([s.tier, s.tags, s.backupSchedule, s.httpProbeUrl], ['auto-minor', ['media', 'window:02-05'], 'daily-03', 'http://blog:8080/health']);
      assert.deepEqual(s.labelFields, { tier: 'quietus.tier', tags: 'quietus.tags', backupSchedule: 'quietus.backup', httpProbeUrl: 'quietus.probe' });
      assert.equal(s.labelWarnings, undefined);
    }
  });

  it('a label wins over the database, is logged once, and an unlabelled stack is left alone', (t) => {
    const db = newDb(t);
    db.upsertDiscoveredContainers([box({}), makeContainer({ name: 'other' })], disk);
    db.updateStack('blog', { tier: 'auto-all' });
    db.updateStack('other', { tier: 'pinned' });
    for (let i = 0; i < 3; i++) db.upsertDiscoveredContainers([box({ 'quietus.tier': 'agent-only' }), makeContainer({ name: 'other' })], disk);
    assert.equal(db.getStack('blog')?.tier, 'agent-only');
    assert.equal(db.getStack('other')?.tier, 'pinned');
    assert.equal('labelFields' in db.getStack('other')!, false);
    const rows = db.listWorkLogs(50).filter((l) => /Compose labels changed/.test(l.summary));
    assert.deepEqual(rows.map((l) => [l.stackName, l.summary]), [['blog', 'Compose labels changed blog: quietus.tier = agent-only']]);
  });

  it('a tier that does not exist reads as unassigned with a visible warning; other bad values are left out', (t) => {
    const db = newDb(t);
    db.upsertDiscoveredContainers([box({})], disk);
    db.updateStack('blog', { tier: 'auto-all', backupSchedule: 'daily-03', httpProbeUrl: 'http://a/' });
    db.upsertDiscoveredContainers([box({ 'quietus.tier': 'auto-minr', 'quietus.backup': 'hourly', 'quietus.probe': 'file:///etc/passwd', 'quietus.tags': 'x'.repeat(65) })], disk);
    const s = db.getStack('blog')!;
    assert.deepEqual([s.tier, s.backupSchedule, s.httpProbeUrl, s.tags], ['unassigned', 'daily-03', 'http://a/', []]);
    assert.deepEqual(s.labelFields, { tier: 'quietus.tier' });
    assert.equal(s.labelWarnings?.length, 4);
    assert.match(s.labelWarnings!.join('\n'), /quietus\.tier "auto-minr" is not a tier, so the stack is unassigned/);
  });

  it('an empty probe or tags label means none', () => {
    const r = labelConfig([box({ 'quietus.probe': '', 'quietus.tags': ' , ' })], ['old']);
    assert.deepEqual(r.patch, { httpProbeUrl: null, tags: [] });
    assert.deepEqual(r.warnings, []);
  });

  it('two services that disagree: the first by name is used and the other is named', () => {
    const r = labelConfig([box({ 'quietus.tier': 'auto-all' }, { serviceName: 'web' }), box({ 'quietus.tier': 'pinned' }, { serviceName: 'db' })], []);
    assert.equal(r.patch.tier, 'pinned');
    assert.deepEqual(r.warnings, ['quietus.tier differs between services: db is used, web is ignored.']);
  });

  it('a label never takes protected off, and protected leaves blue-green out', (t) => {
    const db = newDb(t);
    db.upsertDiscoveredContainers([box({})], disk);
    db.updateStack('blog', { tags: ['protected'] });
    assert.deepEqual(db.upsertDiscoveredContainers([box({ 'quietus.tags': 'media,blue-green' })], disk), []);
    const s = db.getStack('blog')!;
    assert.deepEqual(s.tags, ['media', 'protected']);
    assert.match(s.labelWarnings!.join('\n'), /does not list protected[\s\S]*blue-green is left out/);
  });

  it('a label can protect a stack: the sync names it once, and a running stack that writes to its data gets the note', async (t) => {
    const db = newDb(t);
    assert.deepEqual(db.upsertDiscoveredContainers([box({ 'quietus.tags': 'protected' })], disk), ['blog']);
    assert.deepEqual(db.upsertDiscoveredContainers([box({ 'quietus.tags': 'protected' })], disk), []);

    const data = '/srv/shared/data';
    const mounts = [{ type: 'bind', source: data, destination: '/data' }];
    const list: ContainerRecord[] = [];
    const r = await protectedRig(t, { listContainers: async () => list });
    const [app] = r.db.getStack('plain')!.containers;
    const [web] = r.db.getStack('vault')!.containers;
    list.push(web!, { ...app!, mounts, labels: { 'quietus.tags': 'protected' } }, makeContainer({ name: 'thief', mounts }));
    await r.monitor.syncAndCheck();
    assert.ok(r.db.getStack('plain')?.tags.includes('protected'));
    assert.ok(r.db.listWorkLogs(50).some((l) => l.stackName === 'thief' && /next start would be refused now that plain is protected/.test(l.summary)));
  });

  it('a stack that is down keeps its label state; a label taken out frees the field and keeps the value', (t) => {
    const db = newDb(t);
    db.upsertDiscoveredContainers([box({ 'quietus.tier': 'pinned' })], disk);
    db.upsertDiscoveredContainers([], disk);
    assert.deepEqual([db.getStack('blog')?.tier, db.getStack('blog')?.labelFields], ['pinned', { tier: 'quietus.tier' }]);
    db.upsertDiscoveredContainers([box({})], disk);
    assert.deepEqual([db.getStack('blog')?.tier, db.getStack('blog')?.labelFields], ['pinned', undefined]);
  });

  it('an edit of a labelled field is refused with the reason, for the admin, an operator key and bulk policy', async (t) => {
    const r = await protectedRig(t);
    const [app] = r.db.getStack('plain')!.containers;
    r.db.upsertDiscoveredContainers([...r.db.getStack('vault')!.containers, { ...app!, labels: { 'quietus.tier': 'pinned', 'quietus.tags': 'media' } }]);
    const ui = await r.ui('PATCH', '/api/stacks/plain', { tier: 'auto-all' });
    assert.equal(ui.status, 409);
    const body = (await ui.json()) as { error: string; code: string };
    assert.equal(body.code, 'set-by-label');
    assert.match(body.error, /sets this with the label quietus\.tier/);
    assert.equal((await r.operator('PATCH', '/api/v1/stacks/plain', { tags: ['media', 'more'] })).status, 409);
    const bulk = (await (await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['plain'], tier: 'auto-all' })).json()) as { updated: number; skipped: Array<{ name: string; reason: string }> };
    assert.equal(bulk.updated, 0);
    assert.match(bulk.skipped[0]!.reason, /quietus\.tier/);
    assert.equal(r.db.getStack('plain')?.tier, 'pinned');

    // the same value, another field, and `protected` (which the label does not list) still save
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tier: 'pinned', retentionCount: 5 })).status, 200);
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tags: ['media', 'protected'] })).status, 200);
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tags: ['media'] })).status, 409, 'taking protected off still asks for the name');
    assert.equal((await r.ui('PATCH', '/api/stacks/plain', { tags: ['media'], confirmName: 'plain' })).status, 200);
    assert.deepEqual(r.db.getStack('plain')?.tags, ['media']);
  });

  it('a config import leaves labelled fields alone, brings protected along, and an export reads back', (t) => {
    const db = newDb(t);
    db.upsertDiscoveredContainers([box({ 'quietus.tier': 'pinned', 'quietus.tags': 'media' })], disk);
    const file = db.exportConfig();
    assert.deepEqual(db.previewImport(file).stacks, []);
    const edited = { stacks: [{ name: 'blog', tier: 'auto-all' as const, tags: ['x', 'protected'], retentionCount: 7 }] };
    db.importConfig(edited);
    const s = db.getStack('blog')!;
    assert.deepEqual([s.tier, s.tags, s.retentionCount], ['pinned', ['media', 'protected'], 7]);
  });

  it('a quietus label that comes from the image is ignored; the compose file\'s own is read', async () => {
    const asked: string[] = [];
    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/images/')) asked.push(url);
      if (url.startsWith('/images/') && url.includes('gone')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"message":"no such image"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.startsWith('/containers/json')) {
        const Labels = { 'quietus.tier': 'auto-all', 'quietus.tags': 'media' };
        res.end(JSON.stringify([
          { Id: 'c1', Names: ['/a'], Image: 'x:1', ImageID: 'img', State: 'running', Labels },
          { Id: 'c2', Names: ['/b'], Image: 'x:1', ImageID: 'img', State: 'running', Labels: { ...Labels, 'quietus.tier': 'pinned' } },
          { Id: 'c3', Names: ['/c'], Image: 'x:2', ImageID: 'gone', State: 'running', Labels },
          { Id: 'c4', Names: ['/d'], Image: 'x:3', ImageID: 'other', State: 'running', Labels: { foo: 'bar' } },
        ]));
        return;
      }
      if (url.startsWith('/images/')) return void res.end(JSON.stringify({ Id: 'img', Config: { Labels: { 'quietus.tier': 'auto-all' } } }));
      res.end(JSON.stringify({ Id: 'x', State: { Status: 'running' }, Config: {} }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const list = await new DockerClient(`tcp://127.0.0.1:${addr.port}`, () => []).listContainers();
      const of = (n: string) => list.find((c) => c.name === n)!;
      assert.deepEqual([of('a').labels, of('a').imageLabels], [{ 'quietus.tags': 'media' }, ['quietus.tier']]);
      assert.deepEqual([of('b').labels['quietus.tier'], of('b').imageLabels], ['pinned', undefined]);
      assert.deepEqual([of('c').labels, of('c').imageLabels], [{}, ['quietus.tier', 'quietus.tags']], 'an unreadable image fails closed');
      assert.equal(asked.length, 2, 'one look per image, and none for a container without a quietus label');
      assert.match(labelConfig([of('a')], []).warnings[0]!, /quietus\.tier on a is ignored: its image sets the same value/);
    } finally {
      server.close();
    }
  });
});
