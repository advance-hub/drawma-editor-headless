// Copyright (c) 2026 Drawma Editor contributors · 禁止商用 · Noncommercial use only
// https://advance-hub.github.io/drawma-editor-headless/LICENSE.txt
import { createEditor, HistoryPlugin, StandardKit, type Editor } from '@drawma/editor-headless/editor'
import { mountDOMEditor } from '@drawma/editor-headless/browser'
import { parseMarkdown } from '@drawma/editor-headless/markdown'

export function createTimetable(zh = false) {
  const lines = zh ? [
    '| 出发 | 码头 | 目的地 |',
    '| --- | --- | --- |',
    '| 06:10 | 北岸 | 松林湾 |',
    '| 07:30 | 东岸 | 白鹭岛 |',
    '| 09:15 | 西岸 | 灯塔 |',
    '| 10:40 | 南岸 | 老街 |',
  ] : [
    '| Departs | Pier | Destination |',
    '| --- | --- | --- |',
    '| 06:10 | North | Pine Bay |',
    '| 07:30 | East | Egret Island |',
    '| 09:15 | West | Lighthouse |',
    '| 10:40 | South | Old Town |',
  ]
  return createEditor({
    document: parseMarkdown(lines.join('\n'), { documentId: 'timetable' }),
    extensions: [StandardKit],
    plugins: [HistoryPlugin()],
  })
}

export function mountTimetable(editor: Editor, host: HTMLElement, accessibleName: string, onError: (error: unknown) => void) {
  const view = mountDOMEditor(editor, {
    host, browser: { accessibleName, onError, tableTabAddsRow: true, adapters: { cellOutline: 'none' } },
  })
  const { runtime } = view
  const events = new AbortController()
  const { signal } = events
  const doc = host.ownerDocument
  let drag: { pointer: number; start: string; end?: string } | undefined

  // 单格保留文字选择，跨格后才切换到矩形。列宽手柄和触摸滚动仍由原来的处理器负责。
  host.addEventListener('pointerdown', event => {
    drag = undefined
    if (!event.isPrimary || event.pointerType === 'touch' || event.button !== 0 || event.defaultPrevented) return
    const start = (event.target as Element).closest<HTMLElement>('td[data-drawma-block]')?.dataset.drawmaBlock
    if (start) drag = { pointer: event.pointerId, start }
  }, { signal })
  doc.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId || !(event.buttons & 1)) return
    const cell = doc.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('td[data-drawma-block]')
    const end = cell?.dataset.drawmaBlock
    if (!cell || !end || !host.contains(cell) || end === drag.end || (!drag.end && end === drag.start)) return
    if (runtime.selectTableRectangle(drag.start, end)) drag.end = end
  }, { signal })
  doc.addEventListener('mousemove', event => {
    if (drag?.end) event.preventDefault()
  }, { signal })
  doc.addEventListener('pointerup', event => {
    if (drag?.pointer !== event.pointerId) return
    const { start, end } = drag
    drag = undefined
    if (end && runtime.selectTableRectangle(start, end)) runtime.focusSelection()
  }, { signal })
  doc.addEventListener('pointercancel', () => { drag = undefined }, { signal })
  doc.defaultView?.addEventListener('blur', () => { drag = undefined }, { signal })
  return { runtime, destroy() { events.abort(); view.destroy() } }
}
