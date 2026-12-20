import { DocumentError, type BlockRecord, type DocumentReader, type Operation } from '../core/index.ts'

/** 只越过直接相连的列表层级，最近的非列表祖先限定拖动范围。 */
function position(engine: DocumentReader, id: string, forbidden?: string) {
  const item = engine.getBlock(id)
  const parent = engine.getParent(id)
  if (item?.type !== 'list-item' || !parent) return
  const list = engine.getBlock(parent)
  const rank = engine.getChildRank(parent, id)
  if (list?.type !== 'list' || rank === undefined) return
  let scope: string | undefined
  let depth = 1
  for (let ancestor = engine.getParent(parent); ancestor; ancestor = engine.getParent(ancestor)) {
    if (ancestor === forbidden) return
    const type = engine.getBlock(ancestor)?.type
    if (type !== 'list-item' && type !== 'list') scope ??= ancestor
    depth++
  }
  if (scope) return { item, list, rank, scope, depth }
}

function fitsDepth(engine: DocumentReader, id: string, depth: number): boolean {
  if (depth > engine.limits.maxDepth) return false
  for (const child of engine.iterateChildren(id)) {
    if (!fitsDepth(engine, child, depth + 1)) return false
  }
  return true
}

function style(list: BlockRecord) {
  return list.attrs.task === true ? 'task' : list.attrs.ordered === true ? 'ordered' : 'bullet'
}

/** 仅规划操作。调用方须在同一版本一次提交，并在执行前检查当前权限。 */
export function listDrop(engine: DocumentReader, source: string, target: string, side: 'before' | 'after' | 'inside',
  createId: () => string): Operation[] | undefined {
  if (source === target || !['before', 'after', 'inside'].includes(side)) return
  const from = position(engine, source)
  const to = position(engine, target, source)
  if (!from || !to || from.scope !== to.scope) return
  const inside = side === 'inside'
  const depth = to.depth + (inside ? 2 : 0)
  if (depth > from.depth && !fitsDepth(engine, source, depth)) return

  const ops: Operation[] = []
  let destination = to.list
  let before: string | null = null
  if (inside) {
    const count = engine.getChildCount(target)
    const last = engine.getChildAt(target, count - 1)
    const tail = last && engine.getBlock(last)
    // 中间即使有同类列表也不能复用，否则会排到后续图片和正文之前。
    if (tail && tail.type === 'list' && style(tail) === style(from.list)) destination = tail
    else {
      const rule = engine.schema.require('list-item').children
      if (!rule || rule.allowed && !rule.allowed.includes('list') || count >= (rule.max ?? Infinity)) return
      const id = createId()
      if (!id || engine.getBlock(id)) return
      const attrs = { ...from.list.attrs }
      if (style(from.list) === 'ordered') attrs.start = 1
      destination = { id, type: 'list', attrs }
      try { engine.schema.validateRecord(destination) } catch (error) {
        if (error instanceof DocumentError) return
        throw error
      }
      ops.push({ kind: 'block.insert', record: destination, parent: target, before: null })
    }
  } else {
    before = side === 'before' ? target : engine.getChildAt(destination.id, to.rank + 1) ?? null
  }

  const parent = destination.id
  const size = engine.getChildCount(from.list.id)
  if (parent === from.list.id) {
    if (before === source || before === (engine.getChildAt(parent, from.rank + 1) ?? null)) return
  } else {
    const rule = engine.schema.require('list').children
    if (!rule || rule.allowed && !rule.allowed.includes('list-item')) return
    if (size > 1 && size - 1 < (rule.min ?? 0)) return
    const next = engine.getChildCount(parent) + 1
    if (next < (rule.min ?? 0) || next > (rule.max ?? Infinity)) return
  }
  if (style(destination) === 'task' && typeof from.item.attrs.taskChecked !== 'boolean') {
    ops.push({ kind: 'block.setAttrs', id: source, patch: { set: { taskChecked: false } } })
  }
  ops.push({ kind: 'block.move', id: source, parent, before, expectedParent: from.list.id })
  if (parent !== from.list.id && size === 1) {
    const owner = engine.getParent(from.list.id)!
    const rule = engine.schema.require(engine.getBlock(owner)!.type).children
    if (engine.getChildCount(owner) <= (rule?.min ?? 0)) return
    ops.push({ kind: 'block.delete', id: from.list.id })
  }
  return ops.length <= engine.limits.maxOperations ? ops : undefined
}
