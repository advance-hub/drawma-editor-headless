# Browser editor

Mount the editor in one empty element. The runtime handles the editable DOM, selection, native input and paste. Put controls outside that element. This adapter accepts the snapshot from the [document example](../model/index.md).

```ts
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '@drawma/editor-headless'
import { createEditorRuntime } from '@drawma/editor-headless/browser'

export function mount(host: HTMLElement, snapshot: DocumentSnapshot) {
  const engine = new DocumentEngine(snapshot)
  const session = DocumentSession.local(engine)
  const editor = createEditorRuntime(session.reader, host, {
    accessibleName: 'Field notes',
    execute: (ops, options) => session.execute(ops, options),
    undo: () => session.undo(),
    redo: () => session.redo(),
  })
  return {
    editor,
    save: () => engine.exportSnapshot(),
    dispose() {
      editor.dispose()
      session.dispose()
      engine.dispose()
    },
  }
}
```

## Wire a toolbar

Call `editor.toggleMark('bold')` with an active selection, or `editor.formatBlocks({ type: 'heading', level: 2 })` to change a block. On toolbar pointer-down, prevent the default focus change so the browser selection stays in the editor. Keep keyboard activation available.

## Handle composition and layout

In [Field notes](../?example=basic#playground), drag backwards to select “Fuji” in the title. With a Chinese input method, type “hupan” and cancel. The title should stay unchanged. Try again and confirm “湖畔”. Undo once to restore the title and the direction of the selection. Repeat with a selection that starts in the first paragraph and ends in the title.

Let the browser display the draft while a candidate is active. Save from `engine.exportSnapshot()` so a pending candidate never becomes part of the saved text. Mobile keyboards may send input events without key events. Keep the runtime’s `beforeinput` and `input` listeners and avoid dispatching a second edit from a key handler.

If another commit interrupts composition, use `onCompositionConflict` or `editor.drainCompositionConflicts()` to recover drafts. Let the user decide whether to reuse them. Set `viewport: { element: scroller }` to virtualize root blocks. The scroller must contain the host or be the host itself. A block outside the viewport might have no mounted element.

Use `editor.updateOptions({ readOnly: true })` for an immediate view change. Enforce actual write permissions at the session and storage boundary. Call the returned `dispose()` on unmount.
