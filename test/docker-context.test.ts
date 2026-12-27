import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// The image build runs `tsc --noEmit` over what the Dockerfile's build stage copies, minus .dockerignore.
// A copied file that imports something not copied (test/ for example) breaks `docker build` (t06b review).
const repo = path.resolve('.');

function buildStageCopies(): string[] {
  const dockerfile = fs.readFileSync(path.join(repo, 'Dockerfile'), 'utf8');
  const stage = dockerfile.split(/^FROM /m)[1] ?? '';
  const out: string[] = [];
  for (const line of stage.split('\n')) {
    const m = line.match(/^COPY\s+(?!--from)(.+)$/);
    if (!m?.[1]) continue;
    const parts = m[1].trim().split(/\s+/);
    out.push(...parts.slice(0, -1).map((p) => p.replace(/\*$/, '')));
  }
  return out;
}

// Docker's rules: each pattern is matched from the context root (a bare `dist` is the root dist only; `**/dist`
// is any depth), excluding a folder excludes everything under it, and the last matching line wins (`!` re-includes).
function globRegex(pattern: string): RegExp {
  const body = pattern.replace(/^\/+|\/+$/g, '').split(/(\*\*\/?|\*|\?)/).map((part) => {
    if (part === '**/') return '(?:.*/)?';
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    if (part === '?') return '[^/]';
    return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${body}$`);
}

function ignoredBy(rules: string, rel: string): boolean {
  const lines = rules.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const prefixes = rel.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'));
  let out = false;
  for (const line of lines) {
    const negate = line.startsWith('!');
    const re = globRegex(negate ? line.slice(1) : line);
    if (prefixes.some((p) => re.test(p))) out = !negate;
  }
  return out;
}

function ignored(rel: string): boolean {
  return ignoredBy(fs.readFileSync(path.join(repo, '.dockerignore'), 'utf8'), rel);
}

// tsconfig `paths` (`@shared/*` -> `src/shared/*`), so an aliased import is checked like a relative one.
const aliases = Object.entries(
  (JSON.parse(fs.readFileSync(path.join(repo, 'tsconfig.json'), 'utf8')) as { compilerOptions?: { paths?: Record<string, string[]> } })
    .compilerOptions?.paths ?? {},
).map(([from, to]) => [from.replace(/\*$/, ''), (to[0] ?? '').replace(/\*$/, '')] as const);

/** Repo-relative target of an import specifier, or null for a package. */
function specTarget(file: string, spec: string): string | null {
  if (spec.startsWith('./') || spec.startsWith('../')) return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  const alias = aliases.find(([from]) => spec.startsWith(from));
  return alias ? path.posix.normalize(alias[1] + spec.slice(alias[0].length)) : null;
}

/** Every spelling TypeScript resolves the target to: .js -> .ts/.tsx, .mjs -> .mts, .cjs -> .cts, none -> index. */
function candidates(target: string): string[] {
  if (/\.mjs$/.test(target)) return [target, target.replace(/\.mjs$/, '.mts')];
  if (/\.cjs$/.test(target)) return [target, target.replace(/\.cjs$/, '.cts')];
  const base = target.replace(/\.jsx?$/, '');
  return [target, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`];
}

function inContext(rel: string, copies: string[]): boolean {
  return !ignored(rel) && copies.some((c) => rel === c || rel.startsWith(`${c}/`));
}

const TS_FILE = /\.(?:tsx?|mts|cts)$/;

function tsFiles(rel: string): string[] {
  const abs = path.join(repo, rel);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return TS_FILE.test(rel) ? [rel] : [];
  return fs.readdirSync(abs, { recursive: true }).map((f) => path.posix.join(rel, String(f))).filter((f) => TS_FILE.test(f));
}

const IMPORT_SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

describe('Docker build context (t06b)', () => {
  const copies = buildStageCopies();

  it('the build stage copies src and scripts', () => {
    assert.ok(copies.includes('src') && copies.includes('scripts'), copies.join(' '));
  });

  it('every copied TypeScript file imports only files the build copies', () => {
    const bad: string[] = [];
    for (const file of copies.flatMap(tsFiles).filter((f) => inContext(f, copies))) {
      const text = fs.readFileSync(path.join(repo, file), 'utf8');
      // `from '...'` (import and export), a bare `import '...'` and a dynamic `import('...')`.
      for (const m of text.matchAll(IMPORT_SPEC)) {
        const target = specTarget(file, m[1] ?? '');
        if (target === null) continue;
        if (!candidates(target).some((c) => fs.existsSync(path.join(repo, c)) && inContext(c, copies))) bad.push(`${file} -> ${m[1]}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('the import scan sees dynamic, bare and aliased imports', () => {
    const specs = (t: string) => [...t.matchAll(IMPORT_SPEC)].map((m) => m[1]);
    assert.deepEqual(specs(`const a = await import('../x.js'); import './side.js'; export { b } from "@shared/types.js";`),
      ['../x.js', './side.js', '@shared/types.js']);
    assert.equal(specTarget('src/server/a.ts', '@shared/types.js'), 'src/shared/types.js');
    assert.equal(specTarget('src/server/a.ts', 'hono'), null);
    assert.ok(candidates('scripts/x.mjs').includes('scripts/x.mts'));
  });

  it('.dockerignore patterns match from the root, as Docker does', () => {
    assert.equal(ignoredBy('dist', 'dist/a.js'), true);
    assert.equal(ignoredBy('dist', 'src/dist/a.ts'), false);
    assert.equal(ignoredBy('**/dist', 'src/dist/a.ts'), true);
    assert.equal(ignoredBy('*.log', 'a.log'), true);
    assert.equal(ignoredBy('*.log', 'logs/a.log'), false);
    assert.equal(ignoredBy('scripts\n!scripts/keep.ts', 'scripts/keep.ts'), false);
  });

  it('the live checks script stays out of the image but on disk for e2e-live.ts', () => {
    assert.ok(ignored('scripts/e2e-inner.ts'));
    assert.ok(fs.existsSync(path.join(repo, 'scripts/e2e-inner.ts')));
  });
});
