import { useEffect, useRef } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/dialog';
import { copyText } from '@/lib/utils';

/** Expanded Full-Size Logs Modal */
export function LogsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; stackName: string; combinedLogs: string; onReload: () => void }) {
  const { open: logsExpanded, onOpenChange, stackName, combinedLogs, onReload } = props;
  const expandedLogsRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (logsExpanded && expandedLogsRef.current) {
      expandedLogsRef.current.scrollTop = expandedLogsRef.current.scrollHeight;
    }
  }, [combinedLogs, logsExpanded]);

  return (
    <Dialog open={logsExpanded} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-5xl"
        title={`Container Logs: ${stackName}`}
        description="Auto-scrolled to newest lines at the bottom."
      >
        <div className="space-y-3">
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (combinedLogs) void copyText(combinedLogs);
              }}
            >
              <Copy className="h-3.5 w-3.5" />
              Copy All
            </Button>
            <Button size="sm" variant="secondary" onClick={onReload}>
              <RefreshCw className="h-3.5 w-3.5" />
              Reload Logs
            </Button>
          </div>
          <pre
            ref={expandedLogsRef}
            className="h-[68vh] overflow-auto rounded-md border border-border bg-background p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground/90"
          >
            {combinedLogs || 'No logs available.'}
          </pre>
        </div>
      </DialogContent>
    </Dialog>
  );
}
