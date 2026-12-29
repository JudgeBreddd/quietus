import type { ApiAccessTier, StackRecord, UpdateTier } from '@shared/types';
import { detectStackStatefulness, suggestedTierId } from './shared';

/** 0.3.0: the plain name and one line for each choice on the stack page. The raw word stays beside it: compose labels and the API use it. */
export const TIER_INFO: Record<UpdateTier, { name: string; does: string }> = {
  'auto-all': { name: 'Update everything', does: 'Every new version, big ones too. Data that has to move is tried on a copy first.' },
  'auto-minor': { name: 'Small updates only', does: 'Small updates by itself, with a backup. An agent looks at the big ones.' },
  'agent-only': { name: 'Agent checks each one', does: 'An AI agent reads the release notes before every update. Uses your AI plan.' },
  pinned: { name: 'Never update', does: 'New versions are not installed.' },
  unassigned: { name: 'Only watch', does: 'Quietus shows how it is doing and changes nothing.' },
};

export const TAG_INFO: Record<string, { name: string; does: string }> = {
  protected: { name: 'Protected', does: 'Every risky button asks for the name first, and no agent may change it.' },
  'window:02-05': { name: 'Only at night (2 to 5)', does: 'Updates by itself only between 02:00 and 05:00.' },
  'no-auto-heal': { name: 'Leave it when it stops', does: 'Quietus does not try to repair it. Good for apps you switch off yourself.' },
  'shadow-dry-run': { name: 'Try new versions apart first', does: 'Starts the new version in a closed copy before the real one.' },
  'blue-green': { name: 'Quick swap, no backup', does: 'Only for apps that keep no data.' },
  'http-probe': { name: 'Check its web page', does: 'Healthy only when the address under Advanced settings answers.' },
};

export const LEVEL_INFO: Record<ApiAccessTier, { name: string; does: string }> = {
  L0: { name: 'Look only', does: 'Reads logs and settings. Changes nothing.' },
  L1: { name: 'Restart and back up', does: 'Also restarts, backs up and restores.' },
  L2: { name: 'Update and repair', does: 'Also installs the waiting update and edits its settings files.' },
  L3: { name: 'Your own commands too', does: 'Also the commands you allowed under Agents & API.' },
};

/** The marked choice, and why. */
export function suggestedTier(s: StackRecord): { tier: UpdateTier; why: string } {
  const tier = suggestedTierId(s);
  if (tier === 'agent-only') return { tier, why: 'it has a database, so someone should read the release notes first' };
  return { tier, why: detectStackStatefulness(s).label === 'Stateless' ? 'it keeps no data here, and small updates rarely break anything' : 'it keeps data, and small updates come with a backup' };
}
