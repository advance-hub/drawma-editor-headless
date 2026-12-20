# Document model

A snapshot has three maps. The keys in `blocks` identify nodes. The arrays in `children` order them. The slots in `texts` hold runs of text and formatting marks. Here the paragraph has the ID `p` and a single slot named `body`.

## Change a paragraph

Save this as `edit.ts` in the checkout and run `node edit.ts`. One call to `session.execute` submits the operation list together. If validation fails, the engine rejects the transaction.

```ts
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'

const engine = new DocumentEngine({
  schemaVersion: 1, documentId: 'travel', rootId: 'root',
  blocks: {
    root: { type: 'page', attrs: {} },
    p: { type: 'paragraph', attrs: {} },
  },
  children: { root: ['p'] },
  texts: { p: { body: [{ text: 'Fuji' }] } },
})
const session = DocumentSession.local(engine)
try {
  session.execute([{
    kind: 'text.delta', id: 'p', slot: 'body',
    delta: [{ retain: 4 }, { insert: ' at dawn' }],
  }])
  console.log(session.reader.getText('p', 'body')?.plainText())
  const saved = engine.exportSnapshot()
  session.undo()
  console.log(saved.texts.p.body)
} finally {
  session.dispose()
  engine.dispose()
}
```

## Saving and reopening

Store the return value of `engine.exportSnapshot()` as JSON and pass it to a new `DocumentEngine` to reopen it. A new local session starts with an empty undo stack. Store application settings, cursor state and history separately if the app needs them.

For an edit prepared asynchronously, capture `session.version` before starting the work. Supply its `localRevision` as `expectedRevision` and `engineGeneration` as `expectedEngineGeneration` on execute. If the document changed, read it again before planning a new edit.
