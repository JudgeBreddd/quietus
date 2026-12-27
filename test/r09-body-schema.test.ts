import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { EventHub } from '../src/server/sse.js';
import type { OperatorApiScope } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/** R09: a request body reaches the database only through a strict schema with a field list per caller. */

const PENDING = { serviceName: 'demo', containerName: 'demo', currentTag: '1', newTag: '9', semverDiff: 'major', watcher: 'wud', detectedAt: '2026-01-01T00:00:00.000Z', decision: 'auto-update' };

function operatorRig(t: TestContext, scope: OperatorApiScope) {
  const dir = tmpDir(t, 'quietus-r09-');
  const stacksDir = path.join(dir, 'stacks');
  createStackOnDisk(stacksDir, 'demo', 'services:\n  demo:\n    image: nginx:alpine\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([makeContainer({ id: 'c3', name: 'demo', image: 'nginx:alpine', currentTag: 'alpine', composeFile: path.join(stacksDir, 'demo', 'docker-compose.yml') })]);
  const app = createOperatorApiRouter({ db, docker: new FakeDocker(), events: new EventHub(), stacksDir, locks: new OperationLockManager() });
  const { rawKey } = db.createOperatorApiKey({ name: scope, scope, allowEnvAccess: false });
  db.updateSettings({ operatorApiEnabled: true });
  const patch = (body: unknown) =>
    app.request('/stacks/demo', { method: 'PATCH', headers: { Authorization: `Bearer ${rawKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const snapshot = () => JSON.stringify(db.getStack('demo'));
  return { db, patch, snapshot };
}

type Refusal = { error?: string; field?: string };

/** Fields a full-access key may set that a tags-and-tiers or lifecycle-ops key may not: each is 400 naming it. */
const ABOVE_TIER_SCOPE: Record<string, unknown> = {
  customBackupCmd: 'id',
  customRestoreCmd: 'id',
  composeOverride: 'demo/docker-compose.override.yml',
  backupDriver: 'none',
  apiTier: 'L3',
  httpProbeUrl: 'http://10.0.0.1/',
  logRegex: 'panic',
  backupSchedule: 'daily-03',
  retentionCount: 9,
  startupGraceSec: 1,
  failureThreshold: 9,
  runbook: 'x',
};

/** Fields no request may set, whatever the key. */
const NEVER_WRITABLE: Record<string, unknown> = {
  pendingUpdate: PENDING,
  name: 'other',
  composeFile: '/etc/passwd',
  containers: [],
  updatedAt: '2020-01-01',
  lastScheduledBackupAt: '2020-01-01',
  confirmedForeignVolumes: ['other_data'],
  nope: 1,
};

describe('R09 operator PATCH /stacks/:name: a field list per scope', () => {
  for (const scope of ['tags-and-tiers', 'lifecycle-ops'] as const) {
    for (const [field, value] of Object.entries(ABOVE_TIER_SCOPE)) {
      it(`a ${scope} key cannot set ${field}: 400 naming it, the stack unchanged`, async (t) => {
        const r = operatorRig(t, scope);
        const before = r.snapshot();
        const res = await r.patch({ tier: 'auto-all', [field]: value });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as Refusal).field, field);
        assert.equal(r.snapshot(), before);
      });
    }
    it(`a ${scope} key sets tier and tags`, async (t) => {
      const r = operatorRig(t, scope);
      assert.equal((await r.patch({ tier: 'auto-minor', tags: ['web'] })).status, 200);
      assert.equal(r.db.getStack('demo')?.tier, 'auto-minor');
      assert.deepEqual(r.db.getStack('demo')?.tags, ['web']);
    });
  }

  for (const scope of ['tags-and-tiers', 'lifecycle-ops', 'full-access'] as const) {
    for (const [field, value] of Object.entries(NEVER_WRITABLE)) {
      it(`a ${scope} key cannot set ${field}: 400 naming it, the stack unchanged`, async (t) => {
        const r = operatorRig(t, scope);
        const before = r.snapshot();
        const res = await r.patch({ tier: 'auto-all', [field]: value });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as Refusal).field, field);
        assert.equal(r.snapshot(), before);
      });
    }
    it(`a ${scope} key sending {"tags":null} gets 400 and the stack keeps its tags`, async (t) => {
      const r = operatorRig(t, scope);
      const before = r.snapshot();
      assert.equal((await r.patch({ tags: null })).status, 400);
      assert.equal(r.snapshot(), before);
    });
  }

  it('the planted update of the review: tier auto-all plus pendingUpdate writes neither', async (t) => {
    const r = operatorRig(t, 'tags-and-tiers');
    assert.equal((await r.patch({ tier: 'auto-all', pendingUpdate: PENDING })).status, 400);
    assert.equal(r.db.getStack('demo')?.pendingUpdate, null);
    assert.equal(r.db.getStack('demo')?.tier, 'unassigned');
  });

  it('a full-access key sets every field of its list in one body', async (t) => {
    const r = operatorRig(t, 'full-access');
    const body = { tier: 'pinned', tags: ['a'], backupDriver: 'none', customBackupCmd: null, customRestoreCmd: null, composeOverride: null, ...ABOVE_TIER_SCOPE };
    const res = await r.patch(body);
    assert.equal(res.status, 200, await res.clone().text());
    const stack: Record<string, unknown> = { ...r.db.getStack('demo') };
    for (const [field, value] of Object.entries(ABOVE_TIER_SCOPE)) assert.deepEqual(stack[field], value, field);
  });

  const WRONG_VALUES: Array<[string, unknown]> = [
    ['tier', 'bogus'],
    ['tier', null],
    ['apiTier', 'L9'],
    ['backupDriver', 'tape'],
    ['backupSchedule', 'hourly'],
    ['retentionCount', '1'],
    ['retentionCount', -1],
    ['startupGraceSec', -1],
    ['failureThreshold', 0],
    ['failureThreshold', 1.5],
    ['runbook', 5],
    ['httpProbeUrl', 7],
    ['logRegex', '('],
    ['logRegex', ['x']],
  ];
  for (const [field, value] of WRONG_VALUES) {
    it(`a full-access key sending ${field}=${JSON.stringify(value)} gets 400 naming ${field}, the stack unchanged`, async (t) => {
      const r = operatorRig(t, 'full-access');
      const before = r.snapshot();
      const res = await r.patch({ runbook: 'kept out', [field]: value });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, field);
      assert.equal(r.snapshot(), before);
    });
  }

  it('the 400 names the field and never repeats the value that was sent', async (t) => {
    const r = operatorRig(t, 'full-access');
    const res = await r.patch({ tier: 'sup3r-s3cret-value', nope: 'an0ther-s3cret' });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.doesNotMatch(text, /sup3r-s3cret-value|an0ther-s3cret/);
  });
});

describe('R09 UI PATCH /api/stacks/:name', () => {
  for (const [field, value] of Object.entries(NEVER_WRITABLE)) {
    it(`the admin session cannot set ${field}: 400 naming it, the stack unchanged`, async (t) => {
      const r = await protectedRig(t);
      const before = JSON.stringify(r.db.getStack('plain'));
      const res = await r.ui('PATCH', '/api/stacks/plain', { runbook: 'x', [field]: value });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, field);
      assert.equal(JSON.stringify(r.db.getStack('plain')), before);
    });
  }

  it('a wrong value is 400 naming the field', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('PATCH', '/api/stacks/plain', { tier: 'bogus' });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Refusal).field, 'tier');
    assert.equal(r.db.getStack('plain')?.tier, 'unassigned');
  });

  it('the typed name may travel in the body and is not stored', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('PATCH', '/api/stacks/plain', { runbook: 'notes', confirmName: 'plain' });
    assert.equal(res.status, 200);
    assert.equal(r.db.getStack('plain')?.runbook, 'notes');
  });

  it('bulk policy still sets tier, API tier, schedule and tags', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/stacks/bulk-policy', { stackNames: ['plain'], tier: 'auto-minor', apiTier: 'L1', backupSchedule: 'daily-03', addTags: ['web'] });
    assert.equal(res.status, 200);
    const plain = r.db.getStack('plain');
    assert.deepEqual([plain?.tier, plain?.apiTier, plain?.backupSchedule, plain?.tags], ['auto-minor', 'L1', 'daily-03', ['web']]);
  });
});

describe('R09 UI PATCH /api/settings', () => {
  const BAD: Array<[string, unknown]> = [
    ['nope', 1],
    ['maxBatchSize', '3'],
    ['operatorApiEnabled', 'yes'],
    ['theme', 'neon'],
    ['providerChain', 'x'],
    ['providerChain', [{ id: 1 }]],
    ['apiTiers', [null]],
    ['pinnedImages', [1]],
    ['systemPrompt', null],
    ['discordWebhookStatus', 'ok'],
  ];
  for (const [field, value] of BAD) {
    it(`${field}=${JSON.stringify(value)} is 400 naming ${field}, and no setting changes`, async (t) => {
      const r = await protectedRig(t);
      const before = JSON.stringify(r.db.getSettings());
      const res = await r.ui('PATCH', '/api/settings', { maxTurnsPerAttempt: 7, [field]: value });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, field);
      assert.equal(JSON.stringify(r.db.getSettings()), before);
    });
  }

  for (const body of [[1], 'x', null]) {
    it(`a body of ${JSON.stringify(body)} is 400, not a crash`, async (t) => {
      const r = await protectedRig(t);
      assert.equal((await r.ui('PATCH', '/api/settings', body)).status, 400);
    });
  }

  it('the 400 never repeats a value that was sent (a webhook URL is a secret)', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('PATCH', '/api/settings', { discordWebhookUrl: ['https://hooks.example/s3cret-path'] });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /s3cret-path/);
  });

  it('the whole settings object, as the settings page sends it, saves', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('PATCH', '/api/settings', { ...r.db.getSettings(), maxBatchSize: 5 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.db.getSettings().maxBatchSize, 5);
  });

  it('old data: a setting an older version stored and this one no longer knows does not block a full save', async (t) => {
    const r = await protectedRig(t);
    r.db.sqlite.prepare("UPDATE settings SET value_json = json_set(value_json, '$.retiredSetting', 'old') WHERE key = 'main'").run();
    const res = await r.ui('PATCH', '/api/settings', { ...r.db.getSettings(), maxBatchSize: 6 });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.db.getSettings().maxBatchSize, 6);
    // The same name with another value is a new write of an unknown field: refused.
    const changed = await r.ui('PATCH', '/api/settings', { retiredSetting: 'new' });
    assert.equal(changed.status, 400);
    assert.equal(((await changed.json()) as Refusal).field, 'retiredSetting');
  });
});

describe('R09 POST /api/config/import: the whole document is checked before any of it is written', () => {
  const state = (r: Awaited<ReturnType<typeof protectedRig>>) => JSON.stringify([r.db.getSettings(), r.db.listStacks().map((s) => ({ ...s, containers: [] }))]);

  it('one bad stack: 400 naming it, and neither the settings nor the good stack are written', async (t) => {
    const r = await protectedRig(t);
    const before = state(r);
    const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 9 }, stacks: [{ name: 'plain', runbook: 'imported' }, { name: 'other', tier: 'bogus' }] });
    assert.equal(res.status, 400);
    const body = (await res.json()) as Refusal;
    assert.equal(body.field, 'tier');
    assert.match(body.error ?? '', /other/);
    assert.equal(state(r), before);
    assert.equal(r.db.getStack('other'), undefined);
  });

  it('one bad setting: 400 naming it, and no stack is written', async (t) => {
    const r = await protectedRig(t);
    const before = state(r);
    const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 'nine' }, stacks: [{ name: 'plain', runbook: 'imported' }] });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Refusal).field, 'maxBatchSize');
    assert.equal(state(r), before);
  });

  it('a stack field no import may carry is 400 naming it', async (t) => {
    const r = await protectedRig(t);
    const before = state(r);
    const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', runbook: 'imported', nope: 1 }] });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Refusal).field, 'nope');
    assert.equal(state(r), before);
  });

  for (const body of [[1], 'x', { stacks: 'x' }, { stacks: [null] }, { settings: [1] }]) {
    it(`a document of ${JSON.stringify(body)} is 400, not a crash`, async (t) => {
      const r = await protectedRig(t);
      const before = state(r);
      assert.equal((await r.ui('POST', '/api/config/import', body)).status, 400);
      assert.equal(state(r), before);
    });
  }

  it('an import never plants a pending update, a failed update or a hold; the rest of that stack is imported', async (t) => {
    const r = await protectedRig(t);
    const hold = { reason: 'x', at: '2026-01-01T00:00:00.000Z' };
    const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', tier: 'auto-all', pendingUpdate: { ...PENDING, serviceName: 'app' }, failedUpdates: [{ serviceName: 'app', tag: '1', failedAt: 'x', message: 'x' }], hold }] });
    assert.equal(res.status, 200, await res.clone().text());
    const plain = r.db.getStack('plain');
    assert.equal(plain?.tier, 'auto-all');
    assert.equal(plain?.pendingUpdate, null);
    assert.deepEqual(plain?.failedUpdates, []);
    assert.equal(plain?.hold ?? null, null);
  });

  it('an export imports back as it is (every field an export carries is accepted)', async (t) => {
    const r = await protectedRig(t);
    r.db.updateStack('plain', { tier: 'auto-minor', runbook: 'kept', pendingUpdate: { ...PENDING, serviceName: 'app', containerName: 'plain-app', semverDiff: 'major', watcher: 'wud' } });
    const doc = JSON.parse(JSON.stringify(r.db.exportConfig())) as unknown;
    const res = await r.ui('POST', '/api/config/import', doc);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.db.getStack('plain')?.runbook, 'kept');
    assert.equal(r.db.getStack('plain')?.pendingUpdate?.newTag, '9');
  });
});

describe('R09 db.updateStack checks the merged row as the last line of defence', () => {
  const rig = (t: TestContext) => {
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-r09-db-'), 'quietus.db'));
    db.upsertDiscoveredContainers([makeContainer({ id: 'c1', name: 'demo', image: 'nginx:1', currentTag: '1' })]);
    return db;
  };

  for (const [field, value] of [['tier', 'bogus'], ['apiTier', 'root'], ['retentionCount', '1'], ['runbook', null], ['pendingUpdate', 'x'], ['pendingUpdate', { newTag: 9 }], ['failedUpdates', 'x']] as Array<[string, unknown]>) {
    it(`refuses ${field}=${JSON.stringify(value)} from any caller and leaves the row as it was`, (t) => {
      const db = rig(t);
      const stack = db.listStacks()[0]?.name ?? '';
      const before = JSON.stringify(db.getStack(stack));
      assert.throws(() => db.updateStack(stack, { [field]: value } as never), new RegExp(field));
      assert.equal(JSON.stringify(db.getStack(stack)), before);
    });
  }

  it('old data: a row an older version wrote (a tier and a schedule this one does not know, one failed update as an object) still reads and still saves', (t) => {
    const db = rig(t);
    const stack = db.listStacks()[0]?.name ?? '';
    db.sqlite
      .prepare("UPDATE stacks SET tier = 'auto-patch', backup_schedule = 'nightly', retention_count = 0, startup_grace_sec = -5, failed_update_json = ?, pending_update_json = ? WHERE name = ?")
      .run(JSON.stringify({ serviceName: 'demo', tag: '2', failedAt: 'then', message: 'boom' }), JSON.stringify({ newTag: '3', watcher: 'wud' }), stack);
    const old = db.getStack(stack);
    assert.equal(String(old?.tier), 'auto-patch');
    assert.equal(old?.failedUpdates?.[0]?.tag, '2');
    assert.equal(old?.pendingUpdate?.newTag, '3');
    // A save of another field goes through and keeps what the old code stored.
    const saved = db.updateStack(stack, { runbook: 'still saveable', tags: ['web'] });
    assert.equal(saved?.runbook, 'still saveable');
    assert.equal(String(saved?.tier), 'auto-patch');
    assert.equal(String(saved?.backupSchedule), 'nightly');
    assert.equal(saved?.failedUpdates?.[0]?.tag, '2');
    assert.equal(saved?.pendingUpdate?.newTag, '3');
    // And the old value is replaced by a valid one like any other.
    assert.equal(db.updateStack(stack, { tier: 'auto-minor' })?.tier, 'auto-minor');
  });
});

// Review round: what the first review of R09 found.

/** Names every object inherits. As a key a caller sends, each is an unknown key like any other. */
const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
type ImportAnswer = Refusal & { code?: string; ok?: boolean; droppedSettings?: string[] };

describe('R09 review: a key named like something every object inherits is an unknown key', () => {
  for (const key of INHERITED) {
    it(`settings PATCH with ${key} is 400 naming it`, async (t) => {
      const r = await protectedRig(t);
      const before = JSON.stringify(r.db.getSettings());
      const res = await r.ui('PATCH', '/api/settings', { maxBatchSize: 4, [key]: 1 });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, key);
      assert.equal(JSON.stringify(r.db.getSettings()), before);
    });

    it(`import with ${key} as a stack field is 400 naming it`, async (t) => {
      const r = await protectedRig(t);
      const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', runbook: 'imported', [key]: 1 }] });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, key);
      assert.equal(r.db.getStack('plain')?.runbook, '');
    });

    it(`import with ${key} at the top of the document is 400 naming it`, async (t) => {
      const r = await protectedRig(t);
      const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', runbook: 'imported' }], [key]: 1 });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, key);
      assert.equal(r.db.getStack('plain')?.runbook, '');
    });

    it(`import with ${key} as a setting leaves it out by name like any unknown setting`, async (t) => {
      const r = await protectedRig(t);
      const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 4, [key]: 1 } });
      assert.equal(res.status, 200);
      assert.deepEqual(((await res.json()) as ImportAnswer).droppedSettings, [key]);
      assert.equal(r.db.getSettings().maxBatchSize, 4);
    });

    it(`db.updateStack given ${key} does not crash on it`, async (t) => {
      const r = await protectedRig(t);
      assert.doesNotThrow(() => r.db.updateStack('plain', { runbook: 'kept', [key]: 1 } as never));
      assert.equal(r.db.getStack('plain')?.runbook, 'kept');
    });
  }
});

describe('R09 review: an export always imports back, and an import says what it left out', () => {
  const row = (r: Awaited<ReturnType<typeof protectedRig>>) => JSON.stringify({ ...r.db.getStack('plain'), updatedAt: '' });

  it('old data: a row whose stored failure threshold and tier this version would refuse exports and imports back, unchanged', async (t) => {
    const r = await protectedRig(t);
    r.db.sqlite.prepare("UPDATE stacks SET failure_threshold = 0, tier = 'auto-patch' WHERE name = 'plain'").run();
    const before = row(r);
    const doc = await (await r.ui('GET', '/api/config/export')).json();
    const res = await r.ui('POST', '/api/config/import', doc);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(row(r), before);
    assert.equal(r.db.getStack('plain')?.failureThreshold, 0);
  });

  it('the same refused value for a stack that does not store it is still 400 naming it', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { stacks: [{ name: 'plain', failureThreshold: 0 }] });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Refusal).field, 'failureThreshold');
  });

  it('old data: a setting stored in a shape this version would refuse imports back as it is', async (t) => {
    const r = await protectedRig(t);
    r.db.updateSettings({ maxBatchSize: 3 });
    r.db.sqlite.prepare("UPDATE settings SET value_json = json_set(value_json, '$.theme', 'neon') WHERE key = 'main'").run();
    const doc = await (await r.ui('GET', '/api/config/export')).json();
    const res = await r.ui('POST', '/api/config/import', doc);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(String(r.db.getSettings().theme), 'neon');
  });

  it('a setting this version does not know is left out, the rest is imported, and the answer names it without its value', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 7, futureKnob: 'v4lue-s3cret', otherKnob: 2 } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual((JSON.parse(text) as ImportAnswer).droppedSettings, ['futureKnob', 'otherKnob']);
    assert.doesNotMatch(text, /v4lue-s3cret/);
    assert.equal(r.db.getSettings().maxBatchSize, 7);
    assert.equal('futureKnob' in r.db.getSettings(), false);
  });

  it('an import with nothing left out says so with an empty list', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 7 } });
    assert.deepEqual(((await res.json()) as ImportAnswer).droppedSettings, []);
  });

  it('a top-level key an export does not write is 400 naming it, and nothing is written', async (t) => {
    const r = await protectedRig(t);
    const res = await r.ui('POST', '/api/config/import', { settings: { maxBatchSize: 7 }, operatorKeys: [] });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Refusal).field, 'operatorKeys');
    assert.notEqual(r.db.getSettings().maxBatchSize, 7);
  });
});

describe('R09 review: every 400 of a stack PATCH names the field and never repeats what was sent', () => {
  const CASES: Array<[string, unknown]> = [
    ['tags', ['ok', ' s3cret-tag ']],
    ['tags', 's3cret-tag'],
    ['composeOverride', '/etc/s3cret-tag.yml'],
    ['customBackupCmd', { cmd: 's3cret-tag' }],
    ['customRestoreCmd', ['s3cret-tag']],
    ['backupDriver', { driver: 's3cret-tag' }],
  ];
  for (const [field, value] of CASES) {
    it(`${field}=${JSON.stringify(value)}: 400 with error, field and code, and not the value`, async (t) => {
      const r = await protectedRig(t);
      const res = await r.ui('PATCH', '/api/stacks/plain', { [field]: value });
      assert.equal(res.status, 400);
      const text = await res.text();
      const body = JSON.parse(text) as ImportAnswer;
      assert.equal(body.field, field);
      assert.equal(body.code, 'invalid-field');
      assert.equal(typeof body.error, 'string');
      assert.doesNotMatch(text, /s3cret-tag/);
    });
  }
});

describe('R09 review: the free-text stack fields have a length cap', () => {
  const CAPS: Array<[string, number]> = [['runbook', 20_000], ['customBackupCmd', 4000], ['customRestoreCmd', 4000], ['httpProbeUrl', 2000]];
  for (const [field, cap] of CAPS) {
    it(`${field} of ${cap} characters saves, one more is 400 naming it`, async (t) => {
      const r = await protectedRig(t);
      assert.equal((await r.ui('PATCH', '/api/stacks/plain', { [field]: 'a'.repeat(cap) })).status, 200);
      const res = await r.ui('PATCH', '/api/stacks/plain', { [field]: 'a'.repeat(cap + 1) });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as Refusal).field, field);
    });
  }
});
