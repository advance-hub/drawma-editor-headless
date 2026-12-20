import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'
import { useDrawmaEditor, useEditorView } from '@drawma/editor-headless/react'
import { createEditor, HistoryPlugin } from '@drawma/editor-headless/editor'
import type { NodeViews } from '@drawma/editor-headless/browser'
import { snapshot } from '../examples/workers.js'

export function mountReact() {
  const engine = new DocumentEngine(snapshot)
  const session = DocumentSession.local(engine)
  const root = createRoot(document.body.appendChild(document.createElement('section')))
  function Editor() {
    return createElement('div', { ref: useDrawmaEditor(session, {}) })
  }
  flushSync(() => root.render(createElement(Editor)))
  return () => {
    root.unmount()
    session.dispose()
    engine.dispose()
  }
}

export async function mountComposable() {
  const calls: string[] = []
  const editor = await createEditor({
    document: snapshot,
    plugins: [HistoryPlugin(), {
      key: 'sample',
      setup: () => ({
        commands: { prefix: () => [{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: '*' }] }] },
        keymap: { F2: 'prefix' },
        mount() { calls.push('mount'); return () => { calls.push('unmount') } },
        destroy() { calls.push('destroy') },
      }),
    }],
  })
  const nodeViews: NodeViews = {
    paragraph: ({ document }) => {
      const dom = document.createElement('article')
      const body = dom.appendChild(document.createElement('p'))
      return { dom, contentSlots: { body }, destroy() { calls.push('node') } }
    },
  }
  const root = createRoot(document.body.appendChild(document.createElement('section')))
  function Editor() {
    return createElement('div', { ref: useEditorView(editor, { nodeViews }) })
  }
  flushSync(() => root.render(createElement(Editor)))
  return () => {
    root.unmount()
    editor.destroy()
    return calls
  }
}
