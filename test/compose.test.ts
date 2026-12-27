import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  createStackOnDisk,
  listStackFiles,
  previewOrApplyComposeLabels,
  readJailedStackFile,
  resolveJailedStackFile,
  writeJailedStackFile,
} from '../src/server/compose.js';
import { tmpDir } from './helpers/tmp.js';

function demoStackDir(t: TestContext): string {
  const composePath = createStackOnDisk(tmpDir(t, 'quietus-stacks-'), 'demo', 'services:\n  demo:\n    image: nginx:alpine\n', 'SECRET_KEY=abc\n');
  return path.dirname(composePath);
}

describe('Compose: jailed stack file editor', () => {
  it('refuses a path that climbs out of the stack folder', (t) => {
    assert.throws(() => resolveJailedStackFile(demoStackDir(t), '../../etc/passwd'), /Path traversal/);
  });

  it('refuses a symlink that points outside the stack folder', (t) => {
    const base = tmpDir(t, 'quietus-sym-');
    const stackDir = path.join(base, 'mystack');
    const outsideFile = path.join(base, 'secret.txt');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'top-secret', 'utf8');
    fs.symlinkSync(outsideFile, path.join(stackDir, 'escape.txt'));
    assert.throws(() => resolveJailedStackFile(stackDir, 'escape.txt'), /symlink points outside/);
  });

  it('lists the compose file and .env', (t) => {
    const files = listStackFiles(demoStackDir(t));
    assert.equal(files.some((f) => f.relPath === 'docker-compose.yml'), true);
    assert.equal(files.some((f) => f.relPath === '.env'), true);
  });

  it('keeps a .bak copy when a file is saved', (t) => {
    const stackDir = demoStackDir(t);
    const saved = writeJailedStackFile(stackDir, 'docker-compose.yml', readJailedStackFile(stackDir, 'docker-compose.yml') + '\n# edited\n');
    assert.ok(saved.backupPath && fs.existsSync(saved.backupPath));
  });

  it('refuses to save invalid YAML', (t) => {
    assert.throws(() => writeJailedStackFile(demoStackDir(t), 'docker-compose.yml', 'services:\n  bad: [unclosed'), /Invalid YAML/);
  });
});

describe('Compose: bulk label macros', () => {
  function labelledCompose(t: TestContext): string {
    const stackDir = path.join(tmpDir(t, 'quietus-labels-'), 'mystack');
    fs.mkdirSync(stackDir, { recursive: true });
    const composePath = path.join(stackDir, 'docker-compose.yml');
    fs.writeFileSync(
      composePath,
      ['# Keep this comment', 'services:', '  web:', '    image: nginx:1.25', '    labels:', '      - diun.enable=true', '      - diun.watch_repo=true'].join('\n'),
      'utf8',
    );
    return composePath;
  }

  it('sets labels, fills {{STACK_NAME}} and keeps comments', (t) => {
    const composePath = labelledCompose(t);
    const setRes = previewOrApplyComposeLabels({
      composePath,
      stackName: 'mystack',
      action: 'set',
      entries: ['sablier.enable=true', 'sablier.group={{STACK_NAME}}'],
      apply: true,
    });
    assert.equal(setRes.changed, true);
    const afterSet = fs.readFileSync(composePath, 'utf8');
    assert.ok(afterSet.includes('# Keep this comment'));
    assert.ok(afterSet.includes('sablier.group=mystack'));
  });

  it('removes every label matching a glob', (t) => {
    const composePath = labelledCompose(t);
    const rmRes = previewOrApplyComposeLabels({ composePath, stackName: 'mystack', action: 'remove', entries: ['diun.*'], apply: true });
    assert.equal(rmRes.changed, true);
    assert.equal(rmRes.removed.length, 2);
    assert.equal(fs.readFileSync(composePath, 'utf8').includes('diun.'), false);
  });
});
