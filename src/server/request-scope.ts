import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * p17 carried (X05 r3 P3 a): one scope per UI request. `addWorkLog` sets `wrote` when the code running inside the request
 * writes a non-info row, so the failure-log middleware logs a failed request only if its own code wrote none (a concurrent
 * request's row on the same stack no longer hides it).
 */
export const requestScope = new AsyncLocalStorage<{ wrote: boolean }>();
