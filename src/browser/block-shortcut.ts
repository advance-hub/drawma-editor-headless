import type { DocumentReader, Operation, Point, TextBuffer } from '../core/index.ts'
import type { BrowserEdit } from './editing.ts'
import { listTransfer, wrapListItem } from './list-transfer.ts'
import { fenceShortcut } from './fence-shortcut.ts'
import { orderedMarker, type Numbering } from '../list-numbering.ts'

function lineMarker(text: TextBuffer, offset: number): { marker: string; numbering?: Numbering } | undefined {
  // 最长十一位标记加一个行首边界。截断处若落在代理对中间，向左补齐该字符。
  let from = Math.max(0, offset - 12)
  if (from) {
    try { text.assertBoundary(from) }
    catch { from-- }
  }
  let prefix = ''
  for (const run of text.iterateRuns(from, offset)) {
    // 行内代码中的标点属于正文，保留换行边界供下一行使用。
    if (!('text' in run)) prefix += '\ufffc'
    else prefix += run.marks?.some(mark => mark.type === 'code') ? run.text.replace(/[^\n]/g, '\ufffc') : run.text
  }
  const marker = prefix.slice(prefix.lastIndexOf('\n') + 1)
  if (/^(?:[#＃]{1,6}|[>＞*+＋＊－-]|[\[［【][ xX　ｘＸ]?[\]］】])$/u.test(marker)) return { marker }
  if (/[.)。、．）]$/.test(marker)) {
    const numbering = orderedMarker(marker)
    if (numbering) return { marker, numbering }
  }
}

function lineEnd(text: TextBuffer, offset: number): number {
  for (const run of text.iterateRuns(offset)) {
    if ('text' in run) {
      const newline = run.text.indexOf('\n')
      if (newline !== -1) return offset + newline
      offset += run.text.length
    } else offset++
  }
  return offset
}

/** 只在明确的行首标记后消费空格。拆段、删除标记与类型变更共享一次撤销。 */
export function blockShortcut(engine: DocumentReader, point: Point, newId: () => string,
  canRetype: (type: 'heading' | 'quote' | 'code') => boolean, canMoveText: () => boolean = () => false,
  canRetypeListItem: () => boolean = () => false): BrowserEdit | undefined {
  const { blockId, slot, offset } = point
  if (slot !== 'body' || !offset || engine.getParent(blockId) !== engine.rootId) return
  const block = engine.getBlock(blockId)
  if (block?.type !== 'paragraph' && block?.type !== 'heading') return
  const text = engine.getText(blockId, slot)!
  const code = fenceShortcut(engine, point, ' ', newId, canRetype)
  if (code) return code
  const shortcut = lineMarker(text, offset)
  if (!shortcut) return
  const { marker, numbering } = shortcut
  const type = /^[#＃]/u.test(marker) ? 'heading' : marker === '>' || marker === '＞' ? 'quote' : 'list'
  if (block.type === 'heading' && type !== 'heading') return
  if (type === 'list') {
    if (!engine.schema.get('list') || !engine.schema.slot('list-item', 'body')) return
  } else if (!canRetype(type) || (block.type !== type && !engine.schema.canRetype(block.type, type))) return

  const start = offset - marker.length
  const end = lineEnd(text, offset)
  const operations: Operation[] = []
  // 从右向左拆出当前行，后续偏移仍以原文本为准。换行符由块边界取代。
  function splitAtBreak(at: number): string {
    const id = newId()
    operations.push({ kind: 'block.split', id: blockId, slot, offset: at + 1, newId: id })
    operations.push({ kind: 'text.delta', id: blockId, slot, delta: at ? [{ retain: at }, { delete: 1 }] : [{ delete: 1 }] })
    return id
  }
  if (end < text.length) splitAtBreak(end)
  const id = start ? splitAtBreak(start - 1) : blockId
  operations.push({ kind: 'text.delta', id, slot, delta: [{ delete: marker.length }] })
  if (type === 'list') {
    const task = /^[\[［【]/u.test(marker)
    const list = newId()
    const transfer = listTransfer(engine, canMoveText(), canRetypeListItem())
    const attrs = { ordered: !!numbering, ...(task ? { task: true } : {}),
      ...(numbering && numbering.start !== 1 ? { start: numbering.start } : {}),
      ...(numbering?.numberingStyle ? { numberingStyle: numbering.numberingStyle } : {}) }
    operations.push({ kind: 'block.insert', record: { id: list, type: 'list', attrs },
      parent: engine.rootId, before: id })
    const item = wrapListItem(operations, { ...block, id }, engine.rootId, list, newId, text, transfer,
      task ? /[xXｘＸ]/u.test(marker) : undefined, offset, end)
    return { operations, cursor: { blockId: item.id, slot, offset: 0, assoc: 1 } }
  }
  if (block.type === 'heading') {
    if (block.attrs.level !== marker.length) operations.push({ kind: 'block.setAttrs', id, patch: { set: { level: marker.length } } })
  } else {
    operations.push({ kind: 'block.retype', id, expectedType: 'paragraph', type,
      attrs: type === 'heading' ? { ...block.attrs, level: marker.length } : block.attrs })
  }
  return { operations, cursor: { blockId: id, slot, offset: 0, assoc: 1 } }
}
