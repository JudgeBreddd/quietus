import { redactSecrets } from './redact.js';
import type { FailedUpdate, StackRecord } from './types.js';

/**
 * 0.2.2: words that say an update cannot work until someone moves the data. Narrow on purpose: a match blocks every
 * newer version too. A one-way upgrade is not one: the backup is its way back.
 */
const TELLS = [
  /\b(?:sqlite|mysql|mariadb|postgres(?:ql)?|mongo(?:db)?)\b.{0,40}\b(?:is|are) (?:no longer|not) supported\b/i,
  /\bsupport for (?:sqlite|mysql|mariadb|postgres(?:ql)?|mongo(?:db)?)\b.{0,40}\b(?:removed|dropped)\b/i,
  /\bdatabase files are incompatible with server\b/i,
  /\binitialized by\b.{0,80}\bnot compatible with\b/i,
  /\bmanual(?:ly)?\b.{0,30}\b(?:export|import|dump|migrat(?:e|ed|ion))\b/i,
  /\b(?:export|import|dump|migrate)\b.{0,40}\bmanually\b/i,
  /\bmust (?:first )?(?:be )?upgraded? (?:first )?to\b/i,
  /\bonly possible to upgrade one major version at a time\b/i,
];
const DENIED = /\b(?:no|not|without|never|\w+n't)\b(?:\s+[\w-]+){0,3}\s+manual/i;

/** The sentence in a log or an agent's report that says the data has to be moved by hand; secrets removed. */
export function manualMoveLine(text: string): string | null {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '');
  const line = plain.split(/\r?\n|(?<=[.!?])\s+/).find((l) => TELLS.some((re) => re.test(l)) && !DENIED.test(l));
  return line ? redactSecrets(line.trim()).slice(0, 300) : null;
}

/** The numbers of a version tag; parts it does not name are `rest` (`2` as a target may be any 2.x). */
function numbers(tag: string, rest: number): number[] | null {
  const m = /^v?(\d+(?:\.\d+)*)(?![\w.])/i.exec(tag.trim());
  if (!m) return null;
  const n = m[1]!.split('.').map(Number);
  return [...n, ...Array<number>(Math.max(0, 4 - n.length)).fill(rest)];
}

function atLeast(tag: string, floor: string, rest: number): boolean {
  const a = numbers(tag, rest);
  const b = numbers(floor, 0);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return true;
}

/** Whether this record's manual move also stands before `tag`: the same tag, or a version from the failed one on. */
export function moveCovers(f: FailedUpdate, serviceName: string, tag: string): boolean {
  return Boolean(f.manualMove) && f.serviceName === serviceName && (f.tag === tag || atLeast(tag, f.tag, Number.POSITIVE_INFINITY));
}

/**
 * The manual move that stands before this update, if one does. Over once the service runs that version or a newer one
 * (the owner moved it outside Quietus).
 * ponytail: a moving tag moved outside Quietus is not noticed; one Update Now that works clears it.
 */
export function manualMoveFor(stack: Pick<StackRecord, 'failedUpdates'> & Partial<Pick<StackRecord, 'containers'>>, serviceName: string, tag: string): FailedUpdate | undefined {
  const runs = stack.containers?.find((c) => c.serviceName === serviceName)?.currentTag;
  return stack.failedUpdates?.find((f) => moveCovers(f, serviceName, tag) && !(runs && runs !== f.tag && atLeast(runs, f.tag, 0)) && !(runs === f.tag && tag !== f.tag && numbers(tag, 0)));
}
