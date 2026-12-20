import type { BlockRecord, DocumentReader, JsonObject, Operation, Point } from '../core/index.ts'
import { adjacentPoint, orderedSelection, samePoint, type BrowserEdit, type LogicalSelection, type SelectionEdit } from './editing.ts'
import { isNumberingStyle, listNumbering, parentOrderedList, type NumberingStyle } from '../list-numbering.ts'
import { listAttrs, listStyle, splitAround, splitItemAt, type ListStyle } from './list-structure.ts'
import { unwrapListItem, wrapListItem, type ListTransfer } from './list-transfer.ts'
import { changeTaskState } from './list-group.ts'
import { resetStyles } from '../block-style.ts'

export type { ListStyle } from './list-structure.ts'
// 保留旧入口，已有调用和性能对照脚本仍可从这里访问粘贴命令。
export { blockPasteTarget, pasteBlocks } from './block-paste.ts'

interface ListGroup {
  list?: BlockRecord
  ids: string[]
}

function selectionGroups(engine: DocumentReader, start: Point, end: Point, transfer: ListTransfer): ListGroup[] | undefined {
  const parent = engine.getParent(start.blockId)
  const excludeEnd = start.blockId !== end.blockId && end.offset === 0
  if (parent && parent === engine.getParent(end.blockId) && engine.getBlock(parent)?.type === 'list') {
    const first = engine.getChildRank(parent, start.blockId)!
    const last = engine.getChildRank(parent, end.blockId)!
    return [{ list: engine.getBlock(parent), ids: [...engine.iterateChildren(parent, first, last - first + Number(!excludeEnd))] }]
  }
  // 仅在两个端点共享同一容器时进行转换，防止把子段落误作整个父列表。
  const container = (id: string) => {
    const owner = engine.getParent(id)
    return owner && engine.getBlock(owner)?.type === 'list' ? engine.getParent(owner) : owner
  }
  const scope = container(start.blockId)
  if (!scope || scope !== container(end.blockId)) return
  const children = engine.schema.get(engine.getBlock(scope)!.type)?.children
  if (!children || children.allowed && !children.allowed.includes('list')) return
  const rank = (id: string) => {
    const owner = engine.getParent(id)
    return engine.getChildRank(scope, owner && owner !== scope ? owner : id)
  }
  const first = rank(start.blockId)
  const last = rank(end.blockId)
  if (first === undefined || last === undefined) return
  const groups: ListGroup[] = []
  for (const id of engine.iterateChildren(scope, first, last - first + 1)) {
    if (excludeEnd && id === end.blockId) break
    const block = engine.getBlock(id)!
    if (block.type === 'list') {
      const from = engine.getChildRank(id, start.blockId) ?? 0
      const endRank = engine.getChildRank(id, end.blockId)
      const until = endRank === undefined ? engine.getChildCount(id) : endRank + Number(!excludeEnd)
      if (until > from) groups.push({ list: block, ids: [...engine.iterateChildren(id, from, until - from)] })
    } else {
      const supported = transfer === 'retype' ? engine.schema.canRetypeWithParent(block.type, 'list-item') :
        ['paragraph', 'heading', 'code'].includes(block.type)
      if (!supported || engine.getChildCount(id)) return
      const previous = groups.at(-1)
      if (previous && !previous.list) previous.ids.push(id)
      else groups.push({ ids: [id] })
    }
  }
  return groups.length ? groups : undefined
}

function switchList(engine: DocumentReader, list: BlockRecord, ids: string[], style: ListStyle, createId: () => string, ops: Operation[]) {
  changeTaskState(ops, ids, listStyle(list), style)
  const attrs = { ...list.attrs, ...listAttrs(style) }
  if (style !== 'task') delete attrs.task
  if (ids.length === engine.getChildCount(list.id)) {
    ops.push({ kind: 'block.setAttrs', id: list.id, patch: { set: listAttrs(style), ...(list.attrs.task === true && style !== 'task' ? { unset: ['task'] } : {}) } })
    return
  }
  const parent = engine.getParent(list.id)!
  const first = engine.getChildRank(list.id, ids[0])!
  const before = splitAround(engine, list, parent, first, first + ids.length, createId, ops)
  const target = createId()
  ops.push({ kind: 'block.insert', record: { id: target, type: 'list', attrs }, parent, before })
  for (const id of ids) ops.push({ kind: 'block.move', id, parent: target, before: null, expectedParent: list.id })
}

export function toggleList(engine: DocumentReader, selection: LogicalSelection, style: ListStyle, createId: () => string,
  transfer: ListTransfer): SelectionEdit | undefined {
  const [start, end] = orderedSelection(engine, selection)
  if (start.slot !== 'body' || end.slot !== 'body') return
  const groups = selectionGroups(engine, start, end, transfer)
  if (!groups) return
  const remove = groups.every(({ list }) => list && listStyle(list) === style)
  const operations: Operation[] = []
  const replacements = new Map<string, string>()
  for (const { list, ids } of groups) {
    if (remove) {
      const anchor = { ...start, blockId: ids[0], offset: 0 }
      const focus = { ...end, blockId: ids.at(-1)!, offset: 0 }
      const edit = changeListDepth(engine, { anchor, focus }, -1, createId, transfer, true)
      if (!edit) return
      operations.push(...edit.operations)
      replacements.set(anchor.blockId, edit.selection.anchor.blockId)
      replacements.set(focus.blockId, edit.selection.focus.blockId)
    } else if (list) {
      if (listStyle(list) !== style) switchList(engine, list, ids, style, createId, operations)
    } else {
      const target = createId()
      const parent = engine.getParent(ids[0])!
      operations.push({ kind: 'block.insert', parent, before: ids[0], record: { id: target, type: 'list', attrs: listAttrs(style) } })
      for (const id of ids) {
        const source = engine.getBlock(id)!
        const text = engine.getText(id, 'body')!
        const item = wrapListItem(operations, source, parent, target, createId, text, transfer, style === 'task' ? false : undefined)
        replacements.set(id, item.id)
      }
    }
  }
  const mapped = (point: Point) => ({ ...point, blockId: replacements.get(point.blockId) ?? point.blockId })
  return { operations, selection: { anchor: mapped(selection.anchor), focus: mapped(selection.focus) } }
}

export function setListNumbering(engine: DocumentReader, selection: LogicalSelection, value: NumberingStyle | number): SelectionEdit | undefined {
  const id = engine.getParent(selection.anchor.blockId)
  const list = id && engine.getBlock(id)
  if (!list || list.type !== 'list' || listStyle(list) !== true) return
  const operations: Operation[] = []
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) return
    if (listNumbering(list.attrs, engine.blockStyles)!.start !== value) operations.push({ kind: 'block.setAttrs', id: list.id, patch: { set: { start: value } } })
    return { operations, selection }
  }
  if (!isNumberingStyle(value)) return
  let root = list
  for (let parent = parentOrderedList(engine, root.id); parent; parent = parentOrderedList(engine, root.id)) root = parent
  if (listNumbering(root.attrs, engine.blockStyles)!.numberingStyle !== value) {
    operations.push({ kind: 'block.setAttrs', id: root.id, patch: { set: { numberingStyle: value } } })
  }
  // 清除同组子列表的显式覆盖。无序列表里的编号属于独立的组。
  const stack = [root.id]
  while (stack.length) {
    for (const item of engine.iterateChildren(stack.pop()!)) {
      if (!engine.getChildCount(item)) continue
      for (const child of engine.iterateChildren(item)) {
        const nested = engine.getBlock(child)!
        if (nested.type !== 'list' || listStyle(nested) !== true) continue
        stack.push(child)
        const patch = resetStyles(nested.attrs, ['numberingStyle'], engine.blockStyles)
        if (Object.hasOwn(nested.attrs, 'numberingStyle')) operations.push({ kind: 'block.setAttrs', id: child, patch })
        else if (patch.set) operations.push({ kind: 'block.setAttrs', id: child, patch: { set: patch.set } })
      }
    }
  }
  return { operations, selection }
}

function listUnder(engine: DocumentReader, item: string, list: BlockRecord, operations: Operation[], createId: () => string): string {
  const last = engine.getChildAt(item, engine.getChildCount(item) - 1)
  const existing = last && engine.getBlock(last)
  if (existing && existing.type === 'list' && listStyle(existing) === listStyle(list)) return existing.id
  const id = createId()
  const attrs = { ...list.attrs }
  if (listStyle(list) === true) {
    delete attrs.numberingStyle
    Object.assign(attrs, resetStyles(list.attrs, ['numberingStyle'], engine.blockStyles).set)
    attrs.start = 1
  }
  operations.push({ kind: 'block.insert', record: { id, type: 'list', attrs }, parent: item, before: null })
  return id
}

// 只沿连续的列表层级回溯。不能为了移动子项而连带移动选区外的父项。
function itemUnder(engine: DocumentReader, list: string, id: string | undefined): string | undefined {
  while (id && engine.getBlock(id)?.type === 'list-item') {
    const parent = engine.getParent(id)
    if (parent === list) return id
    if (!parent || engine.getBlock(parent)?.type !== 'list') return
    id = engine.getParent(parent)
  }
}

/** 缩进以起点所在层级为准。排序与列表切换传入的是已确定的同级条目，包含两个端点。 */
export function listItemRange(engine: DocumentReader, selection: LogicalSelection, mode: 'depth' | 'siblings') {
  const [start, end] = orderedSelection(engine, selection)
  const parent = engine.getParent(start.blockId)
  if (!parent || engine.getBlock(start.blockId)?.type !== 'list-item' || engine.getBlock(end.blockId)?.type !== 'list-item') return
  const list = engine.getBlock(parent)
  if (list?.type !== 'list') return
  const from = engine.getChildRank(parent, start.blockId)
  let to = engine.getChildRank(parent, end.blockId)
  if (mode === 'depth') {
    // 只碰到下一项行首时不改变它的层级。空项没有别的位置可选，仍需随选区移动。
    const atBoundary = start.blockId !== end.blockId && end.slot === 'body' && !end.offset && engine.getText(end.blockId, 'body')?.length
    if (to !== undefined) {
      if (atBoundary) to--
    } else {
      // 缩进后原选区可能仍结束在上一层的下一项行首，按真正选中的末项处理连续按键。
      const last = itemUnder(engine, parent, atBoundary ? adjacentPoint(engine, end, -1)?.blockId : end.blockId)
      if (last) to = engine.getChildRank(parent, last)
    }
  }
  if (from === undefined || to === undefined || to < from) return
  return { parent, list, from, to }
}

export function moveListItems(engine: DocumentReader, selection: LogicalSelection, direction: -1 | 1): SelectionEdit | undefined {
  const range = listItemRange(engine, selection, 'siblings')
  if (!range) return
  const { parent, from, to } = range
  const neighbor = engine.getChildAt(parent, direction === -1 ? from - 1 : to + 1)
  if (!neighbor) return
  // 固定落点并依次移动选中项，避免反向选区颠倒条目或修改未选中的邻项。
  const before = direction === -1 ? neighbor : engine.getChildAt(parent, to + 2) ?? null
  const selected = [...engine.iterateChildren(parent, from, to - from + 1)]
  return { selection, operations: selected.map(id => ({ kind: 'block.move', id, parent, before, expectedParent: parent })) }
}

/** 按列表顺序移动整段条目，同时保留选区方向和未提升条目的阅读顺序。 */
export function changeListDepth(engine: DocumentReader, selection: LogicalSelection, direction: -1 | 1, createId: () => string,
  transfer: ListTransfer = false, unwrap = false): SelectionEdit | undefined {
  const range = listItemRange(engine, selection, unwrap ? 'siblings' : 'depth')
  if (!range) return
  const { parent, list, from, to } = range
  const selected = [...engine.iterateChildren(parent, from, to - from + 1)]
  const operations: Operation[] = []
  if (direction === 1) {
    const previous = engine.getChildAt(parent, from - 1)
    if (!previous) return
    const target = listUnder(engine, previous, list, operations, createId)
    for (const id of selected) operations.push({ kind: 'block.move', id, parent: target, before: null, expectedParent: parent })
    return { operations, selection }
  }

  const ownerId = engine.getParent(parent)
  if (!ownerId) return
  const owner = engine.getBlock(ownerId)
  const children = owner && engine.schema.get(owner.type)?.children
  // 支持段落的宿主可原位取消子列表。Shift+Tab 始终提升整项。
  if (owner?.type === 'list-item' && !(unwrap && children?.allowed?.includes('paragraph'))) {
    const outer = engine.getParent(ownerId)
    const ownerRank = outer && engine.getChildRank(outer, ownerId)
    if (!outer || typeof ownerRank !== 'number') return
    const before = engine.getChildAt(outer, ownerRank + 1) ?? null
    changeTaskState(operations, selected, listStyle(list), listStyle(engine.getBlock(outer)!))
    for (const id of selected) operations.push({ kind: 'block.move', id, parent: outer, before, expectedParent: parent })
    const last = selected.at(-1)!
    if (to + 1 < engine.getChildCount(parent)) {
      // 提升后原本在选区后面的条目仍排在提升项下面。
      const target = listUnder(engine, last, list, operations, createId)
      for (const id of engine.iterateChildren(parent, to + 1)) operations.push({ kind: 'block.move', id, parent: target, before: null, expectedParent: parent })
    }
    // 父项中排在原子列表之后的兄弟应接在提升项及其尾部列表之后。
    const rank = engine.getChildRank(ownerId, parent)!
    for (const id of engine.iterateChildren(ownerId, rank + 1)) {
      operations.push({ kind: 'block.move', id, parent: last, before: null, expectedParent: ownerId })
    }
    if (!from) operations.push({ kind: 'block.delete', id: parent })
    return { operations, selection }
  }

  if (!children || (children.allowed && !children.allowed.includes('paragraph'))) return
  const before = splitAround(engine, list, ownerId, from, to + 1, createId, operations)
  const paragraphs = new Map<string, string>()
  for (const item of selected) {
    const id = unwrapListItem(engine, operations, item, parent, ownerId, before, createId, transfer)
    if (!id) return
    paragraphs.set(item, id)
  }
  if (!from && to + 1 === engine.getChildCount(parent)) operations.push({ kind: 'block.delete', id: parent })
  const { anchor, focus } = selection
  return { operations, selection: {
    anchor: { ...anchor, blockId: paragraphs.get(anchor.blockId) ?? anchor.blockId },
    focus: { ...focus, blockId: paragraphs.get(focus.blockId) ?? focus.blockId },
  } }
}

export function splitListItem(engine: DocumentReader, selection: LogicalSelection, createId: () => string): BrowserEdit | undefined {
  const [start, end] = orderedSelection(engine, selection)
  if (start.blockId !== end.blockId || start.slot !== end.slot || engine.getBlock(start.blockId)?.type !== 'list-item') return
  // 正文行首插入空编号，原项及其子树、待办状态和正文锚点都留在原编号对象上。
  if (!start.offset && samePoint(start, end) && engine.getText(start.blockId, start.slot)?.length) {
    const parent = engine.getParent(start.blockId)
    if (!parent || engine.getBlock(parent)?.type !== 'list') return
    const attrs: JsonObject = engine.getAttr(parent, 'task') === true ? { taskChecked: false } : {}
    return { operations: [{ kind: 'block.insert', parent, before: start.blockId,
      record: { id: createId(), type: 'list-item', attrs } }], cursor: { ...start, assoc: 1 } }
  }
  if (!engine.getChildCount(start.blockId) && engine.getBlock(start.blockId)?.attrs.taskChecked !== true) return
  const id = createId()
  const operations: Operation[] = []
  splitItemAt(engine, start, end, id, operations)
  return { operations, cursor: { ...start, blockId: id, offset: 0, assoc: 1 } }
}
