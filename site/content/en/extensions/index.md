# Custom blocks

[Open the checklist playground](../?example=block#playground), check “Fill the thermos with tea” and find `blocks.tea.attrs.checked` in **Snapshot**. Change “tea” to “coffee” and inspect `texts.tea.body`. The text lives in a separate slot from the completion flag.

## Start with a counter

A single number shows how a block command works. `increment` reads the count and returns an attribute change. `session.apply` commits it. Follow [Quick start](../start/index.md) to install dependencies, then save this example as `counter.ts` in the repository root. Run `node counter.ts`. It prints `1`, then `0`.

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'
import { DocumentExtensionRegistry } from '@drawma/editor-headless/extensions'

const registry = await DocumentExtensionRegistry.create([{
  schema: { type: 'counter' },
  contractVersion: 1,
  commands: {
    increment(reader, block) {
      const count = Number(reader.getAttr(block.id, 'count'))
      return [{ kind: 'block.setAttrs', id: block.id,
        patch: { set: { count: count + 1 } } }]
    },
  },
}], { id: 'notes.counter', version: 1 })

const engine = new DocumentEngine({
  schemaVersion: registry.schema.version,
  schemaBundle: registry.manifest.identity,
  documentId: 'notes', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} },
    c: { type: 'counter', attrs: { count: 0 } },
  },
  children: { page: ['c'] }, texts: {},
}, { schema: registry.schema })
const session = DocumentSession.local(engine)
try {
  session.apply(registry.plan(session.reader, 'c', 'increment'))
  console.log(session.reader.getAttr('c', 'count'))
  session.undo()
  console.log(session.reader.getAttr('c', 'count'))
} finally {
  session.dispose()
  engine.dispose()
}
```

## Add text to a checklist item

The [checklist template](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/check-item.ts) defines `CheckItemExtension`. It reuses the paragraph’s text slot, requires a boolean `checked` attribute and provides a `toggle` command. Combine the extension and session history with `createEditor` to set up the registry for you.

Save this example as `try-checklist.ts` in the repository root and run `node try-checklist.ts`. It prints `true` after the toggle and `false` after undo.

```ts
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import { CheckItemExtension, checkItemRelease } from './examples/check-item.ts'

const editor = await createEditor({
  extensions: [CheckItemExtension],
  release: checkItemRelease,
  plugins: [HistoryPlugin()],
  document: schema => ({
    schemaVersion: schema.version,
    schemaBundle: schema.bundle,
    documentId: 'trip',
    rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} },
      tea: { type: 'check-item', attrs: { checked: false } },
    },
    children: { page: ['tea'] },
    texts: { tea: { body: [{ text: 'Pack tea' }] } },
  }),
})

try {
  editor.dispatch('check-item.toggle', { blockId: 'tea' })
  console.log(editor.reader.getAttr('tea', 'checked'))
  editor.commands.undo()
  console.log(editor.reader.getAttr('tea', 'checked'))
} finally {
  editor.destroy()
}
```

The command name `check-item.toggle` combines the block type and the command. Pass the ID of a specific item in `blockId`. The editor rejects the command if the target has a different block type.

## Give the checkbox and text their own controls

For a browser app, replace the `try` and `finally` blocks above with `const view = mountChecklist(editor, host)`. Use an empty element for `host`. Add the following function in the same file and bundle it with the template.

```ts
import type { Editor } from '@drawma/editor-headless/editor'
import { mountDOMEditor } from '@drawma/editor-headless/browser'
import { checkItemView } from './examples/check-item.ts'

export function mountChecklist(editor: Editor, host: HTMLElement) {
  return mountDOMEditor(editor, {
    host,
    nodeViews: { 'check-item': checkItemView('Toggle item') },
  })
}
```

With the button focused, press Space or Enter to run the same command. `stopEvent` leaves those events to the native control. Read-only views disable the button. Style completed items with `.check-item[data-checked="true"]`. The button’s `aria-checked` value follows undo and redo.

Return an empty element in `contentSlots.body`. The editor manages the text, selection and input composition. After an attribute change, return `true` from `update` to reuse the node or `false` to create a new one. Remove listeners in `destroy`. Call `view.destroy()` on unmount and `editor.destroy()` when closing the document.

If your schema allows child blocks, give them a separate empty container in `childrenHost`. Use `selectNode` and `deselectNode` to track selection focus. The `ignoreMutation` hook only skips extra measurements of decorative elements. Use `atomViews` to customize inline objects.

React 19 can attach a callback ref from `useEditorView(editor, { nodeViews })`. Keep the `nodeViews` reference stable across renders. Existing apps can keep their embedded `renderers`, `createEditorRuntime` and `useDrawmaEditor`.

## Save and reopen

Save the complete snapshot from `editor.reader.exportSnapshot()`. To reopen it, reuse your `extensions` and `release` and pass the original snapshot as `document`, including its `schemaBundle`. Existing `DocumentEngine` users can recreate the registry and pass `registry.schema` as in the counter example.

When you edit the validator, update `validatorDigest` using the [template test](https://github.com/advance-hub/drawma-editor-headless/blob/main/__tests__/check-item.test.ts). Version any changes to the document structure and migrate existing data. Button labels and styles can change independently. Keep application secrets out of block attributes and clipboard payloads.

## Add a command to existing paragraphs

A plugin can add an exclamation mark to the first paragraph using the existing schema. This Node.js example prints `Hello!` and then `Hello`.

```ts
import { createEditor, HistoryPlugin, StandardKit } from '@drawma/editor-headless/editor'
import { parseMarkdown, serializeMarkdown } from '@drawma/editor-headless/markdown'

const editor = await createEditor({
  document: parseMarkdown('Hello'),
  extensions: [StandardKit],
  plugins: [HistoryPlugin(), {
    key: 'punctuation',
    setup() {
      return {
        commands: {
          exclaim(reader) {
            const id = reader.getChildren(reader.rootId)[0]
            const length = reader.getText(id, 'body')!.length
            return [{ kind: 'text.delta', id, slot: 'body',
              delta: [{ retain: length }, { insert: '!' }] }]
          },
        },
        keymap: { 'Mod+K': 'exclaim' },
      }
    },
  }],
})
try {
  editor.commands.exclaim()
  console.log(serializeMarkdown(editor.reader.exportSnapshot()))
  editor.commands.undo()
  console.log(serializeMarkdown(editor.reader.exportSnapshot()))
} finally {
  editor.destroy()
}
```

`StandardKit` uses the default schema, including tables and inline formulas. See the [plugin template](../plugins/index.md) for state, shortcuts and cleanup.
