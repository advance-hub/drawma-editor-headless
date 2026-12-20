import type { DocumentReader, Operation, Point, Run } from '../core/index.ts'
import { documentFontScope } from '../codec/font.ts'
import { cellAppearance } from '../codec/table-format.ts'
import { fitClipboard, type ClipboardTable } from './clipboard.ts'
import type { insertChildren } from './clipboard-children.ts'
import { deltaForRange, runLength, type BrowserEdit } from './editing.ts'
import { readTable } from './table-grid.ts'

// 首行全部来自子段落时，单元格本身的空槽没有可见高度。续写落到首段末尾。
export function pasteCursor(cell: string, runs: readonly Run[], first: ReturnType<typeof insertChildren>): Point {
  if (!runs.length && first && (first.type === 'paragraph' || first.type === 'heading')) {
    return { blockId: first.id, slot: 'body', offset: runLength(first.body), assoc: 1 }
  }
  return { blockId: cell, slot: 'body', offset: runLength(runs), assoc: 1 }
}

export interface FillOptions {
  width: number
  rectangle?: { ids?: ReadonlySet<string> }
  external: boolean
}

// 基础表格只接收能装入原有平面网格的内容。规划失败时一律不提交。
export function fillTable(engine: DocumentReader, clipboard: ClipboardTable, start: Point, end: Point,
  _newId: () => string, { width, rectangle, external }: FillOptions): BrowserEdit | undefined {
  const grid = readTable(engine, start.blockId)
  if (!grid) return
  const a = grid.cells.find(cell => cell.id === start.blockId)
  const b = grid.cells.find(cell => cell.id === end.blockId)
  if (!a || !b) throw new Error('请在同一张表格内粘贴。')
  const top = Math.min(a.top, b.top), left = Math.min(a.left, b.left)
  const bottom = top + clipboard.rows.length, right = left + width
  if (clipboard.covered?.size || clipboard.children?.size || right > grid.columns || bottom > grid.rows.length) {
    throw new Error('请在已有表格范围内粘贴普通单元格。')
  }
  const scope = documentFontScope(engine)
  const slot = engine.schema.slot('table-cell', 'body')
  const values = clipboard.rows.map(row => fitClipboard(row, slot, scope))
  const operations: Operation[] = []
  let cursor: Point | undefined
  for (const cell of grid.cells) {
    if (cell.top >= bottom || cell.bottom <= top || cell.left >= right || cell.right <= left) continue
    if (cell.bottom - cell.top > 1 || cell.right - cell.left > 1 || engine.getChildCount(cell.id) ||
        (rectangle?.ids && !rectangle.ids.has(cell.id))) throw new Error('粘贴范围需要完整的普通单元格。')
    const x = cell.left - left, y = cell.top - top
    // 不等宽 TSV 中，缺列代表没有提供该字段。只有显式空字段才清空对应格。
    const runs = values[y][x]
    if (!runs) continue
    const format = external && clipboard.formats?.get(y * width + x)
    const style = format && cellAppearance(format)
    if (style) operations.push({ kind: 'block.setAttrs', id: cell.id, patch: { set: style } })
    const length = engine.getText(cell.id, 'body')!.length
    if (length || runs.length) operations.push({ kind: 'text.delta', id: cell.id, slot: 'body', delta: deltaForRange(0, length, runs) })
    if (operations.length > engine.limits.maxOperations) throw new Error('粘贴表格过大，请缩小范围。')
    if (!x && !y) cursor = pasteCursor(cell.id, runs, undefined)
  }
  if (cursor) return { operations, cursor }
}
