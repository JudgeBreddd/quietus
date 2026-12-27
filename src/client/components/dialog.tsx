import * as React from 'react';
import {
  Dialog as DuwopDialog,
  DialogContent as DuwopDialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

export { DialogClose, DialogTrigger } from '@/components/ui/dialog';

type RootProps = React.ComponentProps<typeof DuwopDialog>;

/** DUWOP's dialog root plus X07: Escape in a code editor releases the keyboard first (Tab then leaves); a second Escape closes. */
export function Dialog({ onOpenChange, ...props }: RootProps) {
  return (
    <DuwopDialog
      onOpenChange={(open, details) => {
        const target = details.event?.target;
        if (!open && details.reason === 'escape-key' && target instanceof HTMLElement) {
          const editor = target.closest<HTMLElement>('.cm-content');
          if (editor && editor.dataset.escapeReleased !== 'true') {
            editor.dataset.escapeReleased = 'true';
            details.cancel();
            return;
          }
        }
        onOpenChange?.(open, details);
      }}
      {...props}
    />
  );
}

type ContentProps = React.ComponentProps<typeof DuwopDialogContent> & { title: string; description?: string };

/** DUWOP's dialog popup with Quietus's title row and size, and X07's focus return. */
const base = 'block max-h-[85vh] w-[92vw] max-w-2xl overflow-auto p-6';
// DUWOP's popup caps width with sm:max-w-sm, which beats a plain max-w-*: repeat the winning width at sm: too.
const smWidth = (className: unknown) =>
  cn(base, typeof className === 'string' ? className : undefined)
    .split(' ')
    .filter((c) => c.startsWith('max-w-'))
    .map((c) => `sm:${c}`)
    .join(' ');

export function DialogContent({ className, children, title, description, initialFocus, ...props }: ContentProps) {
  // X07: the dialogs here are controlled (no Trigger), so the control that had focus when the dialog opened gets it back
  // when it closes (if it is still on the page).
  const opener = React.useRef<HTMLElement | null>(null);
  return (
    <DuwopDialogContent
      className={cn(base, className, smWidth(className))}
      initialFocus={(type) => {
        const active = document.activeElement;
        opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
        if (typeof initialFocus === 'function') return initialFocus(type);
        return typeof initialFocus === 'object' && initialFocus ? initialFocus.current : (initialFocus ?? true);
      }}
      finalFocus={() => (opener.current?.isConnected ? opener.current : true)}
      {...props}
    >
      <div className="mb-4 pr-8">
        <DialogTitle className="text-base font-semibold leading-snug">{title}</DialogTitle>
        {description && <DialogDescription className="mt-0.5 text-xs">{description}</DialogDescription>}
      </div>
      {children}
    </DuwopDialogContent>
  );
}
