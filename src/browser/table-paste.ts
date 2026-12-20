import type { BrowserTextStyles } from './runtime-configuration.ts'
import { insertChildren } from './clipboard-children.ts'
import type { DocumentReader, Operation, Point } from '../core/index.ts'
import { fitClipboard, readTableClipboard, type ClipboardTable } from './clipboard.ts'
import { documentFontScope } from '../codec/font.ts'
import { orderedSelection, pasteBlockBefore, type BrowserEdit, type LogicalSelection } from './editing.ts'
import { fillTable, pasteCursor } from './table-fill.ts'

export function insertTableAt(engine: DocumentReader, container: string, clipboard: ClipboardTable, before: string | null,
  newId: () => string, add: (op: Operation) => void, align?: (string | null)[]) {
  const width = clipboard.rows.reduce((max, row) => Math.max(max, row.length), 0)
  const table = newId()
  const attrs = { columns: width, ...(clipboard.colWidths && { colWidths: clipboard.colWidths }),
    ...(clipboard.headerRow && { headerRow: true }), ...(clipboard.headerColumn && { headerColumn: true }) }
  add({ kind: 'block.insert', parent: container, before, record: { id: table, type: 'table', attrs } })
  const slot = engine.schema.slot('table-cell', 'body')
  let first: Point | undefined
  for (const [y, row] of clipboard.rows.entries()) {
    const parent = newId()
    add({ kind: 'block.insert', parent: table, before: null, record: { id: parent, type: 'table-row', attrs: {} } })
    const values = fitClipboard(row, slot, documentFontScope(engine))
    for (let x = 0; x < width; x++) {
      const index = y * width + x
      if (clipboard.covered?.has(index)) continue
      const id = newId()
      const initialText = values[x]
      const attrs = { ...clipboard.spans?.get(index), ...clipboard.formats?.get(index), ...(align && !y && { header: true }),
        ...(align?.[x] && { align: align[x] }) }
      add({ kind: 'block.insert', parent, before: null, record: { id, type: 'table-cell', attrs },
        ...(initialText?.length && { initialText }) })
      const child = insertChildren(engine, id, 'table-cell', clipboard.children?.get(index), newId, add)
      if (!index) first = pasteCursor(id, initialText, child)
    }
  }
  if (!first) throw new Error('表格缺少首个单元格。')
  return first
}

function acceptsNestedTable(engine: DocumentReader, parent: string, split: boolean): boolean {
  const children = engine.schema.require(engine.getBlock(parent)!.type).children
  if (!children || children.allowed && !children.allowed.includes('table')) return false
  if (children.max !== undefined && engine.getChildCount(parent) + (split ? 2 : 1) > children.max) return false
  // 单元格内的自定义容器可能独立允许表格，仍须检查整条祖先路径。
  for (let id: string | undefined = parent; id; id = engine.getParent(id)) {
    if (engine.getBlock(id)?.type === 'table-cell') return false
  }
  return true
}

/** 先规划整个矩形，最后由运行时一次提交。坐标以可见列为准，不依赖已挂载的行。 */
export function pasteTable(engine: DocumentReader, document: Document, data: DataTransfer,
  selection: LogicalSelection | undefined, newId: () => string,
  line?: { axis: 'row' | 'column' | 'table' | 'rectangle'; colSpan: number; rowSpan: number
    first?: LogicalSelection; ids?: ReadonlySet<string> }, fragment?: string, styles?: BrowserTextStyles, internal?: string, fill = fillTable): BrowserEdit | undefined {
  const root = engine.rootId
  const rectangle = line?.axis === 'rectangle' ? line : undefined
  if (rectangle?.first) selection = rectangle.first
  const [start, end] = selection ? orderedSelection(engine, selection) : []
  const type = start && engine.getBlock(start.blockId)?.type
  const container = start ? engine.getParent(start.blockId) : root
  if (!container) return
  if (rectangle && type !== 'table-cell') return
  if (start && end) {
    if (start.slot !== 'body' || end.slot !== 'body') return
    if (type !== 'table-cell') {
      if (type !== 'paragraph' || start.blockId !== end.blockId || engine.getChildCount(start.blockId)) return
      if (container !== root && !acceptsNestedTable(engine, container,
        start.offset > 0 && end.offset < engine.getText(start.blockId, 'body')!.length)) return
    }
  } else if (engine.getChildCount(root)) return
  const slot = engine.schema.slot('table-cell', 'body')
  if (!slot || !engine.schema.get('table') || !engine.schema.get('table-row')) return
  const limit = engine.limits.maxOperations
  const clipboard = readTableClipboard(document, data, limit, newId, type === 'table-cell', line?.axis, fragment ?? internal, styles)
  if (!clipboard) return
  const matrix = clipboard.rows
  const width = matrix.reduce((max, row) => Math.max(max, row.length), 0)
  const outside = () => new Error('粘贴数据超出所选矩形，请扩大选区或缩小粘贴范围。')
  if (rectangle && (width > rectangle.colSpan || matrix.length > rectangle.rowSpan)) throw outside()
  if (line?.axis === 'column' && width > line.colSpan) {
    throw new Error(line.colSpan === 1 ? '当前只选中一列，请粘贴单列数据或先取消整列选择。' : '粘贴数据超出所选列，请先取消整列选择。')
  }
  if (line?.axis === 'row' && matrix.length > line.rowSpan) throw new Error('粘贴数据超出所选行，请先取消整行选择。')
  const tooLarge = () => new Error('粘贴表格过大，请缩小范围。')
  if (width * matrix.length > limit) throw tooLarge()
  if (type === 'table-cell' && start && end) {
    return fill(engine, clipboard, start, end, newId, { width, rectangle, external: fragment !== undefined })
  }
  const operations: Operation[] = []
  const add = (op: Operation) => {
    if (operations.length >= limit) throw tooLarge()
    operations.push(op)
  }
  let before = pasteBlockBefore(engine, start, end, newId, add)
  const cursor = insertTableAt(engine, container, clipboard, before, newId, add)
  if (!clipboard.csv) return { operations, cursor }
  // CSV 转换后在表外继续写作。整段选中时，删除计划已将原段清空，可以直接复用。
  const empty = before && engine.getBlock(before)?.type === 'paragraph' && !engine.getChildCount(before) &&
    engine.getText(before, 'body')!.length === (before === start?.blockId ? end!.offset : 0)
  if (!empty) {
    const children = engine.schema.require(engine.getBlock(container)!.type).children
    const split = before && !engine.getBlock(before)
    if (!children || (children.allowed && !children.allowed.includes('paragraph')) ||
      engine.getChildCount(container) + (split ? 3 : 2) > (children.max ?? Infinity)) {
      throw new Error('当前位置无法在表格后插入空段落。')
    }
    const id = newId()
    add({ kind: 'block.insert', parent: container, before, record: { id, type: 'paragraph', attrs: {} } })
    before = id
  }
  return { operations, cursor: { blockId: before!, slot: 'body', offset: 0, assoc: 1 } }
}
