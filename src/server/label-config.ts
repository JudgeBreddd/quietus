import type { ContainerRecord, StackRecord } from '../shared/types.js';
import { invalidStackField } from './body-schemas.js';
import { conflictingTags, invalidTags } from './guard.js';

/** U07: the compose labels Quietus reads, and the stack field each one sets. */
export const CONFIG_LABELS = {
  'quietus.tier': 'tier',
  'quietus.tags': 'tags',
  'quietus.backup': 'backupSchedule',
  'quietus.probe': 'httpProbeUrl',
} as const;

export type LabelledField = (typeof CONFIG_LABELS)[keyof typeof CONFIG_LABELS];

export const isConfigLabel = (key: string): key is keyof typeof CONFIG_LABELS => Object.hasOwn(CONFIG_LABELS, key);

export interface LabelConfig {
  patch: Partial<Pick<StackRecord, LabelledField>>;
  /** Which label sets which field. */
  fields: NonNullable<StackRecord['labelFields']>;
  /** The tags the label itself lists (`protected` may be on the stack without being here). */
  tags?: string[];
  warnings: string[];
}

export const parseLabelTags = (raw: string): string[] => [...new Set(raw.split(',').map((t) => t.trim()).filter(Boolean))];

const HTTP_URL = /^https?:\/\/[^\s]+$/i;

/**
 * U07: what a stack's containers say in their quietus.* labels. Pure. The first service by name that carries a label
 * decides; a service that says something else is a warning. A bad tier reads as `unassigned` (nothing updates by
 * itself on a typo); any other bad value is left out. `protected` is only ever added: a stack that has it keeps it.
 */
export function labelConfig(containers: Array<Pick<ContainerRecord, 'serviceName' | 'labels' | 'imageLabels'>>, currentTags: readonly string[]): LabelConfig {
  const out: LabelConfig = { patch: {}, fields: {}, warnings: [] };
  const sorted = [...containers].sort((a, b) => (a.serviceName < b.serviceName ? -1 : a.serviceName > b.serviceName ? 1 : 0));
  for (const [label, field] of Object.entries(CONFIG_LABELS) as Array<[keyof typeof CONFIG_LABELS, LabelledField]>) {
    for (const c of sorted) {
      if (c.imageLabels?.includes(label)) out.warnings.push(`${label} on ${c.serviceName} is ignored: its image sets the same value, or could not be read. Only your compose file counts.`);
    }
    const carriers = sorted.filter((c) => c.labels[label] !== undefined);
    const first = carriers[0];
    if (!first) continue;
    const raw = (first.labels[label] ?? '').trim();
    const other = carriers.find((c) => (c.labels[label] ?? '').trim() !== raw);
    if (other) out.warnings.push(`${label} differs between services: ${first.serviceName} is used, ${other.serviceName} is ignored.`);

    if (field === 'tags') {
      const listed = parseLabelTags(raw);
      const bad = invalidTags(listed);
      if (bad) {
        out.warnings.push(`${label} is ignored: ${bad}.`);
        continue;
      }
      let tags = listed;
      if (currentTags.includes('protected') && !listed.includes('protected')) {
        tags = [...listed, 'protected'];
        out.warnings.push(`${label} does not list protected. It stays on until you remove it here.`);
      }
      if (conflictingTags(tags)) {
        tags = tags.filter((t) => t !== 'blue-green');
        out.warnings.push(`${label}: blue-green is left out, because protected turns it off.`);
      }
      out.patch.tags = tags;
      out.tags = listed;
    } else {
      const value = field === 'httpProbeUrl' ? raw || null : raw;
      const ok = invalidStackField({ [field]: value }, [field]) === null && (field !== 'httpProbeUrl' || value === null || HTTP_URL.test(value));
      if (!ok && field !== 'tier') {
        out.warnings.push(`${label} is ignored: ${field === 'httpProbeUrl' ? 'it is not an http or https address' : `"${raw.slice(0, 40)}" is not one of off, every-12h, daily-03, weekly-sun-03`}.`);
        continue;
      }
      if (!ok) out.warnings.push(`${label} "${raw.slice(0, 40)}" is not a tier, so the stack is unassigned. Use auto-all, auto-minor, agent-only or pinned.`);
      Object.assign(out.patch, { [field]: ok ? value : 'unassigned' });
    }
    out.fields[field] = label;
  }
  return out;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

/**
 * U07: the first field of `patch` that a label sets and that the patch would change, or null. `protected` is the one
 * tag that can still be switched here, as long as the label does not list it itself.
 */
export function changesLabelledField(stack: StackRecord, patch: object): { field: LabelledField; label: string } | null {
  const p = patch as Record<string, unknown>;
  for (const [field, label] of Object.entries(stack.labelFields ?? {}) as Array<[LabelledField, string]>) {
    if (!(field in p)) continue;
    if (field !== 'tags') {
      if ((p[field] ?? null) !== (stack[field] ?? null)) return { field, label };
      continue;
    }
    const next = Array.isArray(p.tags) ? (p.tags as string[]) : [];
    if (sameSet(next, stack.tags)) continue;
    const rest = (tags: readonly string[]) => tags.filter((t) => t !== 'protected');
    if (stack.labelTags?.includes('protected') || !sameSet(rest(next), rest(stack.tags))) return { field, label };
  }
  return null;
}
