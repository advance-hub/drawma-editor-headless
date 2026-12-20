# Drawma Editor Headless

**[Noncommercial use only](LICENSE)**. Commercial use is prohibited, even if your users pay nothing.

A TypeScript block editor you can run in Node.js, mount in a browser, or connect to React 19. Edit a document through transactions, undo a change, and save the result as JSON. You own the toolbar, styling, and storage.

[**Try the editor**](https://advance-hub.github.io/drawma-editor-headless/#playground) · [Get started](https://advance-hub.github.io/drawma-editor-headless/start/) · [API reference](https://advance-hub.github.io/drawma-editor-headless/api/) · [简体中文](https://github.com/advance-hub/drawma-editor-headless/blob/main/README.zh-CN.md)

[![A custom packing list with editable text, checkboxes and live block data](https://raw.githubusercontent.com/advance-hub/drawma-editor-headless/main/site/preview.png)](https://advance-hub.github.io/drawma-editor-headless/?example=block#playground)

## Try the examples

| Playground | Try this | TypeScript template |
| --- | --- | --- |
| [Editor](https://advance-hub.github.io/drawma-editor-headless/#playground) | Format a sentence, inspect the operation and undo it. | [Field notes](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/field-notes.ts) |
| [Nested lists](https://advance-hub.github.io/drawma-editor-headless/?example=lists#playground) | Indent a line with Tab. Select across four levels and undo the deletion. Follow the [list guide](https://advance-hub.github.io/drawma-editor-headless/lists/). | [Itinerary](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/nested-list.ts) |
| [Table](https://advance-hub.github.io/drawma-editor-headless/?example=table#playground) | Copy a 2 × 2 range, undo the paste and add a row with Tab. See the [table guide](https://advance-hub.github.io/drawma-editor-headless/tables/). | [Ferry timetable](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/table.ts) |
| [Custom block](https://advance-hub.github.io/drawma-editor-headless/?example=block#playground) | Check an item and edit its text. Compare the block attributes and text slots. | [Checklist and NodeView](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/check-item.ts) |
| [Plugin](https://advance-hub.github.io/drawma-editor-headless/?example=plugin#playground) | Append a note with the button or press F2 in the editor. Undo and watch the block count. | [Note plugin](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/note-plugin.ts) |

Open **Source** to copy or download the exact template running in the browser. Each example keeps its own undo stack until you reload the page. Follow the [custom block guide](https://advance-hub.github.io/drawma-editor-headless/extensions/) or the [plugin guide](https://advance-hub.github.io/drawma-editor-headless/plugins/) to adapt a template.

## Run your first edit

Use Node.js 24+ and pnpm 10.33.0. This is a source preview. The package is not published to npm.

```sh
git clone https://github.com/advance-hub/drawma-editor-headless.git
cd drawma-editor-headless
pnpm install --frozen-lockfile
pnpm example
pnpm example:extensions
```

`pnpm example:extensions` runs [both templates together](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/try-extensions.ts). It checks a task, appends a note, undoes and redoes that edit, then reopens the document without the note plugin.

`pnpm example` prints `Hello!`, `Hello`, then `Hello!`. Here is the same edit in a single file. Save it as `hello.ts` in the checkout and run `node hello.ts`.

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'

const engine = new DocumentEngine({
  schemaVersion: 1, documentId: 'note', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} },
    intro: { type: 'paragraph', attrs: {} },
  },
  children: { page: ['intro'] },
  texts: { intro: { body: [{ text: 'Hello' }] } },
})
const session = DocumentSession.local(engine)
const read = () => session.reader.getText('intro', 'body')?.plainText()

try {
  session.execute([{
    kind: 'text.delta', id: 'intro', slot: 'body',
    delta: [{ retain: 5 }, { insert: '!' }],
  }])
  console.log(read()) // Hello!
  session.undo()
  console.log(read()) // Hello
  session.redo()
  console.log(read()) // Hello!
} finally {
  session.dispose()
  engine.dispose()
}
```

## Compose an editor

Use the `/editor` entry point for a session with plugins. This example runs in Node.js. It prints `Hello!` and then `Hello`.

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

Add custom blocks in `extensions` and supply a `release`. To create a new signed document, pass a function as `document` and use the schema's version and bundle. To reopen a saved document, pass its snapshot unchanged. Call block commands by name, for example `editor.commands['counter.set']({ blockId: 'c', input: 3 })`.

- **Plugins** get a read-only document, private state and a lifecycle for each editor. Dependencies run first, followed by descending priority and registration order. Duplicate command names fail at startup. Use trusted code only. The plugin API version is 1.
- **Commands** plan operations. Use `editor.plan` and `editor.apply` for deferred work. Replan after the document changes. `HistoryPlugin()` uses the same session for undo and redo. Pass an existing `session` to retain ownership of writes and cleanup.
- **Views** can share the same editor. Attach an empty element with `mountDOMEditor(editor, { host, nodeViews, theme })` from `/browser`. Call `view.destroy()` when that element unmounts. React 19 can use the callback ref from `useEditorView(editor, options)`. Keep structural options stable across renders.
- **Optional modules** include `/markdown` for import, export and input rules, `/clipboard` for plain text and fragment validation, and `/comments` for local annotations. Save a native snapshot to retain IDs and attributes. Store comments separately.

Call `editor.destroy()` to release remaining views, plugins and any session the editor created.

## Choose an integration

| What you want to build | Start here |
| --- | --- |
| A document importer or a server-side transform | [Document model and transactions](https://advance-hub.github.io/drawma-editor-headless/model/) |
| An editor with your own toolbar | [Browser runtime](https://advance-hub.github.io/drawma-editor-headless/browser/) |
| A React 19 component | [React bindings](https://advance-hub.github.io/drawma-editor-headless/react/) |
| A custom block with a command | [Schema extensions](https://advance-hub.github.io/drawma-editor-headless/extensions/) |
| A command with a keyboard shortcut and observable state | [Plugin development](https://advance-hub.github.io/drawma-editor-headless/plugins/) |
| A search tool with background processing | [Web Workers](https://advance-hub.github.io/drawma-editor-headless/workers/) |

The core runs without a DOM. The browser runtime handles native selection, composition input, clipboard formats, and top-level viewport virtualization. The default schema supports headings, paragraphs, lists, quotes, code, and tables. React is optional.

To use the editor in another project, run `pnpm pack:local` in this repository, then `pnpm add /path/to/drawma-editor-headless-0.1.0.tgz` in the consuming project. The archive contains ESM and TypeScript declarations. Install React 19 in your app if you use the React binding.

## Try the playground locally

```sh
pnpm docs:build
pnpm docs:preview
```

Open the [local preview](http://localhost:4173/drawma-editor-headless/). Edit a block, inspect the latest operation, then undo it. The playground holds edits in memory. Copy the JSON before resetting or reloading.

Use `pnpm docs:dev` to edit the Rspress guides in `site/content/en` and `site/content/zh`. Run `pnpm docs:build` followed by `pnpm docs:test` to check the production site with Chromium.

## Contributing

Small reproductions are especially useful for input methods, selection, paste, and undo. [Open an issue](https://github.com/advance-hub/drawma-editor-headless/issues) with a synthetic document, environment, steps, and expected result. Remove personal or customer data. For a fix, add a regression test and run the relevant checks.

```sh
pnpm typecheck
pnpm test
pnpm verify:package
# Optional, for browser changes
pnpm exec playwright install chromium
pnpm verify:package --browser
pnpm docs:build
pnpm docs:test
```

## License

The [Drawma Editor Headless Noncommercial License](LICENSE) covers the project's own code, builds, documentation, examples, templates and demo site. You may use, modify and share them for noncommercial purposes. Keep the license and notices with redistributed copies and identify your changes.

Commercial products, paid or ad-supported services, client deliverables, internal business operations and commercial development are prohibited. Rights already granted for earlier versions remain unchanged. Dependencies and separately licensed materials keep their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md).
