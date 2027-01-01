import { isFailedUpdate } from '../shared/failed-update.js';
import type { PendingUpdate, StackRecord } from '../shared/types.js';
import { guardStack } from './guard.js';
import { decideUpdateAction } from './watchers.js';

/**
 * 0.3.1: does Quietus install this waiting update without a click, its window apart? The window scheduler installs by this
 * answer and the label in the lists is made from it, so the two cannot disagree.
 * C02: a protected stack's update passes only as guardStack allows. R02: a version that already failed is not tried again (a
 * newer one or a click is the retry), except a download that failed for a passing reason, once its wait is over.
 */
export function installsByItself(stack: StackRecord, p: PendingUpdate, at: number): boolean {
  return (
    decideUpdateAction(stack, { ...p, image: '' }) === 'auto-update' &&
    guardStack(stack, 'auto-update', 'scheduler').ok &&
    !isFailedUpdate(stack, { serviceName: p.serviceName, tag: p.newTag, digest: p.digest }, at)
  );
}
