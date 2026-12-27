/**
 * A recipe hold as one sentence: the reason, then its way out, said once (C01-ui P3-6). The reason never names a way
 * out the list already gives; a hold with an empty list carries its own (a from-image problem names steps on the host).
 */
import type { RecipeWayOut } from './types.js';

const WAY_OUT: Record<RecipeWayOut, string> = {
  rehearse: 'rehearse the recipe',
  click: 'click Update to accept its costs',
  delete: 'delete the recipe',
};

export function holdSentence(reason: string, wayOut: readonly RecipeWayOut[]): string {
  const outs = wayOut.map((w) => WAY_OUT[w]);
  const out = outs.length > 1 ? `${outs.slice(0, -1).join(', ')} or ${outs[outs.length - 1]}` : (outs[0] ?? '');
  return out ? `${reason}. Way out: ${out}.` : `${reason}.`;
}
