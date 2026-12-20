import type { DocumentReader, Point } from '../core/index.ts'
import type { BrowserEdit } from './editing.ts'

/** 最后一个符号由 beforeinput 提供。兼容已有完整反引号标记后输入空格的用法。 */
export function fenceShortcut(engine: DocumentReader, point: Point, key: string, newId: () => string,
  canRetype: (type: 'code') => boolean): BrowserEdit | undefined {
  const { blockId: id, slot, offset } = point
  const space = key === ' ' || key === '　'
  if (slot !== 'body' || offset !== (space ? 3 : 2) || !space && !/^[-*_`]$/.test(key)) return
  const block = engine.getBlock(id)
  if (block?.type !== 'paragraph' || engine.getChildCount(id)) return
  const text = engine.getText(id, slot)
  if (text?.length !== offset || text.plainText() !== (space ? '`' : key).repeat(offset) ||
      text.toRuns().some(run => run.marks?.some(mark => mark.type === 'code' || mark.type === 'link'))) return
  const parent = engine.getParent(id)
  if (!parent) return
  const type = space || key === '`' ? 'code' : 'divider'
  const children = engine.schema.require(engine.getBlock(parent)!.type).children
  const target = engine.schema.get(type)
  if (!target || !children || children.allowed && !children.allowed.includes(type)) return
  const cursor = { ...point, offset: 0 }
  const clear = { kind: 'text.delta' as const, id, slot, delta: [{ delete: offset }] }
  if (type === 'code') {
    if (!canRetype(type) || !engine.schema.canRetype('paragraph', type) || target.validateAttrs?.(block.attrs) === false) return
    return { operations: [clear, { kind: 'block.retype', id, expectedType: 'paragraph', type, attrs: block.attrs }], cursor }
  }
  // 原段保留在分隔线之后，继续输入及撤销重做时仍使用同一段落编号。
  if (target.validateAttrs?.({}) === false || engine.getChildCount(parent) >= (children.max ?? Infinity)) return
  return { operations: [clear, { kind: 'block.insert', parent, before: id,
    record: { id: newId(), type, attrs: {} } }], cursor }
}
