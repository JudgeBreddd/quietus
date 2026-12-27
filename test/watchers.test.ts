import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { QuietusDB } from '../src/server/db.js';
import { classifySemverDiff, decideUpdateAction, detectInstalledWatchers, isWithinUpdateWindow, parseWatcherPayload } from '../src/server/watchers.js';
import { makeContainer, makeStack } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

const majorN8n = () =>
  parseWatcherPayload('wud', {
    name: 'n8n',
    image: { name: 'n8nio/n8n', tag: { value: '2.45.7' } },
    result: { tag: '3.0.0' },
  });

describe('Watchers', () => {
  it('classifies patch, minor and major semver steps', () => {
    assert.equal(classifySemverDiff('1.2.3', '1.2.4'), 'patch');
    assert.equal(classifySemverDiff('v2.1.0', 'v2.3.0'), 'minor');
    assert.equal(classifySemverDiff('2.45.7', '3.0.0'), 'major');
  });

  it('parses a WUD payload into a major update event', () => {
    const ev = majorN8n();
    assert.ok(ev);
    assert.equal(ev.semverDiff, 'major');
  });

  it('routes a major update on an auto-minor stack to the agent queue', (t) => {
    const ev = majorN8n();
    assert.ok(ev);
    const db = new QuietusDB(path.join(tmpDir(t, 'quietus-watch-'), 'quietus.db'));
    db.upsertDiscoveredContainers([
      makeContainer({ id: 'c2', name: 'n8n', stackName: 'n8n', serviceName: 'n8n', image: 'n8nio/n8n:2.45.7', currentTag: '2.45.7' }),
    ]);
    const updated = db.updateStack('n8n', { tier: 'auto-minor' })!;
    assert.equal(decideUpdateAction(updated, ev), 'queue-agent');
  });

  it('detects installed Diun, WUD and Watchtower containers by image', () => {
    const detected = detectInstalledWatchers([
      makeContainer({ name: 'my-diun', image: 'crazymax/diun:latest' }),
      makeContainer({ name: 'my-wud', image: 'getwud/wud:latest' }),
      makeContainer({ name: 'wt', image: 'nickfedor/watchtower:1.23.2' }),
    ]);
    assert.deepEqual(
      detected.map((d) => d.kind),
      ['diun', 'wud', 'watchtower'],
    );
  });
});

describe('Update windows (window:HH-HH tags, local machine time)', () => {
  const at0300 = new Date(2026, 11, 8, 3, 15, 0);
  const at1400 = new Date(2026, 11, 8, 14, 0, 0);
  const at2330 = new Date(2026, 11, 8, 23, 30, 0);

  it('allows any time when the stack has no window tag', () => {
    assert.equal(isWithinUpdateWindow([], at1400).allowed, true);
  });

  it('allows inside a same-day window and refuses outside it', () => {
    assert.equal(isWithinUpdateWindow(['window:02-05'], at0300).allowed, true);
    assert.equal(isWithinUpdateWindow(['window:02-05'], at1400).allowed, false);
  });

  it('wraps an overnight window past midnight', () => {
    assert.equal(isWithinUpdateWindow(['window:22-04'], at2330).allowed, true);
    assert.equal(isWithinUpdateWindow(['window:22-04'], at0300).allowed, true);
    assert.equal(isWithinUpdateWindow(['window:22-04'], at1400).allowed, false);
  });

  it('treats window:HH as that one hour', () => {
    assert.equal(isWithinUpdateWindow(['window:03'], at0300).allowed, true);
    assert.equal(isWithinUpdateWindow(['window:03'], at1400).allowed, false);
  });
});

describe('makeStack builds a StackRecord the server code accepts', () => {
  it('decides queue-agent for a major update on an auto-minor stack', () => {
    const ev = parseWatcherPayload('wud', { name: 'n8n', image: { name: 'n8nio/n8n', tag: { value: '2.45.7' } }, result: { tag: '3.0.0' } });
    assert.ok(ev);
    assert.equal(decideUpdateAction(makeStack({ name: 'n8n', tier: 'auto-minor' }), ev), 'queue-agent');
  });
});
