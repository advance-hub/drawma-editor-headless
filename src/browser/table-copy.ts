import { encodeClipboard } from './clipboard-session.ts'
import { copyChildren, plainText, type ClipboardRenderOptions } from './clipboard-children.ts'
import type { DocumentReader, RichTextSlice } from '../core/index.ts'
import { tableWidths } from '../table-widths.ts'
import { documentFont, portableRuns } from '../codec/font.ts'
import { cellFormat, cellStyle, type CellFormat } from '../codec/table-format.ts'
import type { ClipboardChild, EditorClipboard } from './clipboard.ts'
import { renderRun } from './dom-text.ts'
import { orderedSelection, selectedBlockIds, type LogicalSelection } from './editing.ts'
import { columnGroup, expandedLine, independentRow, mergeCells, owningCell, readTable, type Cell } from './table-editing.ts'
import { rectangle } from './table-rectangle.ts'

function cellRange(engine: DocumentReader, blockId: string): LogicalSelection {
  return {
    anchor: { blockId, slot: 'body', offset: 0, assoc: 1 },
    focus: { blockId, slot: 'body', offset: engine.getText(blockId, 'body')!.length, assoc: -1 },
  }
}

/** 整列和跨行选区按锚点读写，避免原生范围越界或漏掉被覆盖的位置。 */
function entireTable(engine: DocumentReader, id: string) {
  const grid = readTable(engine, id)
  if (!grid) return
  return { table: grid.table, cells: grid.cells, ids: grid.cells.map(cell => cell.id),
    rowSpan: grid.rows.length, colSpan: grid.columns }
}

export function selectTableLine(engine: DocumentReader, id: string, axis: 'row' | 'column' | 'table') {
  const line = axis === 'table' ? entireTable(engine, id) : axis === 'row' ? expandedLine(engine, id, axis) : columnGroup(engine, id)
  return selection(engine, id, axis, line)
}

export function selectTableRectangle(engine: DocumentReader, id: string, end: string, resolve = rectangle) {
  const anchor = owningCell(engine, id), focus = owningCell(engine, end)
  if (!anchor || !focus) return
  return selection(engine, anchor, 'rectangle', resolve(engine, anchor, focus))
}

function selection(engine: DocumentReader, id: string, axis: 'row' | 'column' | 'table' | 'rectangle',
  line: ReturnType<typeof entireTable> | ReturnType<typeof columnGroup>) {
  if (!line || line.rowSpan * line.colSpan > engine.limits.maxOperations) return
  const { table, ids, rowSpan, colSpan } = line
  // 边界按完整网格计算。合并格只在锚点绘制，虚拟行重挂也不依赖相邻 DOM。
  const edges = new Map<string, string>()
  const top = 'cells' in line ? line.cells[0].top : 0
  const left = 'cells' in line ? line.cells[0].left : 0
  for (const [i, cellId] of ids.entries()) {
    const cell = 'cells' in line ? line.cells[i] : { top: i, bottom: i + 1, left: 0, right: 1 }
    const outline = [cell.top === top && 'top', cell.bottom === top + rowSpan && 'bottom',
      cell.left === left && 'left', cell.right === left + colSpan && 'right'].filter(Boolean).join(' ')
    if (outline) edges.set(cellId, outline)
  }
  return {
    axis, rowSpan, colSpan, edges,
    ids: new Set(ids),
    hasChildren: () => ids.some(cell => engine.getChildCount(cell) > 0),
    native: cellRange(engine, id),
    first: cellRange(engine, ids[0]),
    ranges: () => ids.map(cell => cellRange(engine, cell)),
    merge: (move: boolean, newId?: () => string) => ids.length > 1 ? mergeCells(engine, ids, rowSpan, colSpan, move, newId) : undefined,
    copy(document: Document, intent: 'copy' | 'cut' = 'copy', options?: ClipboardRenderOptions) {
      if ('cells' in line) return copyCells(document, engine, table, line.cells, intent, options)
      const { index } = line
      const cells = ids.map((id, top) => ({ id, top, bottom: top + 1, left: index, right: index + 1 }))
      return copyCells(document, engine, table, cells, intent, options)
    },
  }
}

export function tableSelection(engine: DocumentReader, id: string, scope: 'row' | 'table'): LogicalSelection | undefined {
  let first: string | undefined, last: string | undefined
  if (scope === 'row') {
    const ids = independentRow(engine, id)?.ids
    first = ids?.[0]
    last = ids?.at(-1)
  } else {
    if (engine.getBlock(id)?.type !== 'table-cell') return
    const row = engine.getParent(id)
    const table = row && engine.getParent(row)
    if (!table) return
    // 首行必有锚点。末尾可能有完全被跨行格覆盖的空行。
    first = engine.getChildAt(engine.getChildAt(table, 0)!, 0)
    for (let i = engine.getChildCount(table) - 1; i >= 0; i--) {
      const tail = engine.getChildAt(table, i)!
      const count = engine.getChildCount(tail)
      if (count) {
        last = engine.getChildAt(tail, count - 1)
        break
      }
    }
  }
  if (!first || !last) return
  return {
    anchor: { blockId: first, slot: 'body', offset: 0, assoc: 1 },
    focus: { blockId: last, slot: 'body', offset: engine.getText(last, 'body')!.length, assoc: -1 },
  }
}

function tsvField(value: string) {
  return /["\t\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value
}

/** 线性复制可能缺少无文字的子块，不能据其结果决定是否允许跨格剪切。 */
export function crossesCellChildren(engine: DocumentReader, ranges: readonly LogicalSelection[]): boolean {
  if (!engine.schema.get('table-cell')?.children) return false
  return ranges.some(range => {
    if (ranges.length === 1 && range.anchor.blockId === range.focus.blockId) return false
    const [start, end] = orderedSelection(engine, range)
    for (const id of selectedBlockIds(engine, start, end)) {
      if (engine.getBlock(id)?.type === 'table-cell' && engine.getChildCount(id)) return true
    }
    return false
  })
}

/** 只处理原生范围确实覆盖的完整格。不能用两个端点推断一个更大的矩形。 */
export function copyTable(document: Document, engine: DocumentReader, ranges: readonly LogicalSelection[],
  options?: ClipboardRenderOptions): EditorClipboard | undefined {
  const first = ranges[0]
  if (!first || (ranges.length === 1 && first.anchor.blockId === first.focus.blockId)) return
  const grid = readTable(engine, first.anchor.blockId)
  if (!grid) return
  const selected = []
  let previous = -1
  for (const range of ranges) {
    const [start, end] = orderedSelection(engine, range)
    // 主槽末尾仍在子块之前。每个范围都需单独核对，显式选格直接走 copyCells。
    if (start.slot !== 'body' || end.slot !== 'body' || start.offset || engine.getChildCount(end.blockId) ||
        end.offset !== engine.getText(end.blockId, 'body')?.length) return
    let i = previous + 1
    while (i < grid.cells.length && grid.cells[i].id !== start.blockId) i++
    while (i < grid.cells.length) {
      const cell = grid.cells[i]
      selected.push(cell)
      if (cell.id === end.blockId) break
      i++
    }
    if (i === grid.cells.length) return
    previous = i
  }
  return copyCells(document, engine, grid.table, selected, 'copy', options)
}

function copyCells(document: Document, engine: DocumentReader, tableId: string, selected: readonly Cell[],
  intent: 'copy' | 'cut' = 'copy', options?: ClipboardRenderOptions): EditorClipboard | undefined {
  let top = Infinity, left = Infinity, bottom = 0, right = 0, area = 0
  for (const c of selected) {
    top = Math.min(top, c.top)
    bottom = Math.max(bottom, c.bottom)
    left = Math.min(left, c.left)
    right = Math.max(right, c.right)
    area += (c.bottom - c.top) * (c.right - c.left)
  }
  const columns = right - left
  if (area !== (bottom - top) * columns || area > engine.limits.maxOperations) return
  const lines = Array<RichTextSlice>(area).fill([])
  const fields = Array<string>(area).fill('')
  const children: [number, ClipboardChild[]][] = []
  const family = documentFont(engine)
  const spans: number[][] = []
  const formats: [number, CellFormat][] = []
  const table = document.createElement('table')
  const attrs = engine.getBlock(tableId)!.attrs
  const headerRow = top === 0 && attrs.headerRow === true
  const headerColumn = left === 0 && attrs.headerColumn === true
  const colWidths = tableWidths(attrs, engine.blockStyles)?.slice(left, right)
  if (colWidths) {
    const group = table.appendChild(document.createElement('colgroup'))
    for (const width of colWidths) group.appendChild(document.createElement('col')).setAttribute('width', String(width))
  }
  const rows = Array.from({ length: bottom - top }, () => table.appendChild(document.createElement('tr')))
  let restoreCost = 0
  for (const cell of selected) {
    const index = (cell.top - top) * columns + cell.left - left
    const runs = portableRuns(engine, cell.id, 'body', engine.getText(cell.id, 'body')!.toRuns(), family)
    lines[index] = runs
    const source = engine.getBlock(cell.id)!.attrs
    const scope = headerRow && cell.top === 0 ? 'col' : headerColumn && cell.left === 0 ? 'row' : undefined
    const format = cellFormat(source, scope, engine.blockStyles, document)
    const td = rows[cell.top - top].appendChild(document.createElement(format.header ? 'th' : 'td'))
    if (format.header) td.scope = format.headerScope ?? 'col'
    const css = cellStyle(format)
    if (css) td.setAttribute('style', css)
    // 内部片段单独保存位置开关，取消开关后仍能恢复显式表头。
    const original = scope ? cellFormat(source, undefined, engine.blockStyles, document) : format
    if (original.header || css) formats.push([index, original])
    const height = cell.bottom - cell.top, width = cell.right - cell.left
    if (height > 1 || width > 1) spans.push([index, height, width])
    if (height > 1) td.rowSpan = height
    if (width > 1) td.colSpan = width
    const content = td.appendChild(document.createElement('span'))
    content.style.whiteSpace = 'pre-wrap'
    for (const run of runs) content.append(renderRun(document, run, options?.textStyles))
    const plain = runs.length ? [plainText(runs)] : []
    if (engine.getChildCount(cell.id)) {
      const nodes = copyChildren(engine, cell.id, td, family, plain, options)
      children.push([index, nodes])
      restoreCost += nodes.length
    }
    // 清空只删直属子块，粘回却要逐块新建。跨格累计，避免剪走之后连原位粘贴也超过上限。
    if (runs.length) restoreCost++
    if (css) restoreCost++
    if (intent === 'cut' && restoreCost > engine.limits.maxOperations) throw new Error('剪切内容过多，请缩小选择范围。')
    fields[index] = tsvField(plain.join('\n'))
  }
  const text = rows.map((_, i) => fields.slice(i * columns, (i + 1) * columns).join('\t')).join('\n')
  const layout = { columns, spans, colWidths, formats: formats.length ? formats : undefined,
    children: children.length ? children : undefined,
    ...(headerRow && { headerRow }), ...(headerColumn && { headerColumn }) }
  return { text, html: table.outerHTML, fragment: encodeClipboard({ version: 1, lines, table: layout }, options?.session, document, options?.textStyles),
    ...(children.length && { hasCellChildren: true as const }) }
}
