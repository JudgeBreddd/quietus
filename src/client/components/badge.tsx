import * as React from 'react';
import { Badge as DuwopBadge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

// Quietus's status colours (X09 --ok/--warn/--info/--danger) on DUWOP's outline badge. DUWOP has no status variants,
// and its destructive (text-destructive on a 10% tint) is 3.7:1 on Daylight; --danger is tuned to pass 4.5 per theme.
const STATUS = {
  success: 'border-ok/30 bg-ok/10 text-ok',
  warning: 'border-warn/30 bg-warn/10 text-warn',
  info: 'border-info/30 bg-info/10 text-info',
} as const;

type DuwopProps = React.ComponentProps<typeof DuwopBadge>;
export type BadgeProps = Omit<DuwopProps, 'variant'> & { variant?: NonNullable<DuwopProps['variant']> | keyof typeof STATUS | null };

export function Badge({ className, variant = 'secondary', ...props }: BadgeProps) {
  if (variant && variant in STATUS) {
    return <DuwopBadge variant="outline" className={cn(STATUS[variant as keyof typeof STATUS], className)} {...props} />;
  }
  // Destructive keeps DUWOP's variant (Sisyphus's solid-glass styles data-variant="destructive") with --danger colours.
  const tint = variant === 'destructive' ? 'border-danger/30 bg-danger/10 text-danger' : undefined;
  return <DuwopBadge variant={(variant ?? 'secondary') as DuwopProps['variant']} className={cn(tint, className)} {...props} />;
}
