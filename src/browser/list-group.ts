import type { DocumentReader, Operation } from '../core/index.ts'
import { resetStyles } from '../block-style.ts'
import { listAttrs, listStyle, type ListStyle } from './list-structure.ts'
import { unwrapListItem } from './list-transfer.ts'
import type { TextBlockTarget } from './formatting.ts'

export function changeTaskState(ops: Operation[], ids: Iterable<string>, from: ListStyle, to: ListStyle): void {
  if ((from === 'task') === (to === 'task')) return
  for (const id of ids) ops.push({ kind: 'block.setAttrs', id,
    patch: to === 'task' ? { set: { taskChecked: false } } : { unset: ['taskChecked'] } })
}

/** 手柄作用于最近一层的全部直属项。文本选区的末端零偏移规则会漏掉空尾项。 */
export function convertListGroup(engine: DocumentReader, listId: string, target: ListStyle | TextBlockTarget,
  createId: () => string): Operation[] | undefined {
  const list = engine.getBlock(listId)
  if (list?.type !== 'list') return
  const current = listStyle(list)
  const count = engine.getChildCount(listId)
  if (!count || current === target) return
  const operations: Operation[] = []
  if (typeof target === 'object') {
    const owner = engine.getParent(listId)
    if (!owner || !engine.schema.canRetypeWithParent('list-item', target.type)) return
    const children = engine.schema.require(engine.getBlock(owner)!.type).children
    if (!children || children.allowed && !children.allowed.includes(target.type)) return
    // 每项一对改型与移动，子块各一次移动，最后删除空容器。超限时不提交前缀。
    let cost = 2 * count + 1
    for (const id of engine.iterateChildren(listId)) {
      cost += engine.getChildCount(id)
      if (cost > engine.limits.maxOperations) return
      if (!unwrapListItem(engine, operations, id, listId, owner, listId, createId, 'retype', target)) return
    }
    operations.push({ kind: 'block.delete', id: listId })
    return operations
  }
  if ((current === 'task' || target === 'task') && count + 1 > engine.limits.maxOperations) return
  changeTaskState(operations, engine.iterateChildren(listId), current, target)
  const reset = current === true ? resetStyles(list.attrs, ['start', 'numberingStyle'], engine.blockStyles)
    : { unset: current === 'task' ? ['task'] : [] }
  operations.push({ kind: 'block.setAttrs', id: listId, patch: { ...reset, set: { ...listAttrs(target), ...reset.set } } })
  return operations
}
