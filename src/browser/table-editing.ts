import type { DocumentReader, Operation } from '../core/index.ts'
import { tableWidths } from '../table-widths.ts'
import { cellFormat } from '../codec/table-format.ts'
import { blockTextBoundary, deltaForRange, type BrowserEdit, type LogicalSelection } from './editing.ts'
import { checkBudget } from './table-budget.ts'
import {
  cellEndpoints, cellEntry, columnGroup, independentRow, readTable, selectedTable, tableGrid, type Cell, type Grid,
} from './table-grid.ts'
import { moveAdjacent } from './table-move.ts'

export {
  cellEntry, columnGroup, expandedLine, independentRow, owningCell, readTable, tableColumn, type Cell,
} from './table-grid.ts'
export { planTableMove } from './table-move.ts'

export type TableCommand = 'rowBefore' | 'rowAfter' | 'columnBefore' | 'columnAfter' | 'deleteRow' | 'deleteColumn'
  | 'moveRowUp' | 'moveRowDown' | 'moveColumnLeft' | 'moveColumnRight'
  | 'mergeRow' | 'mergeColumn'
  | 'mergeRight' | 'mergeDown' | 'mergeSelection' | 'split' | 'deleteTable' | 'toggleHeaderRow' | 'toggleHeaderColumn'

export interface TableCellFormat {
  readonly type: 'table-cell'
  readonly align?: 'left' | 'center' | 'right' | 'justify' | null
  readonly verticalAlign?: 'top' | 'middle' | 'bottom' | null
  readonly background?: string | null
}

/** 单格不展开网格。多格按合并命令的可见坐标计算，原生多段间的空隙不包含在内。 */
export function tableFormatOperations(engine: DocumentReader, selections: readonly LogicalSelection[],
  format: TableCellFormat): Operation[] | undefined {
  const keys = (['align', 'verticalAlign', 'background'] as const).filter(key => format[key] !== undefined)
  const valid = cellFormat(format)
  if (!keys.length || keys.some(key => format[key] !== null && valid[key] === undefined)) return
  const ids = new Set<string>()
  let table: string | undefined
  let grid: Grid | undefined
  for (const selection of selections) {
    const endpoints = cellEndpoints(engine, selection)
    if (!endpoints) return
    const { anchor, focus } = endpoints
    for (const point of [anchor, focus]) {
      if (point.slot !== 'body') return
      const parent = engine.getParent(point.blockId)
      const owner = parent && engine.getParent(parent)
      if (!owner || table && table !== owner) return
      table = owner
    }
    if (anchor.blockId === focus.blockId) {
      ids.add(anchor.blockId)
      continue
    }
    grid ??= readTable(engine, anchor.blockId)
    if (!grid) return
    const a = grid.cells.find(cell => cell.id === anchor.blockId)
    const b = grid.cells.find(cell => cell.id === focus.blockId)
    if (!a || !b) return
    // 整表末行的右端可能由上一行的跨行格覆盖，最后一个实际格不一定在最右列。
    const [start, end] = a === grid.cells[0] ? [anchor, focus] : [focus, anchor]
    if (selection.anchor.blockId === anchor.blockId && selection.focus.blockId === focus.blockId &&
        start.blockId === grid.cells[0].id && !start.offset && end.blockId === grid.cells.at(-1)?.id &&
        end.offset === engine.getText(end.blockId, 'body')?.length) {
      for (const cell of grid.cells) ids.add(cell.id)
      continue
    }
    const left = Math.min(a.left, b.left), right = Math.max(a.right, b.right)
    const top = Math.min(a.top, b.top), bottom = Math.max(a.bottom, b.bottom)
    for (const c of grid.cells) {
      if (c.left < right && c.right > left && c.top < bottom && c.bottom > top) ids.add(c.id)
    }
  }
  if (!ids.size) return
  const operations: Operation[] = []
  for (const id of ids) {
    const attrs = engine.getBlock(id)!.attrs
    const set: Record<string, string> = {}
    const unset: string[] = []
    for (const key of keys) {
      const value = format[key]
      if (value === null) {
        if (attrs[key] !== undefined) unset.push(key)
      } else if (value !== undefined && attrs[key] !== value) set[key] = value
    }
    if (!unset.length && !Object.keys(set).length) continue
    operations.push({ kind: 'block.setAttrs', id, patch: { set, unset } })
    checkBudget(engine, operations)
  }
  return operations
}

function deleteTable(engine: DocumentReader, id: string, newId: () => string): BrowserEdit | undefined {
  const parent = engine.getParent(id)
  if (!parent) return
  const rank = engine.getChildRank(parent, id)
  if (rank === undefined) return
  const next = engine.getChildAt(parent, rank + 1)
  const target = next ?? (rank > 0 ? engine.getChildAt(parent, rank - 1) : undefined)
  const operations: Operation[] = [{ kind: 'block.delete', id }]
  const cursor = target && blockTextBoundary(engine, target, 1)
  if (cursor) return { operations, cursor }
  // 删除唯一表格或相邻块没有文字落点时，在原位保留可输入的段落。
  const blockId = newId()
  operations.push({ kind: 'block.insert', parent, before: next ?? null, record: { id: blockId, type: 'paragraph', attrs: {} } })
  checkBudget(engine, operations)
  return { operations, cursor: { blockId, slot: 'body', offset: 0, assoc: 1 } }
}

/** 边界编号从 0 到可见行列数，合并格内部的边界也可插入。 */
export function insertTableLineAt(engine: DocumentReader, tableId: string, axis: 'row' | 'column',
  boundary: number, newId: () => string): BrowserEdit | undefined {
  if (!Number.isSafeInteger(boundary) || boundary < 0 || (axis !== 'row' && axis !== 'column')) return
  const grid = tableGrid(engine, tableId)
  if (!grid || boundary > (axis === 'row' ? grid.rows.length : grid.columns)) return
  return insertLine(engine, grid, axis, boundary, newId)
}

function insertLine(engine: DocumentReader, grid: Grid, axis: 'row' | 'column', boundary: number,
  newId: () => string, source?: Cell): BrowserEdit | undefined {
  const { table, rows, columns, cells } = grid
  const row = axis === 'row'
  if (!row && columns >= 256) return
  const covered = new Uint8Array(row ? columns : rows.length)
  const patches: Operation[] = []
  let remaining = covered.length
  let fallback: string | undefined
  for (const cell of cells) {
    const start = row ? cell.top : cell.left
    const end = row ? cell.bottom : cell.right
    if (start >= boundary || end <= boundary) continue
    if (row && end - start >= 100_000) return
    const from = row ? cell.left : cell.top
    const to = row ? cell.right : cell.bottom
    covered.fill(1, from, to)
    remaining -= to - from
    if (!from) fallback = cell.id
    const set = { [row ? 'rowSpan' : 'colSpan']: end - start + 1 }
    patches.push({ kind: 'block.setAttrs', id: cell.id, patch: { set } })
    checkBudget(engine, 1 + patches.length)
  }
  // 一次插行或改列数，每个跨界锚点只扩一次，再按未覆盖位置补格。
  checkBudget(engine, 1 + patches.length + remaining)
  const operations: Operation[] = []
  const rowId = row ? newId() : undefined
  if (rowId !== undefined) {
    operations.push({ kind: 'block.insert', parent: table, before: rows[boundary]?.id ?? null,
      record: { id: rowId, type: 'table-row', attrs: {} } })
  } else {
    const widths = tableWidths(engine.getBlock(table)!.attrs, engine.blockStyles)
    widths?.splice(boundary, 0, widths[source?.left ?? Math.max(0, boundary - 1)])
    const set = { columns: columns + 1, ...(widths && { colWidths: widths }) }
    operations.push({ kind: 'block.setAttrs', id: table, patch: { set } })
  }
  for (const patch of patches) operations.push(patch)
  const preferred = row ? source?.left : source?.top
  let target: string | undefined
  for (let i = 0; i < covered.length; i++) {
    if (covered[i]) continue
    const id = newId()
    const parent = rowId ?? rows[i].id
    const before = row ? null : rows[i].anchors.find(cell => cell.left >= boundary)?.id ?? null
    operations.push({ kind: 'block.insert', parent, before, record: { id, type: 'table-cell', attrs: {} } })
    if (target === undefined || preferred === i) target = id
  }
  // 全覆盖行允许没有物理格。此时选中穿过边界的第一个合并格。
  const blockId = target ?? (fallback && cellEntry(engine, fallback))
  if (blockId) return { operations, cursor: { blockId, offset: 0, slot: 'body', assoc: 1 } }
}

export function editTable(engine: DocumentReader, selection: LogicalSelection, command: TableCommand,
  newId: () => string, move: boolean): (BrowserEdit & { preserveSelection?: true }) | undefined {
  const endpoints = cellEndpoints(engine, selection)
  if (!endpoints) return
  const { anchor, focus } = endpoints
  if (command === 'deleteTable' || command === 'toggleHeaderRow' || command === 'toggleHeaderColumn') {
    const table = selectedTable(engine, endpoints)
    if (!table) return
    if (command === 'deleteTable') return deleteTable(engine, table.id, newId)
    const key = command === 'toggleHeaderRow' ? 'headerRow' : 'headerColumn'
    return {
      operations: [{ kind: 'block.setAttrs', id: table.id, patch: { set: { [key]: table.attrs[key] !== true } } }],
      cursor: selection.focus, preserveSelection: true,
    }
  }
  if (command !== 'mergeSelection' && anchor.blockId !== focus.blockId) return
  if (command === 'mergeRow' || command === 'mergeColumn') {
    const line = command === 'mergeRow' ? independentRow(engine, focus.blockId) : columnGroup(engine, focus.blockId)
    if (!line || line.ids.length < 2 || (command === 'mergeColumn' && line.colSpan !== 1)) return
    return mergeCells(engine, line.ids, line.rowSpan, line.colSpan, move, newId)
  }
  const grid = readTable(engine, focus.blockId)
  if (!grid) return
  const { table, columns, rows, cells, at } = grid
  const cell = cells.find(c => c.id === focus.blockId)
  if (!cell) return
  if (command === 'moveRowUp' || command === 'moveRowDown' || command === 'moveColumnLeft' || command === 'moveColumnRight') {
    const vertical = command === 'moveRowUp' || command === 'moveRowDown'
    const movement = moveAdjacent(engine, grid, cell, vertical, command === 'moveRowDown' || command === 'moveColumnRight')
    if (!movement) return
    return { operations: movement, cursor: selection.focus, preserveSelection: true }
  }
  if (command === 'rowBefore' || command === 'rowAfter') {
    return insertLine(engine, grid, 'row', command === 'rowBefore' ? cell.top : cell.bottom, newId, cell)
  }
  if (command === 'columnBefore' || command === 'columnAfter') {
    return insertLine(engine, grid, 'column', command === 'columnBefore' ? cell.left : cell.right, newId, cell)
  }
  const operations: Operation[] = []
  const finish = (id: string): BrowserEdit => ({ operations, cursor: { blockId: cellEntry(engine, id), offset: 0, slot: 'body', assoc: 1 } })
  const resize = (id: string, set: Record<string, number>) => {
    operations.push({ kind: 'block.setAttrs', id, patch: { set } })
    checkBudget(engine, operations)
  }
  const beforeColumn = (y: number, x: number) => rows[y].anchors.find(c => c.left >= x)?.id ?? null
  const insertCell = (parent: string, before: string | null) => {
    const id = newId()
    operations.push({ kind: 'block.insert', parent, before, record: { id, type: 'table-cell', attrs: {} } })
    checkBudget(engine, operations)
    return id
  }
  if (command === 'deleteRow') {
    if (rows.length === 1) return
    const y = cell.top
    for (const c of cells) {
      if (c.top > y || c.bottom <= y || c.bottom - c.top === 1) continue
      resize(c.id, { rowSpan: c.bottom - c.top - 1 })
      // 先迁移仍覆盖下一行的起始格，避免连同父行一起删除正文和锚点。
      if (c.top === y) operations.push({ kind: 'block.move', id: c.id, parent: rows[y + 1].id,
        before: beforeColumn(y + 1, c.left), expectedParent: rows[y].id })
    }
    operations.push({ kind: 'block.delete', id: rows[y].id })
    return finish(at(y + 1 < rows.length ? y + 1 : y - 1, cell.left)!.id)
  }
  if (command === 'deleteColumn') {
    if (columns === 1) return
    const x = cell.left
    const widths = tableWidths(engine.getBlock(table)!.attrs, engine.blockStyles)
    widths?.splice(x, 1)
    const set = { columns: columns - 1, ...(widths && { colWidths: widths }) }
    operations.push({ kind: 'block.setAttrs', id: table, patch: { set } })
    for (const c of cells) {
      if (c.left > x || c.right <= x) continue
      if (c.right - c.left === 1) operations.push({ kind: 'block.delete', id: c.id })
      else resize(c.id, { colSpan: c.right - c.left - 1 })
      checkBudget(engine, operations)
    }
    return finish(at(cell.top, x + 1 < columns ? x + 1 : x - 1)!.id)
  }
  if (command === 'split') {
    const area = (cell.bottom - cell.top) * (cell.right - cell.left)
    if (area === 1 || area > engine.limits.maxOperations) return
    resize(cell.id, { rowSpan: 1, colSpan: 1 })
    for (let y = cell.top; y < cell.bottom; y++) {
      const before = beforeColumn(y, cell.right)
      for (let x = cell.left; x < cell.right; x++) {
        if (y !== cell.top || x !== cell.left) insertCell(rows[y].id, before)
      }
    }
    return finish(cell.id)
  }
  if (command !== 'mergeRight' && command !== 'mergeDown' && command !== 'mergeSelection') return
  const end = command === 'mergeRight' ? at(cell.top, cell.right)
    : command === 'mergeDown' ? at(cell.bottom, cell.left) : cells.find(c => c.id === anchor.blockId)
  if (!end || end === cell) return
  if (command === 'mergeRight' && (end.top !== cell.top || end.bottom !== cell.bottom)) return
  if (command === 'mergeDown' && (end.left !== cell.left || end.right !== cell.right)) return
  const left = Math.min(cell.left, end.left), right = Math.max(cell.right, end.right)
  const top = Math.min(cell.top, end.top), bottom = Math.max(cell.bottom, end.bottom)
  const inside = cells.filter(c => c.left < right && c.right > left && c.top < bottom && c.bottom > top)
  if (inside.some(c => c.left < left || c.right > right || c.top < top || c.bottom > bottom)) return
  return mergeCells(engine, inside.map(c => c.id), bottom - top, right - left, move, newId)
}

export function mergeCells(engine: DocumentReader, ids: readonly string[], rowSpan: number, colSpan: number,
  move: boolean, newId?: () => string): BrowserEdit | undefined {
  const first = ids[0]
  const operations: Operation[] = [{ kind: 'block.setAttrs', id: first, patch: { set: { rowSpan, colSpan } } }]
  checkBudget(engine, operations)
  let offset = engine.getText(first, 'body')!.length
  const mixed = ids.some(id => engine.getChildCount(id) > 0)
  let cursor = cellEntry(engine, first)
  let needsEntry = !offset && !engine.getChildCount(first)
  for (let i = 1; i < ids.length; i++) {
    const id = ids[i]
    const text = engine.getText(id, 'body')!
    if (text.length) {
      let target = first
      if (mixed) {
        // 子块总是在正文槽之后。继续拼接首格正文会把后续内容挪到已有子块之前。
        if (!newId || !engine.schema.require('table-cell').children?.allowed?.includes('paragraph')) return
        target = newId()
        operations.push({ kind: 'block.insert', parent: first, before: null, record: { id: target, type: 'paragraph', attrs: {} } })
        if (needsEntry) cursor = target
        needsEntry = false
        offset = 0
      } else if (offset) {
        operations.push({ kind: 'text.delta', id: first, slot: 'body', delta: [{ retain: offset }, { insert: '\n' }] })
        offset++
      }
      if (move) operations.push({ kind: 'text.move', source: { blockId: id, slot: 'body', from: 0, to: text.length },
        destination: { blockId: target, slot: 'body', offset } })
      else operations.push({ kind: 'text.delta', id: target, slot: 'body', delta: deltaForRange(offset, offset, text.toRuns()) })
      offset += text.length
    }
    if (mixed) for (const child of engine.iterateChildren(id)) {
      if (needsEntry && cellEntry(engine, id) === child) cursor = child
      needsEntry = false
      operations.push({ kind: 'block.move', id: child, expectedParent: id, parent: first, before: null })
      checkBudget(engine, operations)
    }
    operations.push({ kind: 'block.delete', id })
    checkBudget(engine, operations)
  }
  return { operations, cursor: { blockId: cursor, offset: 0, slot: 'body', assoc: 1 } }
}
