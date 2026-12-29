import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ContainerRecord, PendingUpdate, StackRecord } from '../src/shared/types.js';
import { stackFace } from '../src/client/lib/stack-face.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';

const app = (c: Partial<ContainerRecord> = {}, s: Partial<StackRecord> = {}): StackRecord =>
  makeStack({ name: 'shop', tier: 'auto-minor', composeFile: '/s/shop/docker-compose.yml', containers: [makeContainer({ name: 'shop-db', serviceName: 'db', ...c })], ...s });
const up = (p: Partial<PendingUpdate> = {}): PendingUpdate => ({ serviceName: 'db', containerName: 'shop-db', currentTag: '15.1', newTag: '15.2', semverDiff: 'patch', watcher: 'wud', detectedAt: '2026-12-01T00:00:00Z', ...p });
const hold = { since: '2026-12-01T00:00:00Z', reason: 'the old image is gone' } as StackRecord['hold'];

describe('one sentence and one main button', () => {
  const cases: [string, StackRecord, string, RegExp, string | null][] = [
    ['healthy', app(), 'healthy', /^Running well\. Nothing to do\.$/, 'Back up now'],
    ['working', app({}, { activity: { op: 'backup', startedAt: new Date().toISOString() } as StackRecord['activity'] }), 'working', /^Backing up/, null],
    ['held wins over everything else', app({ state: 'exited', exitCode: 1 }, { hold, pendingUpdates: [up()] }), 'hold', /^On hold/, 'I checked it, start it again'],
    ['not compose', app({}, { composeFile: null }), 'loose', /outside a compose file/, null],
    ['stopped by the owner', app({ state: 'exited', exitCode: 0 }, { operatorStopped: { 'shop-db': '2026-12-01T00:00:00Z' } }), 'stopped', /^You stopped this app/, 'Start'],
    ['no containers', app({}, { containers: [] }), 'stopped', /not set up/, 'Start'],
    ['unhealthy', app({ health: 'unhealthy', diagnosis: 'curl: refused' }), 'unhealthy', /^The app runs, but fails its health check/, 'Restart'],
    ['crashed', app({ state: 'exited', exitCode: 137 }), 'crashed', /^The app stopped, and nobody asked/, 'Start'],
    ['asleep', app({ state: 'exited', exitCode: 0, health: 'sleeping' }), 'asleep', /^Asleep/, 'Wake it up'],
    ['an update', app({}, { pendingUpdates: [up()] }), 'update', /ready for db: 15\.1 to 15\.2\.$/, 'Update now'],
    ['an update for the agent', app({}, { pendingUpdates: [up({ newTag: '16', semverDiff: 'major' })] }), 'update', /15\.1 to 16/, 'Let the agent do it'],
    ['a move', app({}, { pendingUpdates: [up({ newTag: '16', semverDiff: 'major', databaseHold: 'major', move: true })] }), 'update', /15\.1 to 16/, 'Move now'],
    ['a cost to approve', app({}, { pendingUpdates: [up({ recipeCosts: true })] }), 'update', /ready/, 'Review and approve'],
    ['a new build of the same name', app({}, { pendingUpdates: [up({ currentTag: 'latest', newTag: 'latest' })] }), 'update', /a new build of latest/, 'Update now'],
    ['nothing can install it: no dead button', app({}, { pendingUpdates: [up({ heldReason: 'no digest' })] }), 'update', /ready/, 'Back up now'],
  ];
  for (const [what, s, state, says, label] of cases) {
    it(what, () => {
      const f = stackFace(s);
      assert.equal(f.state, state);
      assert.match(f.says, says);
      assert.equal(f.main?.label ?? null, label);
    });
  }

  it('a waiting update says why it waits and what ends it; the one a button can install goes first', () => {
    const wait = { why: 'It is a big step.', ends: 'You press Update now.', owner: true, since: '', link: null };
    assert.equal(stackFace(app({}, { pendingUpdates: [up({ wait })] })).more, 'It is a big step. You press Update now.');
    const two = stackFace(app({}, { pendingUpdates: [up({ heldReason: 'x' }), up({ serviceName: 'web', newTag: '3' })] }));
    assert.equal(two.update?.serviceName, 'web');
    assert.match(two.says, /1 more below/);
    const parts = app({}, { containers: ['a', 'b', 'c', 'd'].map((n) => makeContainer({ name: n, health: n === 'd' ? 'healthy' : 'unhealthy' })) });
    assert.equal(stackFace(parts).says, 'a, b and 1 more run, but fail their health check.');
  });
});
