/**
 * What real `docker compose` refuses in a copy definition, for the fakes: a fake that accepts what Compose refuses
 * hid the c01 P1 (labels on an `external: true` overlay volume, so every rehearsal with an overlay ended
 * "not rehearsed"). Add a rule here whenever Compose is found refusing something the runner writes.
 */
export function composeRefusal(def: unknown): string | null {
  const d = (def ?? {}) as { volumes?: Record<string, unknown>; networks?: Record<string, unknown> };
  for (const [kind, map] of [['volume', d.volumes], ['network', d.networks]] as const) {
    for (const [name, v] of Object.entries(map ?? {})) {
      const o = (v ?? {}) as Record<string, unknown>;
      if (!o.external) continue;
      // Compose: an external object may carry only its name (and x-* extension keys, which Compose ignores).
      const extra = Object.keys(o).find((k) => k !== 'external' && k !== 'name' && !k.startsWith('x-'));
      if (extra) return `conflicting parameters "external" and "${extra}" specified for ${kind} "${name}"`;
    }
  }
  return null;
}
