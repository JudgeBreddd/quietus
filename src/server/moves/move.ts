/**
 * 0.3.0: a move is an update that needs data moved (a database to a new major version, or to another engine). The author
 * (an agent that read release notes written by strangers) only fills in step kinds Quietus knows. Every object is strict:
 * a key this file does not name is refused, so a port, a privilege or a folder has no field to arrive in.
 */
import { z } from 'zod';

const service = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/, 'a service name');
const helper = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, 'a helper name: lower-case letters, digits and dashes');
const ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'a plain database name');
/** Always by digest: the bytes that were tried on the copy are the bytes that run for real. */
const image = z.string().regex(/^[a-z0-9][a-z0-9._/:-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[a-f0-9]{64}$/, 'an image with a tag and a digest');
/** A helper is the official Postgres only, never an image the release notes happen to name. */
const helperImage = image.refine((v) => /^(docker\.io\/library\/|library\/)?postgres:/.test(v), 'a helper runs the official postgres image only');
const script = z.string().min(1).max(64_000);
const run = z.enum(['node', 'python3', 'sh']);
const target = z.string().regex(/^\/[^:,\n\\]*$/, 'a path in the container').refine((v) => !v.split('/').includes('..'), 'a path without ..');

const stepSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('postgres-major'), service, image }),
  z.strictObject({ type: z.literal('add-service'), name: helper, engine: z.literal('postgres'), image: helperImage, database: ident, user: ident }),
  z.strictObject({ type: z.literal('set-image'), service, image }),
  z.strictObject({ type: z.literal('set-env'), service, name: ident, value: z.string().max(4_000).refine((v) => !/[\r\n\0]/.test(v), 'one line') }),
  z.strictObject({ type: z.literal('drop-mount'), service, target }),
  z.strictObject({ type: z.literal('app-export'), service, run, script }),
  z.strictObject({ type: z.literal('app-import'), service, run, script }),
  z.strictObject({ type: z.literal('carry'), table: ident, key: z.array(ident).min(1).max(4), columns: z.array(ident).min(1).max(64), rows: z.enum(['existing', 'missing']) }),
]);

export const LOSS_KINDS = ['sign-ins', 'old-notifications', 'caches'] as const;
export type LossKind = (typeof LOSS_KINDS)[number];

const moveSchema = z.strictObject({
  v: z.literal(1),
  stack: z.string().min(1).max(128),
  /** The service whose update needs the move. */
  service,
  steps: z.array(stepSchema).min(1).max(40),
  /** What the author says is lost. Words for the report only: what may pass is decided by compare.ts. */
  losses: z.array(z.string().min(1).max(300)).max(20).default([]),
});

export type MoveStep = z.infer<typeof stepSchema>;
export type Move = z.infer<typeof moveSchema>;

const PASSWORD = /\{\{password:([^}]*)\}\}/g;
/** The helpers a value asks the password of. */
export const passwordRefs = (value: string): string[] => [...value.matchAll(PASSWORD)].map((m) => m[1] ?? '');
export const fillPasswords = (value: string, of: (helperName: string) => string): string => value.replace(PASSWORD, (_, n: string) => of(n));

/** Validates a move; throws one line naming the first field that is wrong. */
export function parseMove(body: unknown): Move {
  const r = moveSchema.safeParse(body);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`move: ${i?.path.join('.') || 'body'}: ${i?.message ?? 'not valid'}`);
  }
  const m = r.data;
  const helpers = new Set<string>();
  const seen = new Map<string, number>();
  for (const [n, s] of m.steps.entries()) {
    const at = `move: steps.${n}`;
    if (s.type === 'add-service') {
      if (helpers.has(s.name)) throw new Error(`${at}: ${s.name} is added twice`);
      helpers.add(s.name);
    }
    if (s.type === 'set-env') {
      for (const h of passwordRefs(s.value)) if (!helpers.has(h)) throw new Error(`${at}: {{password:${h}}} names no helper added before it`);
      if (/\{\{/.test(s.value.replace(PASSWORD, ''))) throw new Error(`${at}: the value holds a placeholder Quietus does not know`);
    }
    if (s.type === 'postgres-major' || s.type === 'app-export' || s.type === 'app-import') {
      const k = `${s.type} ${s.service}`;
      if (seen.has(k)) throw new Error(`${at}: ${k} is there twice`);
      seen.set(k, n);
    }
  }
  const exp = m.steps.findIndex((s) => s.type === 'app-export');
  const imp = m.steps.findIndex((s) => s.type === 'app-import');
  if (exp >= 0 !== imp >= 0) throw new Error('move: an app-export needs an app-import, and the other way round');
  if (imp >= 0 && imp < exp) throw new Error('move: app-export comes before app-import');
  const carry = m.steps.findIndex((s) => s.type === 'carry');
  if (carry >= 0 && (imp < 0 || carry < imp)) throw new Error('move: carry comes after app-import');
  if (exp >= 0 && helpers.size !== 1) throw new Error('move: an app-export needs exactly one add-service to import into');
  return m;
}
