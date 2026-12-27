import { useId } from 'react';
import { Info } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export { TooltipProvider } from '@/components/ui/tooltip';

/** An (i) button that shows `text` in DUWOP's tooltip after 150 ms. */
export function InfoTip({ text, className }: { text: string; className?: string }) {
  // Base UI's tooltip, unlike Radix's, sets no role or aria-describedby: the hidden copy keeps the text announced.
  const described = useId();
  return (
    <Tooltip>
      <span id={described} hidden>
        {text}
      </span>
      <TooltipTrigger
        delay={150}
        render={
          <button
            type="button"
            aria-label="More info"
            aria-describedby={described}
            className={cn(
              'inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              className,
            )}
          />
        }
      >
        <Info className="h-3.5 w-3.5" />
      </TooltipTrigger>
      <TooltipContent role="tooltip" sideOffset={6} className="max-w-xs leading-relaxed">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}
