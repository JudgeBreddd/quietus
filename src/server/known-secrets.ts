import fs from 'node:fs';
import path from 'node:path';
import type { Context, Env, MiddlewareHandler } from 'hono';
import YAML from 'yaml';
import { composePlan } from './compose-args.js';
import { resolveStackComposePath } from './compose.js';
import type { QuietusDB } from './db.js';
import type { DockerApi } from './docker.js';
import { DEFAULT_SECRET_NAMES, looksSecret } from './rehearsal/networks.js';
import { scrubText, secretForms } from './sandbox.js';

/**
 * C05: redaction by KNOWN value. The name-pattern pass (redact.ts) only catches `NAME=value`; a password printed on
 * its own (`cat .env`, a DSN in a log line, `env` piped through cut) is caught only when Quietus knows the value.
 * The one entry point is stackRedactor: it reads the env of the containers it is given and returns a function that
 * masks every form of every secret value found there, then runs the name-pattern pass.
 *
 * ponytail: this stops accidental disclosure, not deliberate encoding: an agent that can exec can print a secret
 * reversed, split or in an encoding other than plain, base64 and URL-encoded. The live agent's exec at L2+ and a
 * recipe's exec have the same limit.
 */

/** Known values shorter than this are not masked: `true`, ports and log levels would be cut out of every output. */
export const MIN_KNOWN_SECRET_LENGTH = 6;

export type Redactor = (text: string) => string;

/**
 * Names of the variables the services read from an env_file, from the compose files themselves: `compose config`
 * merges env_file into environment and drops the key, so this is the only place the origin is still visible.
 * Relative env_file paths resolve against the project folder, as compose does. Unreadable files give no names.
 */
export function envFileNames(composeFiles: readonly string[], projectDir: string): Set<string> {
  const names = new Set<string>();
  const read = (f: string): string => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  for (const file of composeFiles) {
    type Doc = { services?: Record<string, { env_file?: unknown } | null> } | null;
    const doc = ((): Doc => {
      try {
        return YAML.parse(read(file)) as Doc;
      } catch {
        return null;
      }
    })();
    for (const svc of Object.values(doc?.services ?? {})) {
      const raw = svc?.env_file;
      for (const entry of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
        const p: unknown = typeof entry === 'string' ? entry : (entry as { path?: unknown } | null)?.path;
        if (typeof p !== 'string') continue;
        for (const line of read(path.resolve(projectDir, p)).split('\n')) {
          const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
          if (m?.[1]) names.add(m[1]);
        }
      }
    }
  }
  return names;
}

/**
 * The values to mask from these containers' env lists (`NAME=value`): every value of 6+ characters whose entry
 * looks like a credential (looksSecret: the secret-name rule, `user:pass@`, a long random token) or whose name
 * came from an env_file.
 */
export function knownSecretValues(envs: readonly (readonly string[])[], fromEnvFile: ReadonlySet<string>, words: string = DEFAULT_SECRET_NAMES): string[] {
  const out = new Set<string>();
  for (const env of envs) {
    for (const e of env) {
      const i = e.indexOf('=');
      if (i <= 0) continue;
      const [k, v] = [e.slice(0, i), e.slice(i + 1)];
      if (v.length >= MIN_KNOWN_SECRET_LENGTH && (fromEnvFile.has(k) || looksSecret(k, v, words))) out.add(v);
    }
  }
  return [...out];
}

/**
 * The redactor for `stackName`: the known secret values of `containers` (names or ids; default: the stack's own
 * containers as Quietus last saw them), read from Docker, with the env_file names of the stack's compose files.
 * The caller picks the containers: nothing else is read. A container Docker cannot inspect adds no values.
 */
export async function stackRedactor(
  deps: { db: QuietusDB; docker: DockerApi; stacksDir: string },
  stackName: string,
  containers?: readonly string[],
): Promise<Redactor> {
  const stack = deps.db.getStack(stackName);
  const first = stack?.containers[0];
  let files: string[] = [];
  let projectDir = path.join(deps.stacksDir, stackName);
  try {
    const composeFile = resolveStackComposePath(deps.stacksDir, stackName, first?.labels?.['com.docker.compose.project.config_files']?.split(',')[0] ?? null, stack?.composeOverride ?? null);
    const plan = composePlan({ stackName, stacksDir: deps.stacksDir, labels: first?.labels, composeFile });
    files = plan.args.filter((_, i, all) => all[i - 1] === '-f');
    projectDir = plan.projectDir;
  } catch {
    // A stack whose compose files cannot be planned still gets its credential-looking values masked.
  }
  const names = containers ?? (stack?.containers ?? []).map((c) => c.name);
  const envs = await Promise.all(names.map((c) => Promise.resolve().then(() => deps.docker.inspectContainer(c)).then((i) => i.Config?.Env ?? [], () => [])));
  const words = deps.db.getSettings().rehearsalSecretNames ?? DEFAULT_SECRET_NAMES;
  const forms = secretForms(knownSecretValues(envs, envFileNames(files, projectDir), words));
  return (text) => scrubText(text, forms);
}

/** Every string in a JSON-shaped value redacted (keys kept). */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => redactDeep(v, redact)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)])) as T;
  return value;
}

/**
 * A router middleware: every JSON response leaving the routes after it goes through the redactor `redactorFor`
 * returns for that request. One place per router, so a route added later cannot forget it.
 */
export function redactJsonResponses<E extends Env>(redactorFor: (c: Context<E>) => Promise<Redactor>): MiddlewareHandler<E> {
  return async (c, next) => {
    await next();
    // Every status is masked: a 4xx can carry output too (a refusal quoting what a container printed). The cost is
    // one read of the token's own stack's env per response, refusals included; values are read fresh each time, so
    // a secret changed by the previous action is already known.
    if (!c.res.headers.get('Content-Type')?.includes('application/json')) return;
    const body: unknown = await c.res.clone().json().catch(() => undefined);
    if (body === undefined) return;
    const redact = await redactorFor(c);
    const headers = new Headers(c.res.headers);
    headers.delete('Content-Length');
    c.res = new Response(JSON.stringify(redactDeep(body, redact)), { status: c.res.status, headers });
  };
}
