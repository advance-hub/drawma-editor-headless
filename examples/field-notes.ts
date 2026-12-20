// Copyright (c) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only
// https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt
import type { DocumentSnapshot } from '@drawma/editor-headless'
import { createEditor, HistoryPlugin, StandardKit } from '@drawma/editor-headless/editor'
import { MarkdownPlugin } from '@drawma/editor-headless/markdown'

export function createFieldNotes(zh = false) {
  const seed: DocumentSnapshot = {
    schemaVersion: 1, documentId: 'field-notes', rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} },
      title: { type: 'heading', attrs: { level: 1 } },
      opening: { type: 'paragraph', attrs: {} },
      tip: { type: 'quote', attrs: {} },
      end: { type: 'paragraph', attrs: {} },
    },
    children: { page: ['title', 'opening', 'tip', 'end'] },
    texts: {
      title: { body: [{ text: zh ? '富士山的清晨' : 'A morning at Fuji' }] },
      opening: { body: [
        { text: zh ? '天还没亮，我们就到了' : 'We reached ' },
        { text: zh ? '河口湖' : 'Lake Kawaguchi', marks: [{ type: 'bold' }] },
        { text: zh ? '。山顶刚染上一层' : ' before sunrise. The first light painted the summit a ' },
        { text: zh ? '淡淡的粉色' : 'soft pink', marks: [{ type: 'italic' }] },
        { text: zh ? '。' : '.' },
      ] },
      tip: { body: [{ text: zh ? '风停了，湖面上多了一座山。' : 'The wind stopped. A second mountain appeared in the lake.' }] },
      end: { body: [{ text: zh ? '下次记得带一壶热茶。' : 'Next time, bring a thermos of tea.' }] },
    },
  }
  return createEditor({
    document: seed,
    extensions: [StandardKit],
    plugins: [HistoryPlugin(), MarkdownPlugin()],
  })
}
