import type { DocumentReader } from '../core/index.ts'
import { readTable } from './table-editing.ts'

export function rectangle(engine: DocumentReader, anchor: string, focus: string) {
  const grid = readTable(engine, anchor)
  if (!grid) return
  const a = grid.cells.find(cell => cell.id === anchor)
  const b = grid.cells.find(cell => cell.id === focus)
  if (!a || !b) return
  const top = Math.min(a.top, b.top), bottom = Math.max(a.bottom, b.bottom)
  const left = Math.min(a.left, b.left), right = Math.max(a.right, b.right)
  if ((bottom - top) * (right - left) > engine.limits.maxOperations) return
  const cells = grid.cells.filter(cell => cell.top < bottom && cell.bottom > top && cell.left < right && cell.right > left)
  // 矩形穿过合并格时拒绝选取，避免后续剪切误删范围外的数据。
  if (cells.some(cell => cell.top < top || cell.bottom > bottom || cell.left < left || cell.right > right)) return
  return { table: grid.table, cells, ids: cells.map(cell => cell.id), rowSpan: bottom - top, colSpan: right - left }
}
