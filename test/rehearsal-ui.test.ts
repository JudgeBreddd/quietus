import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  heldBadge,
  imageLines,
  latestFor,
  notRehearsedWhy,
  parseStopPatterns,
  pendingHoldText,
  rowForRecipe,
  recipeHoldText,
  rehearsalBadge,
  rehearseRequest,
  stepText,
  tierNote,
  waitsForApproval,
  type RehearsalRowView,
} from '../src/client/lib/rehearsal.js';

test('C04 step 7: each recipe step in plain words, a set-env value never shown', () => {
  assert.equal(stepText({ type: 'set-image', service: 'app', digest: 'sha256:1e576760afd3c1a442ffa132c0918926' }), 'Run app on image sha256:1e576760afd3');
  assert.equal(stepText({ type: 'set-env', service: 'app', name: 'TOKEN', value: 'hunter2' }), 'Set TOKEN on app (value hidden)');
  assert.ok(!stepText({ type: 'set-env', service: 'app', name: 'TOKEN', value: 'hunter2' }).includes('hunter2'));
  assert.equal(stepText({ type: 'edit-config-line', file: 'conf/app.env', old: 'NEW_FLAG=0', new: 'NEW_FLAG=1' }), 'In conf/app.env, change "NEW_FLAG=0" to "NEW_FLAG=1"');
  assert.equal(stepText({ type: 'exec', service: 'db', cmd: ['psql', '-c', 'select 1'] }), 'Run a command in db (3 words)');
  assert.equal(stepText({ type: 'wait-healthy', service: 'app', maxS: 60 }), 'Wait up to 60 s for app to be healthy');
});

test('C04 UI review P2-2: a step never shows a secret: an exec is counted, not quoted; a config line is masked', () => {
  const exec = stepText({ type: 'exec', service: 'db', cmd: ['mysql', '-pHunter2', '-e', 'select 1'] });
  assert.equal(exec, 'Run a command in db (4 words)');
  const line = stepText({ type: 'edit-config-line', file: 'conf/db.env', old: 'db_pass = hunter2', new: 'db_pass = hunter3' });
  assert.ok(!/hunter/.test(line), line);
  assert.equal(line, 'In conf/db.env, change "db_pass = [redacted]" to "db_pass = [redacted]"');
});


test('C04 step 6: only a hold the owner can click through opens the approval screen', () => {
  const at = '2026-12-10T10:00:00.000Z';
  assert.equal(waitsForApproval({ recipeHold: { reason: 'costs', wayOut: ['click', 'delete'], at } }), true);
  assert.equal(waitsForApproval({ recipeHold: { reason: 'stale', wayOut: ['rehearse', 'delete'], at } }), false);
  assert.equal(waitsForApproval({}), false);
  // c04-ui round 2 P3: a protected stack has no recipeHold; the server's recipeCosts flag makes the label say so.
  assert.equal(waitsForApproval({ recipeCosts: true }), true);
});

test('Settings stop patterns: one per line, trimmed, repeats dropped, bad ones named', () => {
  assert.deepEqual(parseStopPatterns(' migrat \n\nmigrat\nEACCES|permission denied\n(unclosed\n'), {
    patterns: ['migrat', 'EACCES|permission denied', '(unclosed'],
    bad: ['(unclosed'],
  });
  assert.deepEqual(parseStopPatterns(''), { patterns: [], bad: [] });
});

test('recipe hold: the reason and every way out, none when not held', () => {
  assert.equal(recipeHoldText(undefined), null);
  const at = '2026-12-10T10:00:00.000Z';
  assert.equal(
    recipeHoldText({ reason: 'the recipe has costs (drops the cache)', wayOut: ['click', 'delete'], at }),
    'Held: the recipe has costs (drops the cache). Way out: click Update to accept its costs or delete the recipe.',
  );
  assert.equal(
    recipeHoldText({ reason: 'stale', wayOut: ['rehearse', 'click', 'delete'], at }),
    'Held: stale. Way out: rehearse the recipe, click Update to accept its costs or delete the recipe.',
  );
  assert.equal(recipeHoldText({ reason: 'unparseable', wayOut: ['delete'], at }), 'Held: unparseable. Way out: delete the recipe.');
});

test('a registry pending update (heldReason) shows its held sentence on the row and never says it will run', () => {
  const heldReason = 'Quietus found a newer image behind the floating tag latest, but it does not update to it yet: the update would pull by tag.';
  const registry = { newTag: 'latest', heldReason };
  assert.equal(pendingHoldText(registry), `Held: ${heldReason}`);
  for (const tier of ['auto-all', 'auto-minor'] as const) {
    const note = tierNote(registry, tier, 'Base.');
    assert.match(note, /floating tag latest/);
    assert.doesNotMatch(note, /will run|Update now/i);
  }
  // A watcher's pending update keeps its note; a recipe hold keeps its own sentence.
  assert.equal(pendingHoldText({}), null);
  assert.equal(tierNote({ newTag: '1.2' }, 'auto-all', 'Base.'), 'Base. Pending update (1.2) will run on the next 15m check, or press Update now.');
  assert.equal(tierNote({ newTag: '1.2' }, 'pinned', 'Base.'), 'Base.');
  assert.equal(tierNote(null, 'auto-all', 'Base.'), 'Base.');
  const recipeHold = { reason: 'stale', wayOut: ['delete' as const], at: '2026-12-10T10:00:00.000Z' };
  assert.equal(pendingHoldText({ recipeHold }), 'Held: stale. Way out: delete the recipe.');
});

const D = `sha256:${'a'.repeat(64)}`;
const row = (o: Partial<RehearsalRowView>): RehearsalRowView => ({
  id: 'r1', stack: 's', service: 'web', oldDigest: null, newDigest: null, network: 'sealed', result: null, reasons: [], report: null,
  startedAt: '2026-12-10T10:00:00.000Z', finishedAt: null, ...o,
});

test('badge: running, passed, dry-run pass, notes, advisory, failed, not rehearsed', () => {
  assert.deepEqual(rehearsalBadge(row({})), { label: 'Rehearsing...', variant: 'outline' });
  const done = { finishedAt: '2026-12-10T10:01:00.000Z' };
  assert.deepEqual(rehearsalBadge(row({ ...done, result: 'passed' })), { label: 'Rehearsal passed', variant: 'success' });
  assert.deepEqual(rehearsalBadge(row({ ...done, result: 'passed', report: { result: 'passed', reasons: [], dryRun: true } })), { label: 'Dry run passed', variant: 'secondary' });
  assert.deepEqual(rehearsalBadge(row({ ...done, result: 'passed with notes' })), { label: 'Rehearsal passed with notes', variant: 'success' });
  assert.deepEqual(rehearsalBadge(row({ ...done, result: 'advisory' })), { label: 'Rehearsal advisory', variant: 'warning' });
  assert.deepEqual(rehearsalBadge(row({ ...done, result: 'failed' })), { label: 'Rehearsal failed', variant: 'destructive' });
  assert.deepEqual(rehearsalBadge(row({ ...done, result: null })), { label: 'Not rehearsed', variant: 'secondary' });
});

test('latestFor picks the newest row of that service only', () => {
  const rows = [
    row({ id: 'old', startedAt: '2026-12-10T09:00:00.000Z' }),
    row({ id: 'other', service: 'db', startedAt: '2026-12-10T11:00:00.000Z' }),
    row({ id: 'new', startedAt: '2026-12-10T10:30:00.000Z' }),
  ];
  assert.equal(latestFor(rows, 'web')?.id, 'new');
  assert.equal(latestFor(rows, 'app'), null);
});

test('rehearseRequest sends the watcher digest, else a dry run with no digest', () => {
  assert.deepEqual(rehearseRequest({ serviceName: 'web', digest: D }), { body: { service: 'web', newDigest: D }, dryRun: false });
  assert.deepEqual(rehearseRequest({ serviceName: 'web', digest: `nginx@${D}` }), { body: { service: 'web', newDigest: `nginx@${D}` }, dryRun: false });
  assert.deepEqual(rehearseRequest({ serviceName: 'web' }), { body: { service: 'web' }, dryRun: true });
  assert.deepEqual(rehearseRequest({ serviceName: 'web', digest: 'latest' }), { body: { service: 'web' }, dryRun: true });
});

test('C01-ui P3-2: the drawer says old and new in one format, and says so when they are the same image', () => {
  const E = `sha256:${'e'.repeat(64)}`;
  assert.deepEqual(imageLines(`reg/web@${D}`, `reg/web@${E}`), { old: `old (registry digest) reg/web@${D}`, new: `new (registry digest) reg/web@${E}`, same: null });
  assert.deepEqual(imageLines('sha256:img', D), { old: 'old (image id) sha256:img', new: `new (registry digest) ${D}`, same: null });
  assert.deepEqual(imageLines(null, null), { old: 'old -', new: 'new - (dry run)', same: null });
  assert.equal(imageLines(`reg/web@${D}`, D).same, `Old and new are the same image (${D}): this run compared the image with itself.`);
  // An image id is not a registry digest: equal text proves nothing, so nothing is claimed.
  assert.equal(imageLines(D, D).same, null);
});

test('C01-ui P3-8: under a hold the earlier run says what it was for and is never green', () => {
  const done = { finishedAt: '2026-12-10T10:01:00.000Z', result: 'passed', newDigest: `reg/web@${D}` };
  assert.deepEqual(heldBadge(row(done), D), { label: 'Rehearsal passed · no recipe', variant: 'secondary' });
  const withRecipe = row({ ...done, report: { result: 'passed', reasons: [], recipeId: '0123456789abcdef' } });
  assert.deepEqual(heldBadge(withRecipe, `sha256:${'f'.repeat(64)}`), { label: 'Rehearsal passed · recipe 01234567 · other digest', variant: 'secondary' });
  assert.deepEqual(heldBadge(row({ ...done, result: 'failed' }), D), { label: 'Rehearsal failed · no recipe', variant: 'destructive' });
  assert.deepEqual(heldBadge(row({}), D), { label: 'Rehearsing...', variant: 'outline' });
});

test('C04 UI review P3: the approval screen shows the rehearsal of the recipe it shows', () => {
  const at = (id: string, recipeId: string | null, t: string) => row({ id, startedAt: t, finishedAt: t, result: 'passed', report: { result: 'passed', reasons: [], recipeId } });
  const rows = [at('r3', null, '2026-12-10T12:00:00Z'), at('r2', 'B', '2026-12-10T11:00:00Z'), at('r1', 'A', '2026-12-10T10:00:00Z'), at('r0', 'A', '2026-12-10T09:00:00Z')];
  assert.equal(rowForRecipe(rows, 'A')?.id, 'r1');
  assert.equal(rowForRecipe(rows, 'C'), null);
});

test('0.2.2: a try that did not run says why on the update row; a real result, a running one and no row say nothing', () => {
  const base: RehearsalRowView = { id: 'x', stack: 's', service: 'web', oldDigest: null, newDigest: null, network: 'sealed', result: 'not rehearsed', reasons: ['not rehearsed: rehearsals are off'], report: null, startedAt: '2026-12-28T10:00:00Z', finishedAt: '2026-12-28T10:00:01Z' };
  assert.equal(notRehearsedWhy(base), 'Last try did not run: rehearsals are off');
  assert.equal(notRehearsedWhy({ ...base, reasons: ['not rehearsed: a', 'b', 'c'] }), 'Last try did not run: a (and 2 more, in the report)');
  assert.equal(notRehearsedWhy({ ...base, result: 'failed' }), null);
  assert.equal(notRehearsedWhy({ ...base, result: null, finishedAt: null }), null);
  assert.equal(notRehearsedWhy(null), null);
});
