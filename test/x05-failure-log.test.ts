import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { protectedRig } from './helpers/protected-rig.js';

// X05: one middleware writes one error row for a failed action; refusals (403, 409), a missing stack (404) and the routes that
// log their own failures (restore, update) do not get a second row.

const errorRows = (db: { listWorkLogs(n: number): Array<{ outcome: string; stackName: string; summary: string; details: string | null }> }) =>
  db.listWorkLogs(200).filter((l) => l.outcome === 'error');

describe('X05: a failed action is exactly one error row in the work log', () => {
  it('a file save whose recreate fails', async (t) => {
    const r = await protectedRig(t, {
      composeConfigValidate: async () => ({ ok: true }),
      composeUp: async () => {
        throw new Error('<html><body>compose up exploded</body></html>');
      },
    });
    const res = await r.ui('PUT', '/api/stacks/plain/file', { path: 'docker-compose.yml', content: 'services:\n  app:\n    image: busybox:1.37\n', recreate: true });
    assert.ok(res.status === 400 || res.status >= 500, `status ${res.status}`);
    const rows = errorRows(r.db).filter((l) => l.stackName === 'plain');
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.details ?? '', /compose up exploded/);
    assert.doesNotMatch(rows[0]?.details ?? '', /[<>]/);
  });

  it('clear hold and start whose start fails', async (t) => {
    const r = await protectedRig(t, {
      composeUp: async () => {
        throw new Error('start refused');
      },
    });
    const set: unknown = Reflect.get(r.db, 'setStackHold');
    assert.equal(typeof set, 'function');
    (set as (n: string, h: { reason: string; since: string }) => void).call(r.db, 'plain', { reason: 'a failed rollback', since: '2026-01-02T00:00:00.000Z' });
    const res = await r.ui('POST', '/api/stacks/plain/hold/clear', { start: true });
    assert.equal(res.status, 500);
    assert.equal(errorRows(r.db).filter((l) => l.stackName === 'plain').length, 1);
  });

  it('an image delete that fails', async (t) => {
    const r = await protectedRig(t, {
      listImages: async () => [{ id: 'sha256:a1a1', repoTags: ['busybox:1.35'], sizeBytes: 1, createdAt: new Date(0).toISOString() }],
      listImageUsage: async () => new Map<string, string[]>(),
      removeImage: async () => {
        throw new Error('image is in use');
      },
    });
    const res = await r.ui('DELETE', '/api/stacks/plain/images/busybox%3A1.35');
    assert.equal(res.status, 400);
    const rows = errorRows(r.db).filter((l) => l.stackName === 'plain');
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.details ?? '', /in use/);
  });

  it('a purge that fails', async (t) => {
    const r = await protectedRig(t, {
      composePurge: async () => {
        throw new Error('purge failed');
      },
    });
    const res = await r.ui('POST', '/api/stacks/plain/purge', {});
    assert.equal(res.status, 500);
    assert.equal(errorRows(r.db).filter((l) => l.stackName === 'plain').length, 1);
  });

  it('a failed restore still writes exactly one row (backups.ts writes it, the middleware skips it)', async (t) => {
    const r = await protectedRig(t);
    r.db.addBackup({ id: 'backup-x05-1', stackName: 'plain', driver: 'volume-tar', backend: 'zstd', fromTag: '1.36', location: '/nowhere/x05', sizeBytes: 1, createdAt: new Date().toISOString(), verified: true });
    const res = await r.ui('POST', '/api/stacks/plain/backups/backup-x05-1/restore', {});
    assert.ok(res.status === 400 || res.status >= 500, `status ${res.status}`);
    assert.equal(errorRows(r.db).filter((l) => l.stackName === 'plain').length, 1);
  });

  it('an update whose image pull fails (updater.ts logs nothing for it) is exactly one error row', async (t) => {
    const r = await protectedRig(t, {
      composeConfigValidate: async () => ({ ok: true }),
      pullImage: async () => {
        throw new Error('pull denied');
      },
    });
    const res = await r.ui('POST', '/api/stacks/plain/update', { serviceName: 'app', newTag: '1.37', force: true });
    assert.equal(res.status, 500);
    const rows = errorRows(r.db).filter((l) => l.stackName === 'plain');
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.details ?? '', /pull denied/);
  });

  it('a restore of a backup that does not exist is exactly one error row', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/stacks/plain/backups/no-such-backup/restore', {});
    assert.ok(res.status === 400 || res.status >= 500, `status ${res.status}`);
    assert.equal(errorRows(r.db).filter((l) => l.stackName === 'plain').length, 1);
  });

  it('a bad % escape in the stack name does not turn a 400 into a 500', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('DELETE', '/api/stacks/%zz/images/x');
    assert.ok(res.status < 500, `status ${res.status}`);
    const rows = errorRows(r.db);
    assert.ok(rows.length >= 1, 'the failed request has a row');
    for (const row of rows) assert.equal(row.stackName, 'system');
  });

  it('the reason of a notifications/test 502 comes from status.message', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ genericWebhookUrl: 'http://127.0.0.1:1/hook-secret-path' });
    const res = await r.ui('POST', '/api/notifications/test', { target: 'generic' });
    assert.equal(res.status, 502);
    const rows = errorRows(r.db).filter((l) => l.stackName === 'system');
    assert.equal(rows.length, 1);
    assert.ok((rows[0]?.details ?? '').length > 0);
    assert.doesNotMatch(rows[0]?.details ?? '', /^Request failed/, 'status.message was found, not the generic fallback');
    assert.doesNotMatch(rows[0]?.details ?? '', /hook-secret-path/);
  });

  it('the reason of a plain-text body is the text itself', async (t) => {
    const r = await protectedRig(t);
    Reflect.set(r.db, 'getStack', () => {
      throw new Error('boom');
    });
    const res = await r.ui('POST', '/api/stacks/plain/containers/plain-app/restart', {});
    assert.equal(res.status, 500);
    assert.doesNotMatch(res.headers.get('content-type') ?? '', /json/);
    const rows = errorRows(r.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.details, 'Internal Server Error');
  });

  it('the reason comes from message or status.message, or the plain text of a body that is not JSON', async (t) => {
    const r = await protectedRig(t);
    // the update route answers a failed step as { ok: false, message }
    const res = await r.ui('POST', '/api/stacks/plain/update', { serviceName: 'app', newTag: '1.37', force: true });
    assert.equal(res.status, 500);
    const rows = errorRows(r.db).filter((l) => l.stackName === 'plain');
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows[0]?.details ?? '', /^Request failed/, 'the message was found, not the generic fallback');
  });

  it('a refusal (409), a missing stack (404) and a good call write no error row', async (t) => {
    const r = await protectedRig(t);
    assert.equal((await r.ui('POST', '/api/stacks/nothing/backup', {})).status, 404);
    assert.equal((await r.ui('POST', '/api/stacks/vault/purge', {})).status, 409); // protected: the name must be typed
    assert.equal(errorRows(r.db).length, 0);
  });
});
