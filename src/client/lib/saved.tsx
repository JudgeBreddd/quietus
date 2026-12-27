import { useCallback, useEffect, useRef, useState } from 'react';
import type { QuietusSettings } from '@shared/types';

type SaveState = { field: string; error: string | null } | null;
type Save = (patch: Partial<QuietusSettings>) => Promise<void>;

/**
 * X13: wraps a settings save so each field can show "Saved" (or why it did not save) for a moment. The field is the first
 * key of the patch, so a call site needs no change: it keeps calling save(patch), and a <SavedTick field="..."/> beside the
 * input shows the result. `save` never throws; it resolves to the error text, or null when it saved. With `current` given, a
 * patch that changes nothing is not sent and shows nothing (a blur with the same value is not a save).
 */
export function useSaved(onSave: Save, current?: QuietusSettings): { save: (patch: Partial<QuietusSettings>) => Promise<string | null>; state: SaveState } {
  const [state, setState] = useState<SaveState>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const save = useCallback(
    async (patch: Partial<QuietusSettings>): Promise<string | null> => {
      if (current && Object.entries(patch).every(([k, v]) => JSON.stringify(v) === JSON.stringify(current[k as keyof QuietusSettings]))) return null;
      const field = Object.keys(patch)[0] ?? '';
      let error: string | null = null;
      try {
        await onSave(patch);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      setState({ field, error });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setState(null), error ? 6000 : 2500);
      return error;
    },
    [onSave, current],
  );
  return { save, state };
}

/** The live region stays on the page, so a screen reader hears the text when it appears. */
export function SavedTick(props: { state: SaveState; field: string }) {
  const here = props.state?.field === props.field ? props.state : null;
  return (
    <>
      <span role="status" className="text-xs font-medium text-ok">
        {here && !here.error ? 'Saved' : ''}
      </span>
      {here?.error && (
        <span role="alert" className="text-xs font-medium text-danger">
          Not saved: {here.error}
        </span>
      )}
    </>
  );
}
