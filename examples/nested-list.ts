// Copyright (c) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only
// https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt
import { createEditor, HistoryPlugin, StandardKit } from '@drawma/editor-headless/editor'
import { MarkdownPlugin, parseMarkdown } from '@drawma/editor-headless/markdown'

export function createNestedList(zh = false) {
  const itinerary = zh ? [
    '- 河口湖',
    '  - 清晨的渡船',
    '    - 北岸码头',
    '      - 拍一张倒影',
    '  - 湖边早餐',
    '- 返回东京',
  ] : [
    '- Lake Kawaguchi',
    '  - Morning ferry',
    '    - North pier',
    '      - Photograph the reflection',
    '  - Breakfast by the lake',
    '- Return to Tokyo',
  ]
  return createEditor({
    document: parseMarkdown(itinerary.join('\n'), { documentId: 'itinerary' }),
    extensions: [StandardKit],
    plugins: [HistoryPlugin(), MarkdownPlugin()],
  })
}
