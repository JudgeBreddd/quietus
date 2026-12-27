import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { type BackupRecord, FORGET_TRIES, forgetGaveUp } from '@shared/types';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** C03: the container row's note on a floating tag. The server decides `floating` (registry.ts imageFloats). */
export const FLOATING_NOTE =
  'Floating tag. Quietus pins it to an exact image so updates are deliberate and can be undone. It cannot tell a minor update from a major one here, so every new image is treated as unclassified.';

export function floatingNote(c: { floating?: boolean }): string | null {
  return c.floating ? FLOATING_NOTE : null;
}

/** A refused field save puts the stored value back only if the input still shows the refused text, never over newer typing. */
export function putBackIfUnchanged(current: string, refused: string, stored: string): string {
  return current === refused ? stored : current;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** R07: what a backup row says besides its size: folders not saved and why, empty folders, a Restic record without its snapshot ID. */
export function backupNotes(b: BackupRecord): string[] {
  return [
    ...(b.skipped ?? []).map((s) => `not saved: ${s.destination} (${s.bytes === null ? '' : `${formatBytes(s.bytes)}, `}${s.reason})`),
    ...(b.mounts ?? []).filter((m) => m.empty).map((m) => `${m.destination} was an empty folder`),
    ...(b.backend === 'restic' && !b.location.includes('#')
      ? [`Restic snapshot from before Quietus kept snapshot IDs: restore it by hand (restic snapshots --tag quietus:${b.stackName})`]
      : []),
    ...(forgetGaveUp(b) ? [`Restic forget of this snapshot failed ${FORGET_TRIES} times; Quietus stopped trying (Retry forget, or forget it by hand)`] : []),
  ];
}

/** U03: what came of restoring the backup in a throwaway copy; null when it was never tried. */
export function proofNote(b: BackupRecord): { text: string; failed: boolean } | null {
  if (!b.proof) return null;
  const said = { restored: 'Restored in a throwaway copy', failed: 'Could not be restored when tried', 'not-tried': 'Could not be tried out' }[b.proof.state];
  return { text: `${said} ${formatRelative(b.proof.at)}: ${b.proof.detail}`, failed: b.proof.state === 'failed' };
}

export function formatRelative(iso: string | null): string {
  if (!iso) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

/**
 * Copies text to clipboard on both HTTPS (navigator.clipboard) and plain LAN HTTP
 * (textarea + execCommand fallback).
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    // Append inside an open modal dialog if one is active so Radix focus-trap
    // does not steal focus away before execCommand('copy') runs.
    const host = (document.activeElement as HTMLElement | null)?.closest('[role="dialog"]') ?? document.body;
    host.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    host.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** U05: who did it and what set it off: "user · sam", "quietus · watcher:wud". Rows from before have no second part. */
export function actorLabel(l: { actor: string; actorDetail: string | null }): string {
  return l.actorDetail && l.actorDetail !== l.actor ? `${l.actor} · ${l.actorDetail}` : l.actor;
}
