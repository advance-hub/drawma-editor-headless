import type { BlockRecord, DocumentReader, Operation, Point } from '../core/index.ts'
import { listNumbering } from '../list-numbering.ts'
import { deltaForRange, samePoint } from './editing.ts'

export type ListStyle = boolean | 'task'

export function listStyle(list: BlockRecord): ListStyle {
  return list.attrs.task === true ? 'task' : list.attrs.ordered === true
}

export function listAttrs(style: ListStyle): BlockRecord['attrs'] {
  return style === 'task' ? { ordered: false, task: true } : { ordered: style }
}

/** 只搬动较短的一侧，避免编辑列表开头时为整段后文创建移动操作。 */
export function splitAround(engine: DocumentReader, list: BlockRecord, parent: string, first: number, until: number,
  createId: () => string, ops: Operation[]): string | null {
  const numbering = listNumbering(list.attrs, engine.blockStyles)
  const remaining = engine.getChildCount(list.id) - until
  const tailStart = numbering && remaining ? numbering.start + until : undefined
  // 原容器可能保留前半或后半，未选条目的编号不应随搬动方向改变。
  if (until && tailStart !== undefined && first < remaining) {
    ops.push({ kind: 'block.setAttrs', id: list.id, patch: { set: { start: tailStart } } })
  }
  if (!first) return list.id
  const after = engine.getChildAt(parent, engine.getChildRank(parent, list.id)! + 1) ?? null
  if (!remaining) return after
  const prefix = first < remaining
  const side = createId()
  const attrs = !prefix && tailStart !== undefined ? { ...list.attrs, start: tailStart } : list.attrs
  ops.push({ kind: 'block.insert', record: { id: side, type: 'list', attrs }, parent, before: prefix ? list.id : after })
  for (const id of engine.iterateChildren(list.id, prefix ? 0 : until, prefix ? first : remaining)) {
    ops.push({ kind: 'block.move', id, parent: side, before: null, expectedParent: list.id })
  }
  return prefix ? list.id : side
}

export function splitItemAt(engine: DocumentReader, start: Point, end: Point, id: string, operations: Operation[]): void {
  if (!samePoint(start, end)) operations.push({ kind: 'text.delta', id: start.blockId, slot: start.slot,
    delta: deltaForRange(start.offset, end.offset, []) })
  operations.push({ kind: 'block.split', id: start.blockId, slot: start.slot, offset: start.offset, newId: id })
  if (engine.getBlock(start.blockId)?.attrs.taskChecked === true) {
    operations.push({ kind: 'block.setAttrs', id, patch: { set: { taskChecked: false } } })
  }
  for (const child of engine.iterateChildren(start.blockId)) {
    operations.push({ kind: 'block.move', id: child, parent: id, before: null, expectedParent: start.blockId })
  }
}
