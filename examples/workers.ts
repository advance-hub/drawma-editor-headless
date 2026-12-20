import type { DocumentSnapshot } from '@drawma/editor-headless'
import { createBrowserTextIndexWorker } from '@drawma/editor-headless/browser'
import { mountEditor } from './browser.js'

export const snapshot: DocumentSnapshot = {
  schemaVersion: 1,
  documentId: 'browser',
  rootId: 'page',
  blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { page: ['p'] },
  texts: { p: { body: [{ text: 'Hello 42' }] } },
}

/** 先索引正文，再替换匹配的数字。撤销后旧匹配应当失效。 */
export async function exercise() {
  const host = document.body.appendChild(document.createElement('main'))
  const { editor, dispose } = mountEditor(host, snapshot)
  const index = createBrowserTextIndexWorker()
  try {
    const matches = await editor.prepareRegex('\\d+')
    const { terms } = await index.segment({
      at: { epoch: 'example', revision: 0 }, text: host.textContent, locale: 'en', search: true,
    })
    const replaced = matches.replace('17', 'all')
    const edited = host.textContent
    editor.applyHistory('undo')
    return { terms, replaced, edited, stale: matches.find(0) === undefined, restored: host.textContent }
  } finally {
    index.dispose()
    dispose()
    host.remove()
  }
}
