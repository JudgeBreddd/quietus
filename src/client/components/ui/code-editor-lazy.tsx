// X15: CodeMirror is most of the script a first load fetches, and only the file editor uses it. Same props as CodeEditor.
import { type ComponentProps, lazy, Suspense } from 'react';

const Editor = lazy(() => import('./code-editor').then((m) => ({ default: m.CodeEditor })));

export function CodeEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<div className="rounded-lg border border-border bg-muted/30" style={{ minHeight: props.minHeight ?? '220px' }} />}>
      <Editor {...props} />
    </Suspense>
  );
}
