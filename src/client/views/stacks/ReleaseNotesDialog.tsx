import { ExternalLink } from 'lucide-react';
import { Dialog, DialogContent } from '@/components/dialog';

export type ReleaseNotesData = {
  stackName: string;
  repo: string | null;
  tag: string;
  url: string | null;
  publishedAt: string | null;
  breakingFlags: string[];
  body: string;
};

/** Release Notes / Breaking-Change Preview Modal */
export function ReleaseNotesDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; data: ReleaseNotesData | null }) {
  const { open: releaseNotesOpen, onOpenChange: setReleaseNotesOpen, data: releaseNotesData } = props;
  return (
    <Dialog open={releaseNotesOpen} onOpenChange={setReleaseNotesOpen}>
      <DialogContent
        className="max-w-3xl"
        title={`Release Notes: ${releaseNotesData?.stackName ?? ''} (${releaseNotesData?.tag ?? ''})`}
        description={releaseNotesData?.repo ? `Source: github.com/${releaseNotesData.repo}` : 'Release notes preview'}
      >
        {releaseNotesData && (
          <div className="space-y-3 text-xs">
            {releaseNotesData.breakingFlags.length > 0 && (
              <div className="space-y-1 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
                <div className="font-semibold">Heads up before updating:</div>
                {releaseNotesData.breakingFlags.map((flag, i) => (
                  <div key={i}>• {flag}</div>
                ))}
              </div>
            )}
            {releaseNotesData.url && (
              <div className="flex justify-end">
                <a
                  href={releaseNotesData.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  Open on GitHub <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            )}
            <pre className="max-h-[55vh] overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground/90">
              {releaseNotesData.body}
            </pre>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
