import { AsyncLocalStorage } from 'node:async_hooks';

/** One per request (or background job) that changes something; the rows written while it runs read it. */
export interface RequestScope {
  /**
   * p17 carried (X05 r3 P3 a): the code running inside the request wrote a non-info row, so the failure log adds none
   * (a concurrent request's row on the same stack no longer hides it).
   */
  wrote: boolean;
  /** U05: it wrote a row of any kind, so the action log adds none. */
  logged: boolean;
  /** U05: what set it off, kept on every row as `actorDetail`: a UI username, `key:<name>`, `watcher:wud`, `agent`. */
  who: string;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();

/** Runs `fn` so that every work-log row it writes, now or later in the background, says `who` set it off. */
export function runAs<T>(who: string, fn: () => T): T {
  return requestScope.run({ wrote: false, logged: false, who }, fn);
}
