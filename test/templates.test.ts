import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { createStackOnDisk } from '../src/server/compose.js';
import { buildComposeFromPatterns, extractHousePatterns } from '../src/server/templates.js';
import { tmpDir } from './helpers/tmp.js';

function houseStacks(t: TestContext): string {
  const stacksDir = tmpDir(t, 'quietus-stacks-');
  createStackOnDisk(
    stacksDir,
    'demo',
    [
      'services:',
      '  demo:',
      '    image: nginx:alpine',
      '    restart: unless-stopped',
      '    labels:',
      '      - sablier.enable=true',
      '      - sablier.group=demo',
      '    environment:',
      '      TZ: America/Chicago',
      '    networks:',
      '      - Proxy',
      'networks:',
      '  Proxy:',
      '    external: true',
    ].join('\n'),
    'SECRET_KEY=abc\n',
  );
  return stacksDir;
}

describe('Templates: house patterns', () => {
  it('extracts Sablier use and external networks from existing stacks', (t) => {
    const patterns = extractHousePatterns(houseStacks(t));
    assert.equal(patterns.scannedStacks, 1);
    assert.equal(patterns.hasSablier, true);
    assert.deepEqual(patterns.externalNetworks, ['Proxy']);
  });

  it('builds a new compose file that carries those patterns', (t) => {
    const tpl = buildComposeFromPatterns(extractHousePatterns(houseStacks(t)), true);
    assert.ok(tpl.includes('sablier.enable=true'));
    assert.ok(tpl.includes('Proxy'));
  });
});
