import type { BlockRecord, DocumentReader } from '../core/index.ts'
import type { LogicalSelection } from './editing.ts'

export interface Cell {
  id: string
  top: number
  bottom: number
  left: number
  right: number
}

/** 只供表格命令使用，普通文本操作仍落在原始子块。 */
export function owningCell(engine: DocumentReader, id: string): string | undefined {
  for (let current: string | undefined = id; current; current = engine.getParent(current)) {
    const type = engine.getBlock(current)?.type
    if (type === 'table-cell') return current
    if (!type || type === 'table') return
  }
}

export function cellEntry(engine: DocumentReader, cell: string): string {
  if (engine.getText(cell, 'body')?.length) return cell
  const first = engine.getChildAt(cell, 0)
  const type = first && engine.getBlock(first)?.type
  return first && (type === 'paragraph' || type === 'heading') ? first : cell
}

export function cellEndpoints(engine: DocumentReader, { anchor, focus }: LogicalSelection) {
  const a = owningCell(engine, anchor.blockId)
  const b = owningCell(engine, focus.blockId)
  if (!a || !b) return
  return { anchor: { ...anchor, blockId: a }, focus: { ...focus, blockId: b } }
}

/** 矩形右、下边界不含在格内。跨行格仅保存一次，完全被覆盖的行仍有行 ID。 */
export function readTable(engine: DocumentReader, id: string) {
  if (engine.getBlock(id)?.type !== 'table-cell') return
  const row = engine.getParent(id)
  const table = row && engine.getParent(row)
  if (!table) return
  return tableGrid(engine, table)
}

// 导入快照与运行时用同一套合并格坐标，不为只读剪贴板数据再构造一份引擎。
export function tableGrid(engine: Pick<DocumentReader, 'getChildren'> & {
  getBlock(id: string): Omit<BlockRecord, 'id'> | undefined
  iterateChildren(id: string): Iterable<string>
}, table: string) {
  const block = engine.getBlock(table)
  if (block?.type !== 'table') return
  const columns = block.attrs.columns
  if (typeof columns !== 'number') return
  const until = Array<number>(columns).fill(0)
  const cells: Cell[] = []
  const rows = engine.getChildren(table).map((rowId, top) => {
    let left = 0
    const anchors: Cell[] = []
    for (const cellId of engine.iterateChildren(rowId)) {
      const attrs = engine.getBlock(cellId)!.attrs
      while (left < columns && until[left] > top) left++
      const right = left + Number(attrs.colSpan ?? 1)
      const bottom = top + Number(attrs.rowSpan ?? 1)
      until.fill(bottom, left, right)
      const cell = { id: cellId, top, bottom, left, right }
      cells.push(cell)
      anchors.push(cell)
      left = right
    }
    return { id: rowId, anchors }
  })
  const at = (y: number, x: number) => cells.find(c => c.top <= y && y < c.bottom && c.left <= x && x < c.right)
  return { table, columns, rows, cells, at }
}

export type Grid = NonNullable<ReturnType<typeof tableGrid>>

export function tableColumn(engine: DocumentReader, id: string) {
  const grid = readTable(engine, id)
  const cell = grid?.cells.find(c => c.id === id)
  if (grid && cell) return { table: grid.table, index: cell.right - 1 }
}

/** 跨度内的边界不能拆开，其他行列中的交错合并也会把相邻组连在一起。 */
export function blockedBoundaries(cells: readonly Cell[], count: number, vertical: boolean) {
  const blocked = new Int32Array(count + 1)
  for (const cell of cells) {
    const start = vertical ? cell.top : cell.left
    const end = vertical ? cell.bottom : cell.right
    if (end > start + 1) {
      blocked[start + 1]++
      blocked[end]--
    }
  }
  for (let i = 1; i <= count; i++) blocked[i] += blocked[i - 1]
  return blocked
}

export function lineBounds(blocked: Int32Array, index: number) {
  let first = index, last = index + 1
  while (blocked[first]) first--
  while (blocked[last]) last++
  return { first, last }
}

// 合法网格每行恰好填满，宽度不足说明有上方的跨行格伸入。
export function independentRow(engine: DocumentReader, id: string) {
  if (engine.getBlock(id)?.type !== 'table-cell') return
  const row = engine.getParent(id)
  const table = row && engine.getParent(row)
  if (!row || !table) return
  const ids = engine.getChildren(row)
  let width = 0
  for (const cell of ids) {
    const attrs = engine.getBlock(cell)!.attrs
    if (Number(attrs.rowSpan ?? 1) !== 1) return
    width += Number(attrs.colSpan ?? 1)
  }
  if (width === engine.getAttr(table, 'columns')) return { ids, rowSpan: 1, colSpan: width }
}

/** 行或列已覆盖另一轴，沿本轴越过所有被合并格穿过的边界即可得到最小完整矩形。 */
export function expandedLine(engine: DocumentReader, id: string, axis: 'row' | 'column') {
  const grid = readTable(engine, id)
  const target = grid?.cells.find(c => c.id === id)
  if (!grid || !target) return
  const vertical = axis === 'row'
  const blocked = blockedBoundaries(grid.cells, vertical ? grid.rows.length : grid.columns, vertical)
  const { first, last } = lineBounds(blocked, vertical ? target.top : target.left)
  const cells = grid.cells.filter(cell => {
    const index = vertical ? cell.top : cell.left
    return index >= first && index < last
  })
  return {
    table: grid.table, ids: cells.map(cell => cell.id), cells,
    rowSpan: vertical ? last - first : grid.rows.length,
    colSpan: vertical ? grid.columns : last - first,
  }
}

export function columnGroup(engine: DocumentReader, id: string) {
  if (engine.getBlock(id)?.type !== 'table-cell') return
  const row = engine.getParent(id)
  const table = row && engine.getParent(row)
  if (!row || !table) return
  const columns = engine.getAttr(table, 'columns')
  const rows = engine.getChildren(table)
  // 每行锚点数都等于列数时不存在跨度，可直接按序号定位，不构造全表网格。
  if (rows.every(r => engine.getChildCount(r) === columns)) {
    const index = engine.getChildRank(row, id)
    if (index === undefined) return
    return { table, index, ids: rows.map(r => engine.getChildAt(r, index)!), rowSpan: rows.length, colSpan: 1 }
  }
  return expandedLine(engine, id, 'column')
}

export function selectedTable(engine: DocumentReader, { anchor, focus }: LogicalSelection) {
  // 整表命令只需确认两个端点的归属，避免给大表额外建立网格。
  const owner = (id: string) => {
    if (engine.getBlock(id)?.type !== 'table-cell') return
    const row = engine.getParent(id)
    return row && engine.getParent(row)
  }
  const id = owner(focus.blockId)
  if (!id || owner(anchor.blockId) !== id) return
  const table = engine.getBlock(id)
  if (table?.type === 'table') return table
}
