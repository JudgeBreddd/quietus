import * as React from 'react';
import { Switch as DuwopSwitch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

export { Input } from '@/components/ui/input';
export { Textarea } from '@/components/ui/textarea';

/** DUWOP's switch with X06: the ::after is a 44 px hit area on a phone and a tablet. */
export function Switch({ className, ...props }: React.ComponentProps<typeof DuwopSwitch>) {
  return <DuwopSwitch className={cn('cursor-pointer after:-inset-x-3 after:-inset-y-3.5 lg:after:hidden', className)} {...props} />;
}
