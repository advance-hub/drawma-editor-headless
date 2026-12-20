# API reference

The package exposes 16 entry points. The 12 entries in the first table work without a DOM. Append each suffix to the package name.

## Model and session

| Import path | Purpose |
| --- | --- |
| `@drawma/editor-headless` | DocumentEngine, DocumentSession, commands and core types |
| `/core` | Document model, TextBuffer and PositionMapping |
| `/core/validation` | Model validation |
| `/session` | Local edit sessions and observable session state |
| `/history` | DocumentHistory and PositionTimeline |
| `/extensions` | DocumentExtensionRegistry and manifests |
| `/editor` | createEditor, StandardKit, HistoryPlugin and plugin lifecycle |
| `/markdown` | parseMarkdown, serializeMarkdown and MarkdownPlugin |
| `/clipboard` | ClipboardCodec for plain text and fragment validation |
| `/comments` | AnnotationStore and CommentPlugin for local annotations |
| `/reactive` | ReactiveDocument and computed values |
| `/derived` | DocumentIndexes, outline and diff history |

## Browser and React

| Import suffix | Purpose |
| --- | --- |
| `/browser` | mountDOMEditor, NodeViews, AtomView, BrowserClipboardPlugin and createEditorRuntime |
| `/browser/runtime` | Same runtime as `/browser` |
| `/browser/commands` | Text, list and table command helpers |
| `/react` | useEditorView, useDrawmaEditor and useDocumentValue |

## Common calls

```ts
const snapshot = engine.exportSnapshot()
const canUndo = session.canUndo
const text = session.reader.getText('p', 'body')?.plainText()
const hit = editor.findMatch('Fuji', 0)
if (hit) editor.setSelection(hit.selection)
```

A local session can report a history conflict across an external edit. Check the result instead of assuming every undo succeeded. For declarations, build the package and inspect `dist/index.d.ts` and the corresponding entry files. [Browse the source](https://github.com/advance-hub/drawma-editor-headless/tree/main/src).
