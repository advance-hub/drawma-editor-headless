import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'

const engine = new DocumentEngine({
  schemaVersion: 1,
  documentId: 'example',
  rootId: 'page',
  blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { page: ['p'] },
  texts: { p: { body: [{ text: 'Hello' }] } },
})
const session = DocumentSession.local(engine)
const text = () => session.reader.getText('p', 'body')?.plainText()

try {
  session.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ retain: 5 }, { insert: '!' }] }])
  console.log(text())
  session.undo()
  console.log(text())
  session.redo()
  console.log(text())
} finally {
  session.dispose()
  engine.dispose()
}
