import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Repurposed from P9's no-local-paths guard.
 * Scans tracked files (default) or a git commit range + PR body (--range / --body)
 * to ensure no maintainer home paths, private workspaces, server disks, or personal
 * terms (supplied via NO_LOCAL_PATHS_TERMS, never hardcoded in source) leak into the repo.
 */
const ALLOWED_HOME_USERS = '(?!(?:user|me|someone|runner|agent)/)';

const RULES: ReadonlyArray<[RegExp, string]> = [
  [new RegExp(`/ho${'me'}/${ALLOWED_HOME_USERS}[\\w.-]+/`), 'a Linux home folder'],
  [new RegExp(`/Users/${ALLOWED_HOME_USERS}[\\w.-]+/`), 'a macOS home folder'],
  [/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/, 'a Windows home folder'],
  [/\/mnt\/raid/i, 'a private server RAID path'],
  [/\bICM\//, 'a private workspace path'],
  [/\b20\d\d-\d\d-\d\d-\d{6}\b/, 'a local run id'],
  // 192.168.0.x and 192.168.1.x are the examples everyone writes; any other 192.168 network is somebody's own.
  // 10.x and 172.16-31.x are not judged: the rehearsal subnets and Docker's own networks live there.
  [/\b192\.168\.(?![01]\.)\d{1,3}\.\d{1,3}\b/, 'a private LAN address'],
  // Tailscale's range, less its base address and the two made-up ones the tests use.
  [/\b100\.(?!64\.0\.0\b|100\.100\.100\b|101\.102\.103\b)(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, 'a private tailnet address'],
  [/\b[\w-]+\.ts\.net\b/, 'a private tailnet name'],
  [/[\w.+-]+@(?:gmail|outlook|hotmail|yahoo|icloud)\.com/i, 'a personal email'],
];

const IGNORE_FILES = new Set(['scripts/no-local-paths.ts', 'pnpm-lock.yaml']);

interface Hit {
  where: string;
  why: string;
  line: string;
}

function scanText(text: string, where: string | ((lineNo: number) => string), terms: string[]): Hit[] {
  const hits: Hit[] = [];
  text.split('\n').forEach((line, i) => {
    const low = line.toLowerCase();
    const matchedTerm = terms.find((t) => low.includes(t));
    const why = matchedTerm ? 'a personal term (NO_LOCAL_PATHS_TERMS)' : RULES.find(([re]) => re.test(line))?.[1];
    if (why) {
      hits.push({
        where: typeof where === 'function' ? where(i + 1) : `${where}:${i + 1}`,
        why,
        line: line.trim().slice(0, 140),
      });
    }
  });
  return hits;
}

function parseAddedLines(diff: string): Array<{ file: string; lineNo: number; text: string }> {
  const out: Array<{ file: string; lineNo: number; text: string }> = [];
  let file = '';
  let lineNo = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) {
      file = l.replace(/^\+\+\+ (b\/)?/, '');
    } else if (l.startsWith('@@')) {
      const m = /\+(\d+)/.exec(l);
      lineNo = m ? Number(m[1]) : 0;
    } else if (l.startsWith('+')) {
      out.push({ file, lineNo: lineNo++, text: l.slice(1) });
    }
  }
  return out;
}

function argVal(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? (argv[i + 1] ?? null) : null;
}

function main(argv: string[]): number {
  const terms = (process.env.NO_LOCAL_PATHS_TERMS || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const requireTerms = argv.includes('--require-terms');
  if (requireTerms && terms.length === 0) {
    console.error('no-local-paths: NO_LOCAL_PATHS_TERMS is empty (--require-terms set).');
    return 1;
  }

  const bodyPath = argVal(argv, '--body');
  const range = argVal(argv, '--range');
  const hits: Hit[] = [];

  if (bodyPath) {
    hits.push(...scanText(readFileSync(bodyPath, 'utf8'), 'PR description', terms));
  }

  if (range) {
    const log = execFileSync('git', ['log', '--format=%h%x1f%B%x1e', range], { encoding: 'utf8', maxBuffer: 1 << 26 });
    for (const chunk of log.split('\x1e').map((s) => s.trim()).filter(Boolean)) {
      const [sha, msg = ''] = chunk.split('\x1f');
      if (!sha) continue;
      hits.push(...scanText(msg, `commit ${sha}`, terms));
      const diff = execFileSync('git', ['show', '-U0', '--format=', '--no-color', '--no-ext-diff', '--first-parent', sha], {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
      });
      for (const a of parseAddedLines(diff)) {
        if (IGNORE_FILES.has(a.file)) continue;
        hits.push(...scanText(a.text, () => `${a.file}:${a.lineNo} (added in ${sha})`, terms));
      }
    }
  } else if (!bodyPath) {
    const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f.length > 0 && !IGNORE_FILES.has(f));
    for (const file of files) {
      let content = '';
      try {
        content = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      hits.push(...scanText(content, file, terms));
    }
  }

  const suffix = terms.length > 0 ? '' : ' (NO_LOCAL_PATHS_TERMS not set — personal terms not checked)';
  if (hits.length > 0) {
    console.error(`no-local-paths: ${hits.length} issue(s) found${suffix}:`);
    for (const h of hits) {
      console.error(`  ${h.where} [${h.why}]: ${h.line}`);
    }
    return 1;
  }

  console.log(`no-local-paths: OK${suffix}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
