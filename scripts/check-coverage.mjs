// Runs every test/*.test.ts with Node's built-in coverage (through tsx), prints the per-file table, and fails
// when line coverage of src/ drops under package.json `quietus.coverageFloor` or fewer cases run than `quietus.testFloor`. Only ever run inside the dev space.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

// With file arguments (the dev space's test_files) it runs those. The floors are checked only for the whole suite: no
// arguments, or every test file except package.json `quietus.levelledTests` (a split `all`); fewer files is a named-file
// run, which runs plain, as `tsx --test` did.
// Recursive: test/browser/*.test.ts (level browser, T08) are in the set too.
const all = fs.readdirSync('test', { recursive: true }).map(String).filter((f) => f.endsWith('.test.ts')).sort().map((f) => `test/${f}`);
const levelled = JSON.parse(fs.readFileSync('package.json', 'utf8')).quietus?.levelledTests ?? [];
// --basic: every test file except the levelled ones, which need a Chromium or a Docker daemon (they have their own CI jobs).
const given = process.argv[2] === '--basic' ? all.filter((f) => !levelled.includes(f)) : process.argv.slice(2).map((f) => f.replace(/^\.\//, ''));
const missing = all.filter((f) => !given.includes(f) && !levelled.includes(f));
const full = !given.length || !missing.length;
// Fail closed on drift: the dev space passes no "this is all" signal, so a list over half the suite that is not the
// whole basic set is taken as a split `all` whose recipe [levels] gained a file quietus.levelledTests lacks.
// ponytail: a named run of more than half the files is refused too; stage `all` instead.
if (given.length && missing.length && given.length * 2 > all.length) {
  console.error(`check-coverage: ${given.length} of ${all.length} test files given, so this looks like a split \`all\`, but these are ` +
    `neither given nor in package.json quietus.levelledTests (add them there if the recipe runs them at another level): ${missing.join(', ')}`);
  process.exit(1);
}
if (!full) console.log(`floors not checked: ${given.length} of ${all.length} test files`);
const files = given.length ? given : all;
const args = full
  ? ['--import', 'tsx', '--enable-source-maps', '--test', '--experimental-test-coverage', '--test-coverage-include=src/**', '--test-reporter=spec', ...files]
  : ['--import', 'tsx', '--enable-source-maps', '--test', ...files];
const run = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
// exitCode, never process.exit: exit right after a large write cut off the failing tests' names (c04-ui round 2 P3).
class Fail extends Error {}
if (run.status !== 0) process.exitCode = run.status ?? 1;
else if (full) {
  try {
    check();
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    console.error(`check-coverage: ${e.message}`);
    process.exitCode = 1;
  }
}

function check() {
  // The runner's own summary lines start with "ℹ"; the last match wins so a test that prints a look-alike cannot stand in.
  const line = [...run.stdout.matchAll(/^ℹ all files\s*\|\s*([\d.]+)/gm)].at(-1);
  // Passed cases, not "tests": that total also counts skipped and todo cases, so a case turned into it.skip would hide.
  const count = [...run.stdout.matchAll(/^ℹ pass (\d+)$/gm)].at(-1);
  const { coverageFloor: floor, testFloor } = JSON.parse(fs.readFileSync('package.json', 'utf8')).quietus ?? {};
  if (!line) fail('no "all files" row in the coverage table (is coverage on?)');
  if (!count) fail('no "pass N" line in the runner summary');
  if (typeof floor !== 'number' || !Number.isFinite(floor)) fail('package.json has no numeric quietus.coverageFloor');
  if (!Number.isInteger(testFloor)) fail('package.json has no whole-number quietus.testFloor');
  const pct = Number(line[1]);
  const tests = Number(count[1]);
  if (!Number.isFinite(pct)) fail(`could not read a coverage number from "${line[0]}"`);
  // The coverage floor is coarse (a small test file moves it by a few lines); the case count is exact.
  if (tests < testFloor) fail(`${tests} test cases passed, under the floor ${testFloor} (a test file or case deleted or skipped?)`);
  // A server file no test loads has no row in the table and does not lower the total: name it. Printed only.
  const unloaded = fs.readdirSync('src/server', { recursive: true }).map(String)
    .filter((f) => f.endsWith('.ts') && !new RegExp(`^ℹ\\s+${f.split('/').pop().replace(/\./g, '\\.')}\\s+\\|`, 'm').test(run.stdout));
  if (unloaded.length) console.log(`no test loads: ${unloaded.map((f) => `src/server/${f}`).join(', ')}`);
  if (pct < floor) fail(`line coverage ${pct}% is under the floor ${floor}% (a test file deleted, or code added untested?)`);
  console.log(`coverage: ${pct}% of lines (floor ${floor}%), ${tests} passed cases (floor ${testFloor}; ${process.version}, ${files.length} test files)`);
}

function fail(msg) {
  throw new Fail(msg);
}
