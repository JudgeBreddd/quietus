/**
 * The README and docs/ are checked against the code: every link and picture exists, every environment variable and tag
 * named is one Quietus reads, the compose example is one Quietus accepts, and the claims that were once wrong stay out.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const pages = ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'AGENTS.md', ...fs.readdirSync(path.join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
const all = pages.map(read).join('\n');
const sources = (dir: string): string =>
  fs
    .readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => read(path.join(dir, f)))
    .join('\n');
const server = sources('src/server');

/** GitHub's anchor for a heading. */
const anchor = (h: string) => h.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');

describe('README and docs', () => {
  it('links only to files, pictures and headings that exist', () => {
    for (const page of pages) {
      for (const [, target = ''] of read(page).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^https?:/.test(target)) continue;
        const [file = '', hash] = target.split('#');
        const full = path.join(root, path.dirname(page), file);
        assert.ok(fs.existsSync(full), `${page} links to ${target}`);
        if (hash) {
          const heads = [...fs.readFileSync(full, 'utf8').matchAll(/^#+ (.+)$/gm)].map((m) => anchor(m[1] ?? ''));
          assert.ok(heads.includes(hash), `${page} links to ${target}: no such heading`);
        }
      }
    }
  });

  it('names only environment variables the server reads, and all of the ones config.ts reads', () => {
    for (const name of new Set(all.match(/\bQUIETUS_[A-Z_]+\b/g))) assert.ok(server.includes(name), `${name} is not read by the server`);
    const internal = new Set(['QUIETUS_WINDOW_TICK_MS']); // for the live checks
    for (const name of new Set(read('src/server/config.ts').match(/\bQUIETUS_[A-Z_]+\b/g)))
      if (!internal.has(name)) assert.ok(read('docs/configuration.md').includes(`\`${name}\``), `${name} is not in docs/configuration.md`);
  });

  it('names every update policy and only tags the server acts on', () => {
    const readme = read('README.md');
    for (const tier of ['unassigned', 'auto-all', 'auto-minor', 'agent-only', 'pinned']) {
      assert.ok(server.includes(`'${tier}'`));
      assert.ok(readme.includes(`| \`${tier}\` |`), `${tier} is not in the policy table`);
    }
    const table = readme.slice(readme.indexOf('| Tag | Effect |'));
    const tags = [...table.slice(0, table.indexOf('\n\n')).matchAll(/^\| `([a-z-]+)/gm)].map((m) => m[1] ?? '');
    assert.ok(tags.length >= 5);
    for (const tag of tags) assert.match(server, new RegExp(`['"/^]${tag}[':]`), `the server does nothing with the tag ${tag}`);
  });

  it('has a compose example that mounts the stacks folder at one path and names the published image', () => {
    const block = /```yaml\n([\s\S]*?)```/.exec(read('README.md'))?.[1] ?? '';
    const q = (parse(block) as { services: { quietus: { image: string; environment: Record<string, string>; volumes: string[]; ports: string[] } } }).services.quietus;
    const dir = q.environment.QUIETUS_STACKS_DIR;
    assert.ok(q.volumes.includes(`${dir}:${dir}`));
    assert.ok(q.volumes.some((v) => v.endsWith(':/data')) && q.volumes.some((v) => v.endsWith(':/backups')));
    assert.equal(q.image, 'ghcr.io/judgebreddd/quietus:latest');
    assert.deepEqual(q.ports, ['8088:8088']);
  });

  it('gives the version in package.json', () => {
    const { version } = JSON.parse(read('package.json')) as { version: string };
    assert.ok(read('README.md').includes(`Version ${version}`));
  });

  it('lists every system folder the protected check skips', () => {
    const list = /SHARED_HOST_PATHS = \[([^\]]+)\]/.exec(server)?.[1] ?? '';
    const doc = read('docs/protected-stacks.md');
    // Not places anyone keeps data: kernel and device paths, and /var/run, which is /run.
    for (const [, p = ''] of list.matchAll(/'([^']+)'/g)) if (!['/proc', '/sys', '/dev', '/var/run'].includes(p)) assert.ok(doc.includes(`\`${p}\``), `${p} is not named`);
  });

  it('does not repeat claims that are not true', () => {
    for (const wrong of [/ntfy|gotify|apprise|heartbeat|weekly digest/i, /never (jump|change)s? (a )?major/i, /restored and queried/i, /every new image .*(shadow|isolated)/i, /\bsbx\b/i])
      assert.doesNotMatch(all, wrong);
  });
});
