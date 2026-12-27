import { cn, proofNote } from '@/lib/utils';
import type { BackupRecord } from '@shared/types';

/** One line under a backup: whether it was restored in a throwaway copy, and what came of it. */
export function ProofNote({ backup }: { backup: BackupRecord }) {
  const note = proofNote(backup);
  if (!note) return null;
  return <div className={cn('break-words text-[0.75rem]', note.failed ? 'font-medium text-danger' : 'text-muted-foreground')}>{note.text}</div>;
}
