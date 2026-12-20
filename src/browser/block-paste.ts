import type { BlockRecord, DocumentReader, Operation, Point, Run } from '../core/index.ts'
import { blockUnderline, underlinePatch } from '../block-underline.ts'
import { deltaForRange, replaceSelection, runLength, type BrowserEdit } from './editing.ts'
import { listNumbering } from '../list-numbering.ts'
import { isListRow, type PasteRow, type ListRow } from './block-fragment.ts'
import { insertTableAt } from './table-paste.ts'
import { defaultColumnWidth } from '../table-widths.ts'
import { fitClipboardLine } from './clipboard.ts'
import { documentFontScope } from '../codec/font.ts'
import { codeFields, type CodeFieldAdapter, type CodeThemeReader } from '../codec/code-settings.ts'
import { listAttrs, listStyle, splitAround, splitItemAt } from './list-structure.ts'

interface ListTarget {
  parent: string
  before: string | null
  join?: string
  reuse?: string
  childBefore?: string
  nested?: { index: number; id: string; before: string | null }
  trailing?: Point
}

export function blockPasteTarget(engine: DocumentReader, start?: Point, end?: Point): 'blocks' | 'items' | 'text' {
  if (!start || !end) return engine.getChildCount(engine.rootId) ? 'text' : 'blocks'
  if (start.slot !== 'body' || end.slot !== 'body') return 'text'
  const type = engine.getBlock(start.blockId)?.type
  const parent = engine.getParent(start.blockId)
  if (type === 'paragraph' && parent === engine.rootId && !engine.getChildCount(start.blockId) &&
    (start.blockId === end.blockId || engine.getBlock(end.blockId)?.type === 'paragraph' &&
      engine.getParent(end.blockId) === parent && !engine.getChildCount(end.blockId))) return 'blocks'
  if (type !== 'list-item' || engine.getBlock(end.blockId)?.type !== 'list-item') return 'text'
  // 多槽自定义条目有正文之外的内容，不能按普通列表项整体拆分。
  return Object.keys(engine.schema.get(type)?.slots ?? {}).length === 1 ? 'items' : 'text'
}

/** 首尾普通段落由正文替换处理，列表和内部段落插到保留的左右两端之间。 */
export function paragraphTarget(engine: DocumentReader, start: Point, end: Point, newId: () => string, ops: Operation[],
  first?: readonly Run[], last?: readonly Run[]): ListTarget | undefined {
  const parent = engine.rootId
  const slot = engine.schema.slot('paragraph', 'body')
  if (!slot) return
  const left = !!first || start.offset > 0
  const right = !!last || end.offset < engine.getText(end.blockId, 'body')!.length
  const from = engine.getChildRank(parent, start.blockId)!
  const until = engine.getChildRank(parent, end.blockId)! + 1
  checkPasteSize(engine, until - from - 1)
  const next = engine.getChildAt(parent, until) ?? null
  if (!left && !right) {
    for (const id of engine.iterateChildren(parent, from, until - from)) ops.push({ kind: 'block.delete', id })
    return { parent, before: next }
  }
  const edges: Run[][] = []
  if (left) edges.push(first ? fitClipboardLine(first, slot, documentFontScope(engine)) : [])
  if (right) edges.push(last ? fitClipboardLine(last, slot, documentFontScope(engine)) : [])
  const edit = replaceSelection(engine, { anchor: start, focus: end }, edges, newId)
  ops.push(...edit.operations)
  return { parent, before: right ? edit.cursor.blockId : next, trailing: last ? edit.cursor : undefined }
}

function checkPasteSize(engine: DocumentReader, count: number, depth = 0): void {
  if (count > engine.limits.maxOperations || depth > engine.limits.maxDepth) {
    throw new Error('粘贴内容过大或层级过深，请缩小范围。')
  }
}

/** 跨层时先按删除操作判断哪些兄弟与子树还存在，避免用旧选区中的块作为插入锚点。 */
function crossListTarget(engine: DocumentReader, list: BlockRecord, start: Point, end: Point,
  rows: ListRow[], join: boolean, newId: () => string, ops: Operation[]): ListTarget | undefined {
  const { operations } = replaceSelection(engine, { anchor: start, focus: end }, [], newId)
  const removed = new Set<string>()
  for (const op of operations) if (op.kind === 'block.delete') removed.add(op.id)
  const id = start.blockId
  const child = engine.getChildAt(id, engine.getChildCount(id) - 1)
  if (child && !removed.has(child)) {
    // 选区结束在起点的子树内。先像段中粘贴一样拆开首项，再裁剪移到后半项中的子树。
    const edge = { ...start, offset: engine.getText(id, 'body')!.length }
    const target = listTarget(engine, start, edge, rows, newId, ops, removed)
    for (const op of operations) if (op.kind !== 'text.delta' || op.id !== id) ops.push(op)
    return target
  }
  for (const op of operations) {
    // 首项全选时后续会复用或删除它，不能先把正文清空再按旧长度替换。
    if (start.offset || op.kind !== 'text.delta' || op.id !== id) ops.push(op)
  }
  const next = (parent: string, from: number) => {
    for (const sibling of engine.iterateChildren(parent, from)) if (!removed.has(sibling)) return sibling
    return null
  }
  const parent = engine.getParent(list.id)!
  const first = engine.getChildRank(list.id, id)!
  const before = next(list.id, first + 1)
  if (join) return { parent, join: list.id, before, reuse: start.offset ? undefined : id }
  const from = first + Number(start.offset > 0)
  if (!start.offset) ops.push({ kind: 'block.delete', id: from || before ? id : list.id })
  if (!before) return { parent, before: next(parent, engine.getChildRank(parent, list.id)! + 1) }
  const until = engine.getChildRank(list.id, before)!
  checkPasteSize(engine, ops.length + Math.min(from, engine.getChildCount(list.id) - until))
  return { parent, before: splitAround(engine, list, parent, from, until, newId, ops) }
}

// 父项正文已选满或刚剪空时，未选子项仍属于该父项。新子列表排在保留分支前，
// 仅末组与保留分支的类型和编号完全兼容时，才直接插入原列表，延续后续编号。
function nestedTarget(engine: DocumentReader, list: BlockRecord, id: string, rows: ListRow[],
  removed?: ReadonlySet<string>): ListTarget | undefined {
  if (rows[1]?.depth !== 1 || rows.some((row, index) => index && !row.depth)) return
  const firstKept = (parent: string) => {
    for (const child of engine.iterateChildren(parent)) if (!removed?.has(child)) return child
  }
  const childBefore = firstKept(id)
  if (!childBefore) return
  const child = engine.getBlock(childBefore)!
  if (child.type !== 'list') return
  const target: ListTarget = { parent: engine.getParent(list.id)!, join: list.id, reuse: id, before: null, childBefore }
  const index = rows.findLastIndex(row => row.depth === 1 && !!row.list)
  const style = rows[index]?.list
  if (!style || listStyle(child) !== (style === 'task' ? 'task' : typeof style === 'object')) return target
  if (typeof style === 'object') {
    const numbering = listNumbering(child.attrs, engine.blockStyles)
    if (numbering?.start !== style.start || numbering.numberingStyle !== style.numberingStyle) return target
  }
  target.nested = { index, id: childBefore, before: firstKept(childBefore) ?? null }
  return target
}

function listTarget(engine: DocumentReader, start: Point, end: Point,
  rows: ListRow[], newId: () => string, ops: Operation[], removed?: ReadonlySet<string>): ListTarget | undefined {
  const id = start.blockId
  const same = id === end.blockId
  const list = engine.getBlock(engine.getParent(id)!)!
  if (list.type !== 'list') return
  const style = rows[0].list
  const join = listStyle(list) === (style === 'task' ? 'task' : typeof style === 'object') &&
    !rows.some((row, i) => i && !row.depth && row.list)
  if (engine.getParent(end.blockId) !== list.id) return crossListTarget(engine, list, start, end, rows, join, newId, ops)
  const parent = engine.getParent(list.id)!
  const first = engine.getChildRank(list.id, id)!
  const last = engine.getChildRank(list.id, end.blockId)!
  const length = engine.getText(end.blockId, 'body')!.length
  const keepFirst = start.offset > 0
  const keepLast = end.offset < length || engine.getChildCount(end.blockId) > 0
  if (same && join && !keepFirst && end.offset === length && keepLast) {
    const target = nestedTarget(engine, list, id, rows, removed)
    if (target) return target
  }
  const from = first + Number(keepFirst)
  const until = Math.max(from, last + Number(!keepLast))
  const count = engine.getChildCount(list.id)
  // 大选区和异类列表中段可能涉及大量删除或搬移，展开操作前先检查下界。
  const whole = !join && !from && until === count
  if (!whole) checkPasteSize(engine, (same ? 0 : until - from) + (join ? 0 : Math.min(from, count - until)))

  // 先沿用回车对后半项、子列表和待办的处理，再把异类片段放到两个容器之间。
  if (same && start.offset && (end.offset < length || removed)) {
    const right = newId()
    splitItemAt(engine, start, end, right, ops)
    if (join) return { parent, join: list.id, before: right }
    // 拆分前的排名不含新项；先分开原有兄弟，再单独把新项移到后半列表首位。
    const next = engine.getChildAt(list.id, first + 1)
    const after = splitAround(engine, list, parent, first + 1, first + 1, newId, ops)
    const tail = next ? after! : newId()
    if (!next) {
      const numbering = listNumbering(list.attrs, engine.blockStyles)
      const attrs = numbering ? { ...list.attrs, start: numbering.start + first + 1 } : list.attrs
      ops.push({ kind: 'block.insert', parent, before: after, record: { id: tail, type: 'list', attrs } })
    }
    // 原容器保留后半段时，右项已经排在其首位。
    if (tail !== list.id) ops.push({ kind: 'block.move', id: right, parent: tail, before: next ?? null, expectedParent: list.id })
    return { parent, before: tail }
  }

  if (same) {
    if (from === until && start.offset !== end.offset) ops.push({ kind: 'text.delta', id, slot: 'body', delta: deltaForRange(start.offset, end.offset, []) })
  } else {
    const size = engine.getText(id, 'body')!.length
    if (keepFirst && start.offset < size) ops.push({ kind: 'text.delta', id, slot: 'body', delta: deltaForRange(start.offset, size, []) })
    if (keepFirst) for (const child of engine.iterateChildren(id)) ops.push({ kind: 'block.delete', id: child })
    if (keepLast && end.offset) ops.push({ kind: 'text.delta', id: end.blockId, slot: 'body', delta: [{ delete: end.offset }] })
  }
  if (whole) {
    const before = engine.getChildAt(parent, engine.getChildRank(parent, list.id)! + 1) ?? null
    ops.push({ kind: 'block.delete', id: list.id })
    return { parent, before }
  }
  const reuse = same && join && from < until ? id : undefined
  if (!reuse) for (const item of engine.iterateChildren(list.id, from, until - from)) ops.push({ kind: 'block.delete', id: item })
  if (join) return { parent, join: list.id, before: engine.getChildAt(list.id, until) ?? null, reuse }
  return { parent, before: splitAround(engine, list, parent, from, until, newId, ops) }
}

/** 在最终插入位置找可见的后文。段中粘贴时，右半段可能还只存在于这批操作里。 */
export function afterFoldedCode(engine: DocumentReader, operations: Operation[], id: string, newId: () => string): Point {
  const code = operations.findLast(op => op.kind === 'block.insert' && op.record.id === id)
  if (code?.kind !== 'block.insert') throw new Error('无法确定折叠代码块的插入位置')
  const { parent, before } = code
  if (before && (engine.getBlock(before)?.type === 'paragraph' ||
      operations.some(op => op.kind === 'block.split' && op.newId === before))) {
    return { blockId: before, slot: 'body', offset: 0, assoc: 1 }
  }
  const blockId = newId()
  operations.push({ kind: 'block.insert', parent, before, record: { id: blockId, type: 'paragraph', attrs: {} } })
  return { blockId, slot: 'body', offset: 0, assoc: 1 }
}

export function pasteBlocks(engine: DocumentReader, start: Point | undefined, end: Point | undefined,
  rows: PasteRow[], lines: readonly (readonly Run[])[], newId: () => string,
  appendChildren?: (index: number, itemId: string, operations: Operation[]) => void,
  insertion?: { parent: string; before: string | null }, readCodeTheme?: CodeThemeReader,
  extraCodeFields?: CodeFieldAdapter): BrowserEdit | undefined {
  const slot = engine.schema.slot('list-item', 'body')
  if (!lines.length || rows.length !== lines.length) return
  const operations: Operation[] = []
  // 手柄粘贴仅指定兄弟位置，不切割光标所在段落。
  if (insertion && (start || end)) return
  const kind = insertion ? 'blocks' : blockPasteTarget(engine, start, end)
  if (kind === 'text') return
  let target: ListTarget | undefined
  if (!start || !end) target = insertion ?? { parent: engine.rootId, before: null }
  else if (kind === 'blocks') target = paragraphTarget(engine, start, end, newId, operations,
    rows[0] === 'paragraph' ? lines[0] : undefined, rows.at(-1) === 'paragraph' ? lines.at(-1) : undefined)
  else if (rows.every(isListRow)) target = listTarget(engine, start, end, rows, newId, operations)
  if (!target) return
  const { parent, before, join, reuse, childBefore, nested } = target
  const from = start && rows[0] === 'paragraph' ? 1 : 0
  const until = rows.length - Number(!!target.trailing)
  let base = 0
  for (let id = parent; id !== engine.rootId; id = engine.getParent(id)!) base++
  let cost = operations.length + until - from - Number(!!join) - Number(!!reuse) - Number(!!nested)
  checkPasteSize(engine, cost, base + 1)
  for (const row of rows) {
    if (row !== 'paragraph' && !isListRow(row) && row.type === 'table') {
      if (!engine.schema.slot('table-cell', 'body') || !engine.schema.get('table') || !engine.schema.get('table-row')) return
      cost += row.cells.length * (1 + row.cells[0].length)
      checkPasteSize(engine, cost, base + 3)
    }
    if (!isListRow(row)) continue
    if (!slot || !engine.schema.get('list')) return
    if (row.list) cost++
    checkPasteSize(engine, cost, base + 2 * (row.depth + 1))
  }
  const parents: string[] = []
  const items: string[] = []
  let cursor: Point
  for (let index = from; index < until; index++) {
    const row = rows[index]
    if (!isListRow(row)) {
      if (row !== 'paragraph' && row.type === 'table') {
        const colWidths = row.cells[0].map(() => defaultColumnWidth)
        cursor = insertTableAt(engine, parent, { rows: row.cells, colWidths }, before, newId, op => operations.push(op), row.align)
        continue
      }
      const type = row === 'paragraph' ? 'paragraph' : row.type
      const body = engine.schema.slot(type, 'body')
      if (!body) return
      const id = newId()
      const attrs: Record<string, string | number | boolean> = {}
      if (row !== 'paragraph') {
        if (row.type === 'heading') attrs.level = row.level
        if (row.type === 'code') {
          Object.assign(attrs, codeFields(row, readCodeTheme, extraCodeFields))
        } else {
          if (row.align) attrs.align = row.align
          if (row.indent) attrs.indent = row.indent
          if (row.type === 'paragraph' && row.blockUnderline) attrs.blockUnderline = true
        }
      }
      const initialText = fitClipboardLine(lines[index], body, documentFontScope(engine))
      operations.push({ kind: 'block.insert', parent, before, initialText, record: { id, type, attrs } })
      cursor = { blockId: id, slot: 'body', offset: runLength(initialText), assoc: 1 }
      continue
    }
    const initialText = fitClipboardLine(lines[index], slot, documentFontScope(engine))
    const { depth, list, checked } = row
    if (!depth && join) parents[0] = join
    else if (nested?.index === index) parents[depth] = nested.id
    else if (list) {
      const attrs = typeof list === 'object' ? { ordered: true, start: list.start,
        ...(list.numberingStyle && { numberingStyle: list.numberingStyle }) } : listAttrs(list === 'task' ? 'task' : false)
      const id = newId()
      const nestedBefore = depth === 1 ? childBefore ?? null : null
      operations.push({ kind: 'block.insert', parent: depth ? items[depth - 1] : parent, before: depth ? nestedBefore : before,
        record: { id, type: 'list', attrs } })
      parents[depth] = id
    }
    const id = !index && reuse ? reuse : newId()
    items[depth] = id
    if (!index && reuse) {
      const size = engine.getText(id, 'body')!.length
      if (size || initialText.length) operations.push({ kind: 'text.delta', id, slot: 'body', delta: deltaForRange(0, size, initialText) })
      const attrs = engine.getBlock(id)!.attrs
      if (row.align && row.align !== attrs.align) {
        operations.push({ kind: 'block.setAttrs', id, patch: { set: { align: row.align } } })
      }
      if (blockUnderline(attrs, engine.blockStyles) !== !!row.blockUnderline) {
        operations.push({ kind: 'block.setAttrs', id, patch: underlinePatch(attrs, !!row.blockUnderline, engine.blockStyles) })
      }
      if (checked !== undefined && engine.getAttr(id, 'taskChecked') !== checked) {
        operations.push({ kind: 'block.setAttrs', id, patch: { set: { taskChecked: checked } } })
      }
    } else {
      const nestedBefore = nested && nested.id === parents[depth] ? nested.before : null
      operations.push({ kind: 'block.insert', parent: parents[depth], before: !depth && join ? before : nestedBefore, initialText,
        record: { id, type: 'list-item', attrs: { ...(checked !== undefined && { taskChecked: checked }),
          ...(row.align && { align: row.align }), ...(row.blockUnderline && { blockUnderline: true }) } } })
    }
    appendChildren?.(index, id, operations)
    cursor = { blockId: id, slot: 'body', offset: runLength(initialText), assoc: 1 }
  }
  // 目标后面已有正文或未选中的后半段时不追加文末输入位置。
  const last = rows.at(-1)!
  if (last !== 'paragraph' && !isListRow(last) && engine.schema.slot('paragraph', 'body')) {
    if (last.type === 'code' && last.collapsed) cursor = afterFoldedCode(engine, operations, cursor!.blockId, newId)
    else if (parent === engine.rootId && !before && (last.type === 'quote' || last.type === 'code')) {
      operations.push({ kind: 'block.insert', parent, before: null, record: { id: newId(), type: 'paragraph', attrs: {} } })
    }
  }
  checkPasteSize(engine, operations.length)
  return { operations, cursor: target.trailing ?? cursor! }
}
