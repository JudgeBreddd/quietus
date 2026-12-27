import type { WorkLogEntry } from './types.js';

/** The badge tone of a work-log outcome; every place that colours an outcome uses this one (R05: a failed rollback is red). */
export function outcomeTone(outcome: WorkLogEntry['outcome']): 'success' | 'destructive' | 'warning' | 'outline' {
  switch (outcome) {
    case 'fixed':
    case 'updated':
      return 'success';
    case 'escalated':
    case 'error':
    case 'rollback-failed':
      return 'destructive';
    case 'declined':
      return 'warning';
    default:
      return 'outline';
  }
}
