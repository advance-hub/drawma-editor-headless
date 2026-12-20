# Plugin development

[Try the notes playground](../?example=plugin#playground). Type a reminder and click **Append**. Add one letter at the end of the new paragraph, then undo twice. The first undo removes the letter. The second removes the paragraph. Watch when `notes.blocks` changes in **State**.

## Run the plugin in Node.js

The [note plugin template](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/note-plugin.ts) stores each reminder as a regular paragraph. Readers can reopen the snapshot and see the notes even without the plugin.

Follow [Quick start](../start/index.md) to install dependencies. Save this file as `try-notes.ts` in the repository root and run `node try-notes.ts`.

```ts
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { parseMarkdown } from '@drawma/editor-headless/markdown'
import { NotePlugin, type NoteState } from './examples/note-plugin.ts'

const editor = await createEditor({
  document: parseMarkdown('Packing list'),
  plugins: [HistoryPlugin(), NotePlugin({ text: () => 'Pack tea' })],
})

const count = () => editor.getPluginState<NoteState>('notes')?.blocks
try {
  console.log(count())
  editor.commands.appendNote()
  console.log(count())
  editor.commands.undo()
  console.log(count())
  editor.commands.redo()
  console.log(count())
} finally {
  editor.destroy()
}
```

The script prints `1`, `2`, `1` and `2`. The `blocks` field counts every direct child of the root, including the original paragraph. `HistoryPlugin()` uses the session’s history, so appending a note takes one undo step.

## Connect an input

Replace `text: () => 'Pack tea'` with `text: () => field.value`, where `field` is your input element. The plugin reads the field when you call `editor.commands.appendNote()`. Your button and keyboard shortcut can share the command.

- The plugin trims whitespace and accepts one line of 1 to 120 UTF-16 code units. If validation throws a `DocumentError`, keep the draft in the field so the user can fix it.
- The template defaults to `Mod+Shift+K`. The playground sets `shortcut: 'F2'`. Fill in the note, place the cursor in the editor and press F2 to append. On some laptops, use Fn + F2 or click **Append**.
- To preview the operations, call `editor.plan('appendNote')`. Submit the plan with `editor.apply(plan)`. Plan again if the document revision or the field value changes.

## Adapt the template

Start with `setup`. It runs once per editor, so each instance can keep its own state. Commands return operations for the session to commit together. When the template picks a paragraph ID, it skips IDs from deleted blocks too.

`state.init` reads the initial count. After each commit, `state.apply` reads the current count, covering direct edits, undo and redo. All plugin states update before `onCommit` runs. Register view listeners in `mount` and return a cleanup function. Use `destroy` to release resources owned by the plugin.

Give each plugin a unique `key` and each command a unique name. Declare dependencies in `requires` and incompatible plugins in `conflicts`. Among plugins whose dependencies are ready, higher priority runs first. Registration order breaks ties. Shortcuts and input rules use the first match. The current plugin API version is 1. Load trusted code only.

## Combine plugins

Group extensions and plugins in `presets`. If your app already owns a session, pass it to `createEditor({ session, registry, plugins })`. Your app retains responsibility for closing that session. Recreate the editor when you replace the document engine.

- `/markdown` provides import, export and line-start rules via `MarkdownPlugin()`. Synchronous input is limited to 32,768 UTF-16 code units, 2,047 line breaks, 256 columns and 10,000 cells. Export rejects formatting it cannot preserve. Use native snapshots for storage.
- `/clipboard` provides `ClipboardCodec` for visible plain text and basic fragment validation. The browser handles rich-text filtering and attachment transfer.
- `/comments` keeps local threads outside the document with `CommentPlugin({ store: new AnnotationStore() })`. Keep the store to create, reply to and resolve threads. Draw markers from each thread’s `anchor.segments` in `store.getState().threads`. Anchors detach if all their text disappears or revisions become discontinuous.

To store a completion flag alongside the text, see [custom checklist items](../extensions/index.md).
