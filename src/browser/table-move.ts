import type { DocumentReader, Operation } from '../core/index.ts'
import { tableWidths } from '../table-widths.ts'
import { checkBudget } from './table-budget.ts'
import { blockedBoundaries, lineBounds, readTable, type Cell, type Grid } from './table-grid.ts'

interface Groups { start: number; middle: number; end: number }

/** 上移、下移和左右移动都以相邻的两个完整分组为单位，与拖动共用交换操作。 */
export function moveAdjacent(engine: DocumentReader, grid: Grid, cell: Cell, vertical: boolean, forward: boolean) {
  const count = vertical ? grid.rows.length : grid.columns
  const index = vertical ? cell.top : cell.left
  const blocked = blockedBoundaries(grid.cells, count, vertical)
  let middle = forward ? index + 1 : index
  while (blocked[middle]) middle += forward ? 1 : -1
  if (!middle || middle === count) return
  let start = middle - 1, end = middle + 1
  while (blocked[start]) start--
  while (blocked[end]) end++
  return moveGroups(engine, grid, vertical, { start, middle, end })
}

export function moveGroups(engine: DocumentReader, { rows, table }: Grid, vertical: boolean, group: Groups) {
  const operations: Operation[] = []
  const { start, middle, end } = group
  // 只移动真实节点较少的一侧，依次插在同一锚点前，组内顺序保持不变。
  const swap = (parent: string, nodes: readonly { id: string }[], a: number, b: number, c: number) => {
    if (a === b || b === c) return
    const first = b - a <= c - b
    const before = nodes[first ? c : a]?.id ?? null
    for (let i = first ? a : b; i < (first ? b : c); i++) {
      operations.push({ kind: 'block.move', id: nodes[i].id, parent, before, expectedParent: parent })
      checkBudget(engine, operations)
    }
  }
  if (vertical) swap(table, rows, start, middle, end)
  else {
    for (const { id, anchors } of rows) {
      let i = 0
      const boundary = (x: number) => {
        while (i < anchors.length && anchors[i].left < x) i++
        return i
      }
      swap(id, anchors, boundary(start), boundary(middle), boundary(end))
    }
    const widths = tableWidths(engine.getBlock(table)!.attrs, engine.blockStyles)
    if (widths) {
      const colWidths = [...widths.slice(0, start), ...widths.slice(middle, end), ...widths.slice(start, middle), ...widths.slice(end)]
      if (colWidths.some((width, i) => width !== widths[i])) {
        operations.push({ kind: 'block.setAttrs', id: table, patch: { set: { colWidths } } })
        checkBudget(engine, operations)
      }
    }
  }
  return operations
}

// 基础拖动仅接受一个完整的行组或列组，拒绝静默丢弃其他选中项。
export function planTableMove(engine: DocumentReader, id: string, vertical: boolean, others: readonly string[] = []) {
  if (others.length) return
  const grid = readTable(engine, id)
  if (!grid) return
  const lookup = new Map(grid.cells.map(cell => [cell.id, cell]))
  const source = lookup.get(id)
  if (!source) return
  const count = vertical ? grid.rows.length : grid.columns
  const blocked = blockedBoundaries(grid.cells, count, vertical)
  const { first, last } = lineBounds(blocked, vertical ? source.top : source.left)
  if (!first && last === count) return
  return (target: string, after: boolean) => {
    const cell = lookup.get(target)
    if (!cell) return
    const boundary = vertical ? (after ? cell.bottom : cell.top) : (after ? cell.right : cell.left)
    if (blocked[boundary]) return
    if (boundary < first) return () => moveGroups(engine, grid, vertical, { start: boundary, middle: first, end: last })
    if (boundary > last) return () => moveGroups(engine, grid, vertical, { start: first, middle: last, end: boundary })
  }
}
