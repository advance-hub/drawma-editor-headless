import { DocumentError, type DocumentReader, type Operation } from '../core/index.ts'
import { blockTextBoundary, type LogicalSelection } from './editing.ts'

/** 只有页面正文类型可用通用手柄。行列、列表项及布局槽由各自的结构命令维护。 */
export function canDragBlock(engine: DocumentReader, id: string): boolean {
  const block = engine.getBlock(id)
  if (!block || id === engine.rootId || !engine.getParent(id)) return false
  const children = engine.schema.require(engine.schema.rootType).children
  return !!children && (!children.allowed || children.allowed.includes(block.type))
}

function path(engine: DocumentReader, id: string) {
  const ids = []
  for (let current: string | undefined = id; current; current = engine.getParent(current)) ids.push(current)
  return ids
}

function height(engine: DocumentReader, id: string): number {
  let max = 0
  for (const child of engine.iterateChildren(id)) max = Math.max(max, 1 + height(engine, child))
  return max
}

export function prepareBlockMove(engine: DocumentReader, source: string, group: readonly string[] = [source]) {
  if (!group.length || group.length > engine.limits.maxOperations || !group.includes(source)) return
  if (!canDragBlock(engine, source)) return
  const origin = engine.getParent(source)!
  const moving = new Set(group)
  if (moving.size !== group.length) return
  let first = Infinity, last = -1
  const types = new Set<string>()
  for (const id of moving) {
    if (!canDragBlock(engine, id) || engine.getParent(id) !== origin) return
    const rank = engine.getChildRank(origin, id)
    if (rank === undefined) return
    first = Math.min(first, rank)
    last = Math.max(last, rank)
    types.add(engine.getBlock(id)!.type)
  }
  if (last - first + 1 !== moving.size) return
  const ids = [...engine.iterateChildren(origin, first, moving.size)]
  const after = engine.getChildAt(origin, last + 1) ?? null
  const ancestors = path(engine, origin)
  const rules = (id: string) => engine.schema.require(engine.getBlock(id)!.type)
  const min = rules(origin).children?.min ?? 0
  let maxHeight: number | undefined

  // 常规移动只查父级类型、数量和深度。自定义校验器需要读取移动后的顺序，按需构造临时视图。
  function constraints(parent: string, before: string | null, destination: string[]) {
    const affected = new Set([origin, parent])
    const children = new Map<string, string[]>()
    function projected(id: string) {
      if (!affected.has(id)) return engine.iterateChildren(id)
      let result = children.get(id)
      if (!result) {
        result = engine.getChildren(id).filter(child => !moving.has(child))
        if (id === parent) {
          const index = before === null ? result.length : result.indexOf(before)
          result = result.slice(0, index).concat(ids, result.slice(index))
        }
        children.set(id, result)
      }
      return result
    }
    const block = (id: string) => engine.getBlock(id)
    try {
      for (const id of affected) {
        if (rules(id).children?.validate) engine.schema.validateChildren(block(id)!, [...projected(id)], block, true)
      }
      const checked = new Set<string>()
      for (const chain of [ancestors, destination]) {
        for (const [depth, id] of chain.entries()) {
          if (!checked.has(id) && rules(id).invariants?.some(rule => rule.descendantDepth > depth)) {
            engine.schema.validateInvariants(block(id)!, projected, block)
            checked.add(id)
          }
        }
      }
      return true
    } catch (error) {
      if (error instanceof DocumentError && error.code === 'schema') return false
      throw error
    }
  }

  function plan(target: string, side: 'before' | 'after') {
    if ((side !== 'before' && side !== 'after') || moving.has(target) || !canDragBlock(engine, target)) return
    const parent = engine.getParent(target)!
    const destination = path(engine, parent)
    if (destination.some(id => moving.has(id))) return
    const rank = engine.getChildRank(parent, target)!
    const before = side === 'before' ? target : engine.getChildAt(parent, rank + 1) ?? null
    if (parent === origin) {
      if (before === after || before === ids[0]) return
    } else {
      const rule = rules(parent).children
      if (!rule || engine.getChildCount(origin) - ids.length < min ||
          engine.getChildCount(parent) + ids.length > (rule.max ?? Infinity)) return
      for (const type of types) if (rule.allowed && !rule.allowed.includes(type)) return
      if (destination.length > ancestors.length) {
        maxHeight ??= ids.reduce((max, id) => Math.max(max, height(engine, id)), 0)
        if (destination.length + maxHeight > engine.limits.maxDepth) return
      }
    }
    if (!engine.readonly(() => constraints(parent, before, destination))) return
    return (): Operation[] => ids.map(id => ({ kind: 'block.move', id, expectedParent: origin, parent, before }))
  }

  function selection(before?: LogicalSelection) {
    const inside = (id: string) => path(engine, id).some(parent => moving.has(parent))
    if (before && inside(before.anchor.blockId) && inside(before.focus.blockId)) return before
    const point = blockTextBoundary(engine, source, 1)
    return point ? { anchor: point, focus: point } : before
  }
  return { plan, selection }
}
