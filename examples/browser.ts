import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '@drawma/editor-headless'
import { createEditorRuntime } from '@drawma/editor-headless/browser/runtime'

/** 传入空元素即可编辑。宿主拥有工具栏、样式和保存策略，卸载时调用 dispose。 */
export function mountEditor(host: HTMLElement, snapshot: DocumentSnapshot) {
  const engine = new DocumentEngine(snapshot)
  const session = DocumentSession.local(engine)
  const editor = createEditorRuntime(session.reader, host, {
    execute: (operations, options) => session.execute(operations, options),
    undo: () => session.undo(),
    redo: () => session.redo(),
  })
  return {
    editor,
    snapshot: () => engine.exportSnapshot(),
    dispose() {
      editor.dispose()
      session.dispose()
      engine.dispose()
    },
  }
}
