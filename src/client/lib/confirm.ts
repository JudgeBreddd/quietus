/** X03: the one way the client asks "are you sure?" or "what name?". The dialog is mounted once in App (components/confirm-dialog.tsx). */
export interface ConfirmRequest {
  title: string;
  description?: string;
  /** Extra facts shown as a list (what is replaced, how big, which date). */
  details?: string[];
  confirmLabel: string;
  cancelLabel?: string;
  /** `danger` (default) is a red button; `warn` is the normal one for a change that is risky but not destructive. */
  tone?: 'danger' | 'warn';
  /** Asks for one line of text; the answer is `string | null`. */
  input?: { label: string; initial: string };
}

type Asker = (req: ConfirmRequest) => Promise<string | boolean | null>;
let asker: Asker | null = null;

/** ConfirmDialog registers itself here; returns the unregister function. */
export function setConfirmAsker(fn: Asker): () => void {
  asker = fn;
  return () => {
    if (asker === fn) asker = null;
  };
}

/** Resolves true on the confirm button, false on Cancel, Escape or a click outside. With no dialog mounted it is false: nothing runs unasked. */
export async function confirmAction(req: Omit<ConfirmRequest, 'input'>): Promise<boolean> {
  return asker ? (await asker(req)) === true : false;
}

/** Resolves the typed text (not empty), or null on Cancel. */
export async function promptText(req: Omit<ConfirmRequest, 'input'> & { input: { label: string; initial: string } }): Promise<string | null> {
  const answer = asker ? await asker(req) : null;
  return typeof answer === 'string' && answer.trim() ? answer.trim() : null;
}
