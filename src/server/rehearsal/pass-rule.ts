/**
 * C01 branch 4: the pass rule (spec-phase-13 § a7 step 8, § a10). Pure: takes what the runner saw on the
 * baseline (old digest) and candidate (new digest) runs and the mount plan's lines, returns the result.
 *
 * Stack result order, best first: `passed`, `passed with notes`, `advisory`, then `failed` and
 * `not rehearsed (reason)`. Only `passed` and `passed with notes` count toward an auto-update.
 */
import { inSubnets } from './subnets.js';

export type RehearsalResult = 'passed' | 'passed with notes' | 'advisory' | 'failed' | 'not rehearsed';

export interface ServiceRun {
  service: string;
  /** Settled: healthy (with a healthcheck) or running 20 s (without), inside the settle ceiling. */
  settled: boolean;
  settleS: number | null;
  restarts: number;
  /** Raw `docker logs` lines; normalized here. */
  logLines: string[];
  /** Exited within the fast-fail window. */
  exitedFast?: boolean;
  /** Settled by exiting 0 (a one-shot). */
  oneShot?: boolean;
  /** Did not settle because it exited non-zero: its exit code. */
  exitCode?: number;
}

export interface DecideInput {
  /** null = the baseline could not be started at all. */
  baseline: ServiceRun[] | null;
  /** null = not reached (baseline failed or a step before it refused). */
  candidate: ServiceRun[] | null;
  /** For a fast-failed candidate: did the old digest run again on the same data? */
  oldRunsAgain?: boolean;
  notRehearsed: string[];
  notes: string[];
  advisory: string[];
  /** Recipe data check; undefined = there is none ("data: not proven"). */
  dataCheck?: { ok: boolean; detail: string };
  /** No new digest: the candidate ran the old one. Labelled a dry run; never counts toward an auto-update. */
  dryRun?: boolean;
  /** Old and new are the same registry digest: the run compared the image with itself; never counts (C01-ui final). */
  sameImage?: boolean;
  /**
   * Review P1-1: the subnets the runner gave this copy's networks (CIDR). An address inside one is the copy's own and
   * changes from start to start, so it is not compared; none given = every address is compared as written.
   */
  copySubnets?: readonly string[];
}

/** The reason a self-compare pass carries (the drawer lists it; the client badge reads neutral). */
export const SAME_IMAGE_REASON = 'old and new are the same image: this run compared the image with itself, so it does not count for an auto-update';

export interface ServiceVerdict {
  service: string;
  settleS: number | null;
  restarts: number;
  newErrors: string[];
}

export interface Decision {
  result: RehearsalResult;
  reasons: string[];
  services: ServiceVerdict[];
  data: 'proven' | 'not proven';
  countsForAutoUpdate: boolean;
  dryRun: boolean;
  sameImage: boolean;
}

const ERROR_WORD = /\b(error|fatal|panic|exception|traceback)\b/i;
const MAX_NEW_ERRORS = 50;

/** Spec § a7: an error line without its timestamps, ids and big numbers; null = not an error line. */
export function normalizeLine(line: string, copySubnets: readonly string[] = []): string | null {
  return ERROR_WORD.test(line) ? stripLine(line, copySubnets) : null;
}

/** How many of an exited service's last log lines the report keeps (p13 t5). */
const MAX_EXIT_LINES = 10;

/** The longest exit-log line a report keeps; the rest of a line is cut. */
const MAX_EXIT_CHARS = 500;

/**
 * A log line as a terminal would show its text: OSC (title) and CSI (colour, cursor) sequences, other escapes and
 * bare control bytes removed, whitespace collapsed, cut at MAX_EXIT_CHARS. Digits are kept.
 */
function plainLine(line: string): string {
  return line
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[ -/]*[0-~]?/g, '')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_EXIT_CHARS);
}

/**
 * A log line without its control sequences, timestamps, ids and big numbers.
 * p14: also without what changes from one start of the same copy to the next. The rehearsal stops and starts the
 * copy between baseline and candidate, so Docker hands out the copy addresses again, and a server counts its
 * connections from 1 again: an IPv4 address inside the copy's own subnets, and the number after connection, thread,
 * session or pid. Review P1-1: every other address stays as written (loopback, 0.0.0.0, an outside host, a version
 * like 1.2.3.4), and so does a port: "ECONNREFUSED 127.0.0.1:3306" is not the old "ECONNREFUSED 10.213.0.35:3306",
 * and ":80" is not ":443". A client's source port is over 9999 and goes with the big numbers.
 * Other small numbers stay: "exit status 2" is not "exit status 1".
 * Review P3-7: a date goes whole, with or without its time, also before a one-digit hour ("2026-12-11  5:30:17").
 */
function stripLine(line: string, copySubnets: readonly string[] = []): string {
  return plainLine(line)
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (ip) => (inSubnets(ip, copySubnets) ? '' : ip))
    .replace(/\b(connection|conn|thread|session|pid)(\s+id)?([\s#:=]*)\d+\b/gi, '$1$2$3')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, '')
    .replace(/\d{4,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The longest line of a baseline service's exit the reason quotes, and how many. */
const MAX_BASELINE_EXIT_CHARS = 200;
const MAX_BASELINE_EXIT_LINES = 2;

/**
 * p15: a baseline service that did not settle, for the reason line. One that exited non-zero says so, with its last
 * error lines (or, with no error word in its log, its last lines): the service name alone cannot be acted on.
 */
function unsettledWords(s: ServiceRun): string {
  if (s.exitCode === undefined) return s.service;
  const said = s.logLines.map(plainLine).filter((l) => l !== '');
  const errors = said.filter((l) => ERROR_WORD.test(l));
  const last = (errors.length ? errors : said).slice(-MAX_BASELINE_EXIT_LINES).map((l) => `"${l.slice(0, MAX_BASELINE_EXIT_CHARS)}"`);
  return `${s.service} exited with code ${s.exitCode}${last.length ? `; its last log lines: ${last.join(' | ')}` : ''}`;
}

export function errorSet(lines: readonly string[], copySubnets: readonly string[] = []): Set<string> {
  return new Set(lines.map((l) => normalizeLine(l, copySubnets)).filter((l): l is string => l !== null && l !== ''));
}

export function decide(input: DecideInput): Decision {
  const data = input.dataCheck?.ok ? 'proven' : 'not proven';
  const services: ServiceVerdict[] = [];
  const out = (result: RehearsalResult, reasons: string[]): Decision => {
    const pass = result === 'passed' || result === 'passed with notes';
    const same = !input.dryRun && input.sameImage === true;
    return {
      result,
      reasons: same && pass ? [...reasons, SAME_IMAGE_REASON] : reasons,
      services,
      data,
      countsForAutoUpdate: !input.dryRun && !same && pass,
      dryRun: input.dryRun ?? false,
      sameImage: same,
    };
  };

  if (input.notRehearsed.length) return out('not rehearsed', [...input.notRehearsed]);
  if (!input.baseline) return out('not rehearsed', ['not rehearsed: the old digest could not be started on the copy']);
  const unsettled = input.baseline.filter((s) => !s.settled).map(unsettledWords);
  if (unsettled.length) return out('not rehearsed', [`not rehearsed: the baseline did not settle (${unsettled.join(', ')})`]);
  if (!input.candidate) return out('not rehearsed', ['not rehearsed: the candidate was not started']);

  const base = new Map(input.baseline.map((s) => [s.service, s]));
  const fastRuns = input.candidate.filter((s) => s.exitedFast);
  if (fastRuns.length) {
    const fast = fastRuns.map((s) => s.service);
    // Why it exited is in its last lines, error word or not; lines the old image also logged are not the reason.
    const exitLog: string[] = [];
    for (const c of fastRuns) {
      const known = new Set((base.get(c.service)?.logLines ?? []).map((l) => stripLine(l, input.copySubnets)));
      // Compared digit-stripped, reported as plain text (plainLine): "(126976 bytes)" keeps its number.
      const seen = new Set<string>();
      const lines = c.logLines
        .filter((l) => {
          const k = stripLine(l, input.copySubnets);
          if (k === '' || known.has(k) || seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .map(plainLine)
        .slice(-MAX_EXIT_LINES);
      services.push({ service: c.service, settleS: c.settleS, restarts: c.restarts, newErrors: lines });
      exitLog.push(...lines.map((l) => `${c.service}: exit log: ${l}`));
    }
    if (input.oldRunsAgain) return out('failed', [`new image exits on this data, old image still runs (${fast.join(', ')})`, ...exitLog]);
    return out('not rehearsed', [`not rehearsed: new image exits and the old image does not run again on the copied data (${fast.join(', ')})`, ...exitLog]);
  }

  const reasons: string[] = [];
  for (const c of input.candidate) {
    const b = base.get(c.service);
    const known = errorSet(b?.logLines ?? [], input.copySubnets);
    const newErrors = [...errorSet(c.logLines, input.copySubnets)].filter((l) => !known.has(l)).slice(0, MAX_NEW_ERRORS);
    services.push({ service: c.service, settleS: c.settleS, restarts: c.restarts, newErrors });
    if (!c.settled) reasons.push(`${c.service}: did not settle`);
    for (const e of newErrors) reasons.push(`${c.service}: new error: ${e}`);
  }
  if (input.dataCheck && !input.dataCheck.ok) reasons.push(`data check failed: ${input.dataCheck.detail}`);
  if (reasons.length) return out('failed', reasons);
  if (input.advisory.length) return out('advisory', [...input.advisory]);
  if (input.notes.length) return out('passed with notes', [...input.notes]);
  return out('passed', []);
}

/** The report's head: the result line, then notes, advisory and not-rehearsed lines apart, then mounts by class. */
export function summaryLines(
  d: Decision,
  plan: { notes: string[]; advisory: string[]; notRehearsed: string[]; classes: { svc: string; target: string; cls: string }[] },
): string[] {
  const bare = (l: string): string => l.replace(/^not rehearsed: /, '');
  const head = d.result === 'not rehearsed' || d.result === 'failed' ? `${d.result}: ${bare(d.reasons[0] ?? '')}` : d.result;
  return [
    d.dryRun ? `dry run (the candidate ran the old digest; never counts toward an auto-update): ${head}` : head,
    `notes: ${plan.notes.join('; ') || 'none'}`,
    `advisory: ${plan.advisory.join('; ') || 'none'}`,
    `not rehearsed: ${plan.notRehearsed.map(bare).join('; ') || 'none'}`,
    `data: ${d.data}`,
    ...plan.classes.map((c) => `  ${c.svc}: ${c.target}: ${c.cls}`),
  ];
}
