import { createContext, useContext } from 'react';
import type { MachineView } from '@shared/machine-levels';
import { type Api, apiFor } from '@/lib/api';

/** The other machine the screen is about; null is this Quietus itself. */
export const MachineContext = createContext<MachineView | null>(null);
export const useMachine = (): MachineView | null => useContext(MachineContext);
/** The calls of the machine the screen is about. */
export const useApi = (): Api => apiFor(useMachine()?.id ?? null);
/** A stack's name, with its machine when that is another one. */
export const nameOn = (stack: string, m: Pick<MachineView, 'name'> | null | undefined): string => (m ? `${stack} on ${m.name}` : stack);
