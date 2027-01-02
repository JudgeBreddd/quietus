import { createContext, useContext } from 'react';
import type { MachineView } from '@shared/machine-levels';
import type { Api } from '@/lib/api';

/** The other machine the screen is about; null is this Quietus itself. */
export const MachineContext = createContext<MachineView | null>(null);
/** Every other machine this Quietus knows. */
export const MachinesContext = createContext<MachineView[]>([]);
export const useMachine = (): MachineView | null => useContext(MachineContext);
/**
 * The calls of the machine the address names, in the list or not. A page of a machine that was removed keeps asking for that one
 * and is refused; it never turns to this Quietus, nor to a new machine of the same name, which has an id of its own.
 */
export const ApiContext = createContext<Api | null>(null);
export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error('a screen outside the page of a machine');
  return api;
}
/** Agents run on the main Quietus only, for now: on another machine nothing may offer one. */
export const useAgents = (): boolean => useMachine() === null;
export const NO_AGENTS = 'Agents do not run on this machine yet.';
/** A stack's name, with its machine when that is another one. */
export const nameOn = (stack: string, m: Pick<MachineView, 'name'> | null | undefined): string => (m ? `${stack} on ${m.name}` : stack);
