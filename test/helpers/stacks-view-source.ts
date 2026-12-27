import fs from 'node:fs';
import path from 'node:path';

/** The Stacks screen's source: StacksView.tsx and the files of views/stacks/ it was split into (X11), joined. */
export function stacksViewSource(): string {
  const views = path.resolve(import.meta.dirname, '..', '..', 'src', 'client', 'views');
  const files = [path.join(views, 'StacksView.tsx'), ...fs.readdirSync(path.join(views, 'stacks')).sort().map((f) => path.join(views, 'stacks', f))];
  return files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}
