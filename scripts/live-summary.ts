/**
 * The summary rules for scripts/e2e-live.ts, kept pure so unit tests can hold them (T04).
 * A check that was requested and did not pass is a failure, whatever the reason:
 * it failed, it was skipped (no browser), or the run never reached it.
 */
export type CheckOutcome = 'passed' | 'failed' | 'skipped';

export interface LiveCheck {
  name: string;
  requested: boolean;
  /** Undefined = the run never reached this check. */
  outcome?: CheckOutcome;
  detail?: string;
}

export interface LiveSummary {
  lines: string[];
  failed: number;
  exitCode: 0 | 1;
}

/** Checks 1-5 run inside one container, which prints `PASS <n> |` for each check that passes. */
export const BASE_CHECKS = [
  '1 Postgres 16 backup + migration rollback',
  '2 MariaDB 11 Restic backup + migration rollback',
  '3 named-volume backup + restore',
  '4 shadow dry-run cleaned up',
  '5 update window defers then runs',
] as const;
export const INNER_EXIT_CHECK = 'inner run exit code';

/**
 * ponytail: a local stand-in for the redact() of spec-phase-11-12 (not on main yet); swap it in once merged.
 * Masks Anthropic keys and NAME=value where NAME holds TOKEN, KEY, SECRET or PASSWORD.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***')
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Za-z0-9_]*)=[^\s'"]+/gi, '$1=***');
}

/**
 * Outcomes of checks 1-5 from the inner run's stdout, plus one entry for its exit code.
 * The inner script stops at its first failure, so the first check without a PASS line failed
 * and the checks after it never ran.
 */
export function baseOutcomes(out: string, code: number): LiveCheck[] {
  const checks: LiveCheck[] = BASE_CHECKS.map((name) => ({ name, requested: true }));
  const firstMissing = checks.findIndex((_, i) => !new RegExp(`^PASS ${i + 1} \\|`, 'm').test(out));
  const reached = firstMissing === -1 ? checks.length : firstMissing;
  for (let i = 0; i < reached; i++) checks[i]!.outcome = 'passed';
  if (firstMissing !== -1) {
    checks[firstMissing]!.outcome = 'failed';
    checks[firstMissing]!.detail = 'no PASS line (see the log above)';
  }
  checks.push({
    name: INNER_EXIT_CHECK,
    requested: true,
    outcome: code === 0 ? 'passed' : 'failed',
    ...(code === 0 ? {} : { detail: `inner run exited ${code}` }),
  });
  return checks;
}

export function summarizeLiveChecks(checks: LiveCheck[]): LiveSummary {
  const lines: string[] = [];
  let failed = 0;
  for (const c of checks) {
    if (!c.requested) {
      lines.push(`not requested | ${c.name}`);
    } else if (c.outcome === 'passed') {
      lines.push(`passed        | ${c.name}`);
    } else {
      failed++;
      let why: string;
      if (c.outcome === 'skipped') why = c.detail ? `skipped (${c.detail})` : 'skipped';
      else why = c.detail ?? (c.outcome === undefined ? 'did not run' : 'failed');
      lines.push(`failed        | ${c.name}: ${redactSecrets(why)}`);
    }
  }
  lines.push(failed === 0 ? 'ALL REQUESTED LIVE CHECKS PASSED' : `${failed} REQUESTED LIVE CHECK(S) FAILED`);
  return { lines, failed, exitCode: failed === 0 ? 0 : 1 };
}
