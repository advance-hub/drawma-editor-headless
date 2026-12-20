import type { DocumentReader, Operation } from '../core/index.ts'

/** 菜单、段首退格和空行回车共用解包约束，确认可提交后才分配新编号。 */
export function planUnquote(reader: DocumentReader, owner: string, ids: readonly string[], first: number): (() => Operation[]) | undefined {
  const block = reader.getBlock(owner)
  if (!block || !reader.schema.require(block.type).quoteContainer || !ids.length ||
      !Number.isSafeInteger(first) || first < 0 || ids.some((id, i) => reader.getChildAt(owner, first + i) !== id)) return
  const parent = reader.getParent(owner)
  if (!parent) return
  const rule = reader.schema.require(reader.getBlock(parent)!.type).children
  const total = reader.getChildCount(owner)
  const end = first + ids.length
  const split = first > 0 && end < total
  const whole = first === 0 && end === total
  const count = reader.getChildCount(parent) + ids.length + (split ? 1 : whole ? -1 : 0)
  if (!rule || count > (rule.max ?? Infinity) || ids.some(id => rule.allowed && !rule.allowed.includes(reader.getBlock(id)!.type))) return
  if (ids.length + (split ? total - end + 1 : whole ? 1 : 0) > reader.limits.maxOperations) return
  return () => {
    const next = reader.getChildAt(parent, reader.getChildRank(parent, owner)! + 1) ?? null
    const ops: Operation[] = ids.map(id => ({
      kind: 'block.move', id, expectedParent: owner, parent, before: first ? next : owner,
    }))
    // 仅选中间时拆成左右两个引用，保留原容器的缩进和对齐，子块身份始终不变。
    if (split) {
      const tail = crypto.randomUUID()
      ops.push({ kind: 'block.insert', parent, before: next,
        record: { id: tail, type: block.type, attrs: block.attrs } })
      for (const id of reader.iterateChildren(owner, end)) {
        ops.push({ kind: 'block.move', id, expectedParent: owner, parent: tail, before: null })
      }
    } else if (whole) ops.push({ kind: 'block.delete', id: owner })
    return ops
  }
}
