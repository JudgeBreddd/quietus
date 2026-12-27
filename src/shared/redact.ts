/**
 * R28: the one redaction pass over every string Quietus stores or sends from an agent run (work log,
 * queue error, alert). Removes the value of any NAME=value or "NAME":"value" whose name ends in
 * TOKEN, KEY, SECRET, PASSWORD, PASSWD, PASS or PWD (any case), with or without spaces around the = (a config line:
 * `db_pass = hunter2`, C04 UI review P2-2; the UI masks a recipe step with it). Known secret values are scrubbed
 * separately in sandbox.ts.
 * ponytail: names only; a secret printed without a name (a bare token) is caught only by the value scrub.
 */
const NAME = String.raw`[A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASS|PWD)`;
const ASSIGN = new RegExp(String.raw`\b(${NAME})([ \t]*=[ \t]*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)`, 'gi');
const JSON_PAIR = new RegExp(String.raw`("${NAME}"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi');

export function redactSecrets(text: string): string {
  return text.replace(JSON_PAIR, '$1"[redacted]"').replace(ASSIGN, '$1$2[redacted]');
}
