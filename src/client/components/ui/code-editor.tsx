import { useMemo, useRef, useSyncExternalStore } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { yaml } from '@codemirror/lang-yaml';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Prec, RangeSetBuilder } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

// X09: every colour is a theme token (var(--...)), so the editor follows the five themes. The dark flag follows the
// page (the `dark` class App sets on <html>), so CodeMirror's own base styles (selection, panels) match the theme.
const editorThemeSpec = {
    '&': {
      backgroundColor: 'var(--muted) !important',
      color: 'var(--foreground)',
      fontSize: '12.5px',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      borderRadius: '0.5rem',
      border: '1px solid var(--border)',
      overflow: 'hidden',
    },
    '&.cm-focused': {
      outline: 'none',
      borderColor: 'var(--primary)',
      boxShadow: '0 0 0 1px color-mix(in srgb, var(--primary) 35%, transparent)',
    },
    '.cm-scroller': {
      backgroundColor: 'var(--muted)',
      lineHeight: '1.6',
      fontFamily: 'inherit',
    },
    '.cm-content': {
      padding: '10px 0',
      caretColor: 'var(--primary)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--card)',
      color: 'var(--muted-foreground)',
      borderRight: '1px solid var(--border)',
      paddingRight: '4px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'color-mix(in srgb, var(--primary) 10%, transparent)',
      color: 'var(--primary)',
    },
    '.cm-activeLine': {
      backgroundColor: 'color-mix(in srgb, var(--primary) 6%, transparent)',
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'color-mix(in srgb, var(--primary) 24%, transparent) !important',
    },
    '.cm-cursor': {
      borderLeftColor: 'var(--primary)',
    },
    '.cm-error-line': {
      backgroundColor: 'color-mix(in srgb, var(--danger) 16%, transparent) !important',
      boxShadow: 'inset 3px 0 0 var(--danger)',
    },
};
const makeTheme = (dark: boolean) => EditorView.theme(editorThemeSpec, { dark });
const darkEditorTheme = makeTheme(true);
const lightEditorTheme = makeTheme(false);

const watchDark = (onChange: () => void) => {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => mo.disconnect();
};
const isDark = () => document.documentElement.classList.contains('dark');

const highlight = HighlightStyle.define([
  { tag: [t.propertyName, t.attributeName, t.definition(t.variableName)], color: 'var(--ok)' }, // keys
  { tag: [t.string, t.special(t.string)], color: 'var(--warn)' }, // strings
  { tag: [t.number, t.integer, t.float], color: 'var(--info)' }, // numbers
  { tag: [t.bool, t.atom, t.keyword], color: 'var(--primary)' }, // booleans and keywords
  { tag: [t.comment, t.lineComment], color: 'var(--muted-foreground)', fontStyle: 'italic' },
  { tag: [t.punctuation, t.separator, t.bracket], color: 'var(--muted-foreground)' },
  { tag: [t.variableName, t.content], color: 'var(--info)' }, // values
]);

/**
 * X07: Escape does not close the dialog while the editor has focus; it releases the keyboard instead (the dialog sets
 * data-escape-released on the editor, see DialogContent), and then Tab and Shift-Tab leave the editor. Any other key, or
 * leaving the editor, takes the release back, so Tab indents again.
 */
const RELEASED = 'escapeReleased';

// Tab and Shift-Tab are CodeMirror's own (indentWithTab below); its tab-focus mode lets Escape then Tab leave the editor.
// All that is ours is the first-Escape guard: this takes the release back on any other key, or on leaving the editor.
// A plain capture listener, not a CodeMirror handler or observer: the dialog has already prevented the first Escape (so it
// does not close), and CodeMirror drops a prevented event entirely, so it never arms tab-focus mode itself.
const armTabFocus = ViewPlugin.define((view) => {
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') view.setTabFocusMode(2000);
    // Any other key takes the release back, Tab too: here, because the Tab that indents is handled before a CodeMirror handler sees it.
    else if (event.key !== 'Shift') delete view.contentDOM.dataset[RELEASED];
  };
  view.contentDOM.addEventListener('keydown', onKey, true);
  return { destroy: () => view.contentDOM.removeEventListener('keydown', onKey, true) };
});

const releaseReset = EditorView.domEventHandlers({
  blur: (_event, view) => {
    delete view.contentDOM.dataset[RELEASED];
    return false;
  },
});

function errorLineExtension(errorLine?: number) {
  if (!errorLine || errorLine < 1) return [];
  const deco = Decoration.line({ class: 'cm-error-line' });
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.build(update.view);
        }
      }
      build(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        if (errorLine <= view.state.doc.lines) {
          const line = view.state.doc.line(errorLine);
          builder.add(line.from, line.from, deco);
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

export function CodeEditor(props: {
  value: string;
  onChange: (value: string) => void;
  language?: 'yaml' | 'plain';
  errorLine?: number;
  onQuickFix?: () => void;
  minHeight?: string;
  maxHeight?: string;
  placeholder?: string;
  /** X07: the name a screen reader gives the editor. */
  label?: string;
}) {
  const { value, onChange, language = 'yaml', errorLine, onQuickFix, minHeight = '220px', maxHeight = '360px', placeholder, label = 'Code editor' } = props;
  const dark = useSyncExternalStore(watchDark, isDark);
  const quickFixRef = useRef(onQuickFix);
  quickFixRef.current = onQuickFix;

  const extensions = useMemo(() => {
    const list = [
      syntaxHighlighting(highlight),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': label }),
      armTabFocus,
      releaseReset,
      Prec.highest(
        keymap.of([
          {
            key: 'Alt-Enter',
            run: () => {
              if (quickFixRef.current) {
                quickFixRef.current();
                return true;
              }
              return false;
            },
          },
        ]),
      ),
    ];
    if (language === 'yaml') {
      list.push(yaml());
    }
    const errExt = errorLineExtension(errorLine);
    if (Array.isArray(errExt)) {
      list.push(...errExt);
    } else {
      list.push(errExt);
    }
    return list;
  }, [language, errorLine, label]);

  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      theme={dark ? darkEditorTheme : lightEditorTheme}
      extensions={extensions}
      minHeight={minHeight}
      maxHeight={maxHeight}
      placeholder={placeholder}
      indentWithTab
      basicSetup={{
        lineNumbers: true,
        highlightActiveLineGutter: true,
        highlightActiveLine: true,
        foldGutter: false,
        autocompletion: false,
        tabSize: 2,
      }}
    />
  );
}
