import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { editServiceImageTagChecked, updateServiceImageTag } from '../src/server/compose.js';
import { tmpDir } from './helpers/tmp.js';

/**
 * R25: the optional git commit holds the Quietus edit and nothing else. A real git repository in a temp folder:
 * `app/docker-compose.yml` (and `app/.env` when given), with `tracked` committed first.
 */
function repo(t: TestContext, opts: { image?: string; env?: string; tracked?: string[] } = {}) {
  const root = tmpDir(t, 'quietus-r25-');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'quietus-test');
  git('config', 'user.email', 'quietus-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(root, 'app'));
  const composePath = path.join(root, 'app', 'docker-compose.yml');
  fs.writeFileSync(composePath, ['services:', '  app:', `    image: ${opts.image ?? 'example/app:1.0.0'}`, ''].join('\n'));
  if (opts.env !== undefined) fs.writeFileSync(path.join(root, 'app', '.env'), opts.env);
  fs.writeFileSync(path.join(root, 'README.md'), 'stacks\n');
  git('add', '--', 'README.md', ...(opts.tracked ?? ['app/docker-compose.yml']));
  git('commit', '-q', '-m', 'first');
  /** The files of the newest commit, and its subject. */
  const head = () => ({
    subject: git('log', '-1', '--format=%s').trim(),
    files: git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').filter(Boolean).sort(),
  });
  /**
   * `git status --porcelain` lines (XY path): the first letter is the staged state. The edit's own .bak is left out
   * (untracked; the caller removes it when the update ends).
   */
  const status = () => git('status', '--porcelain', '--untracked-files=all').split('\n').filter((l) => l && !l.endsWith('.bak'));
  /** A half-finished change of the user's, staged. */
  const stageNotes = () => {
    fs.writeFileSync(path.join(root, 'notes.txt'), 'half-finished\n');
    git('add', '--', 'notes.txt');
  };
  return { root, composePath, git, head, status, stageNotes };
}

describe('R25: the optional git commit contains the Quietus edit and nothing else', () => {
  it('a staged unrelated file is not in the Quietus commit', async (t) => {
    const r = repo(t);
    r.stageNotes();

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, true);
    assert.deepEqual(r.head(), { subject: 'quietus: update app to 2.0.0', files: ['app/docker-compose.yml'] });
  });

  it('a staged unrelated file stays staged', async (t) => {
    const r = repo(t);
    r.stageNotes();

    await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.deepEqual(r.status(), ['A  notes.txt']);
  });

  it('the checked edit (the updater\'s path) commits by path too', async (t) => {
    const r = repo(t);
    r.stageNotes();
    const images = () => Promise.resolve({ app: /image: (\S+)/.exec(fs.readFileSync(r.composePath, 'utf8'))![1]! });

    const edit = await editServiceImageTagChecked(r.composePath, 'app', '2.0.0', images);

    assert.equal(edit.gitCommitted, true);
    assert.deepEqual(r.head().files, ['app/docker-compose.yml']);
    assert.deepEqual(r.status(), ['A  notes.txt']);
  });

  it('a tag in a .env the repository tracks: the commit is the .env alone', async (t) => {
    const r = repo(t, { image: 'example/app:${TAG}', env: 'TAG=1.0.0\n', tracked: ['app/docker-compose.yml', 'app/.env'] });
    r.stageNotes();

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, true);
    assert.deepEqual(r.head().files, ['app/.env']);
    assert.deepEqual(r.status(), ['A  notes.txt']);
  });

  it('a tag in a .env the repository does not track: the .env is never added, and nothing is committed', async (t) => {
    const r = repo(t, { image: 'example/app:${TAG}', env: 'TAG=1.0.0\n' });
    r.stageNotes();

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, false);
    assert.equal(r.head().subject, 'first');
    assert.deepEqual(r.status(), ['A  notes.txt', '?? app/.env']);
  });

  it('a compose file the repository does not track yet is added and committed alone', async (t) => {
    const r = repo(t, { tracked: [] });
    r.stageNotes();

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, true);
    assert.deepEqual(r.head().files, ['app/docker-compose.yml']);
    assert.deepEqual(r.status(), ['A  notes.txt']);
  });

  it('review: an untracked compose file whose commit fails is not left staged', async (t) => {
    const r = repo(t, { tracked: [] });
    // The commit is refused (as it is with no user.email set): a pre-commit hook that fails.
    fs.writeFileSync(path.join(r.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, false);
    assert.equal(r.head().subject, 'first');
    assert.deepEqual(r.status(), ['?? app/docker-compose.yml']);
  });

  it('review: a commit that was written but reported as failed leaves no staged deletion of the compose file', async (t) => {
    const r = repo(t, { tracked: [] });
    // The commit lands, then git is cut off: a post-commit hook prints more than the caller's output buffer holds.
    fs.writeFileSync(path.join(r.root, '.git', 'hooks', 'post-commit'), "#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' x >&2\n", { mode: 0o755 });

    const edit = await updateServiceImageTag(r.composePath, 'app', '2.0.0');

    assert.equal(edit.gitCommitted, false);
    assert.deepEqual(r.head(), { subject: 'quietus: update app to 2.0.0', files: ['app/docker-compose.yml'] });
    assert.deepEqual(r.status(), []);
  });

  it('review: a folder name with pattern characters commits that folder only, not the files the pattern matches', async (t) => {
    const r = repo(t);
    // `a[b]/docker-compose.yml` read as a pattern also matches `ab/docker-compose.yml`, which the user is editing.
    for (const folder of ['a[b]', 'ab']) {
      fs.mkdirSync(path.join(r.root, folder));
      fs.writeFileSync(path.join(r.root, folder, 'docker-compose.yml'), ['services:', '  app:', '    image: example/app:1.0.0', ''].join('\n'));
    }
    r.git('add', '--', ':(literal)a[b]/docker-compose.yml', 'ab/docker-compose.yml');
    r.git('commit', '-q', '-m', 'two more stacks');
    fs.appendFileSync(path.join(r.root, 'ab', 'docker-compose.yml'), '# half-finished\n');

    const edit = await updateServiceImageTag(path.join(r.root, 'a[b]', 'docker-compose.yml'), 'app', '2.0.0');

    assert.equal(edit.gitCommitted, true);
    assert.deepEqual(r.head().files, ['a[b]/docker-compose.yml']);
    assert.deepEqual(r.status(), [' M ab/docker-compose.yml']);
  });
});
