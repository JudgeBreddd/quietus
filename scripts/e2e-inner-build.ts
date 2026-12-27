/**
 * Turns scripts/e2e-inner.ts (typed against the source) into the run.mjs that e2e-live.ts runs inside the image
 * under test: each file is transpiled on its own (types are only erased, never checked here: `pnpm run typecheck`
 * does that), server imports are pointed at the image's built code and the test helpers at transpiled copies.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** Source file (from the repo root) -> file name in the folder mounted at /e2e. */
const FILES: Array<[string, string]> = [
  ['scripts/e2e-inner.ts', 'run.mjs'],
  ['test/helpers/fake-docker.ts', 'fake-docker.mjs'],
  ['test/helpers/make-stack.ts', 'make-stack.mjs'],
];

export function buildInnerScript(repoRoot: string, outDir: string): void {
  for (const [src, out] of FILES) {
    const { outputText } = ts.transpileModule(fs.readFileSync(path.join(repoRoot, src), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: src,
    });
    const js = outputText
      .replace(/(['"])(?:\.\.\/)+src\/server\/([\w-]+)\.js\1/g, "'/app/dist/server/$2.js'")
      .replace(/(['"])\.\.\/test\/helpers\/([\w-]+)\.js\1/g, "'./$2.mjs'");
    // Anything still relative to the repo would fail inside the image, after the test containers are up.
    const stray = js.match(/['"]\.\.\/[^'"]*['"]/);
    if (stray) throw new Error(`${src}: import not available in the image: ${stray[0]}`);
    fs.writeFileSync(path.join(outDir, out), js, 'utf8');
  }
}
