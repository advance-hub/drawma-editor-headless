import type { BlockRecord, DocumentReader, JsonObject, Operation, Point, Run, TextDelta } from '../core/index.ts'
import { adjacentPoint, containsPoint, orderedSelection, pathTo, samePoint, slotNames, type LogicalSelection } from './text-traversal.ts'

/** 保持原编辑入口的导出，查找与只读遍历可单独使用。 */
export {
  adjacentPoint, blockTextBoundary, containsPoint, documentBoundary, documentTextSlots, mapSelection,
  orderedSelection, samePoint, selectedBlockIds, selectedRanges, selectedRuns, selectedTextSpans, slotNames,
  type LogicalSelection,
} from './text-traversal.ts'
export { documentMatches, findDocumentText, findPattern, type BrowserFindOptions } from './literal-search.ts'

export interface SelectionEdit {
  readonly operations: readonly Operation[]
  readonly selection: LogicalSelection
}

export interface BrowserEdit {
  readonly operations: readonly Operation[]
  readonly cursor: Point
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

/** 程序定位的光标可能在组合字符内部，删除范围的两端都要对齐字素边界。 */
export function graphemeDeletionRange(text: string, offset: number, direction: -1 | 1): readonly [number, number] {
  const part = segmenter.segment(text).containing(direction === -1 ? offset - 1 : offset)
  return part ? [part.index, part.index + part.segment.length] : [offset, offset]
}

/** 按词删除只跳过行内空白，显式换行和内联原子各自独立删除。 */
export function wordDeletionBoundary(text: string, offset: number, direction: -1 | 1): number {
  const segments = wordSegmenter.segment(text)
  let position = offset
  for (;;) {
    const part = segments.containing(direction === -1 ? position - 1 : position)
    if (!part) return position
    const boundary = direction === -1 ? part.index : part.index + part.segment.length
    if (/[\r\n\u2028\u2029\ufffc]/u.test(part.segment)) return position === offset ? boundary : position
    if (/\S/u.test(part.segment)) return boundary
    position = boundary
  }
}

export function textDifference(before: string, after: string): { from: number; to: number; text: string } | undefined {
  if (before === after) return undefined
  let from = 0
  while (from < before.length && from < after.length && before.charCodeAt(from) === after.charCodeAt(from)) from++
  let suffix = 0
  while (
    suffix < before.length - from && suffix < after.length - from &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) suffix++
  // 原生替换可能只修改 emoji 的低代理位，必须扩展到合法边界。
  const splitsPair = (value: string, offset: number) =>
    offset > 0 && offset < value.length && value.charCodeAt(offset) >= 0xdc00 && value.charCodeAt(offset) <= 0xdfff &&
    value.charCodeAt(offset - 1) >= 0xd800 && value.charCodeAt(offset - 1) <= 0xdbff
  if (splitsPair(before, from) || splitsPair(after, from)) from--
  if (splitsPair(before, before.length - suffix) || splitsPair(after, after.length - suffix)) suffix--
  return { from, to: before.length - suffix, text: after.slice(from, after.length - suffix) }
}

/** 副本已分配新编号。映射只含本批块的原编号与新编号，返回 undefined 时沿用原属性。 */
export type RemapDuplicateAttrs = (reader: DocumentReader, copy: BlockRecord, ids: ReadonlyMap<string, string>) =>
  JsonObject | undefined

/** 反向跨块时也从文档顺序的起点取顶层块。 */
export function duplicateCurrentBlock(engine: DocumentReader, selection: LogicalSelection, newId: () => string,
  remap?: RemapDuplicateAttrs): BrowserEdit | undefined {
  const [start] = orderedSelection(engine, selection)
  const source = pathTo(engine, start.blockId)[1]
  if (!source) return
  const rank = engine.getChildRank(engine.rootId, source)
  if (rank === undefined) return
  const before = engine.getChildAt(engine.rootId, rank + 1) ?? null
  const { cursor, operations } = duplicateSubtrees(engine, [source], engine.rootId, before, newId, remap)
  return cursor && { operations, cursor }
}

/** 调用方决定复制范围与落点。快捷键需要首个文本槽，块菜单还支持完全没有文本槽的选区。 */
export function duplicateSubtrees(engine: DocumentReader, sources: readonly string[], parent: string,
  before: string | null, newId: () => string, remap?: RemapDuplicateAttrs) {
  const operations: Extract<Operation, { kind: 'block.insert' }>[] = []
  const copies = remap && new Map<string, string>()
  let cursor: Point | undefined
  const copy = (id: string, parent: string, before: string | null): string => {
    if (operations.length >= engine.limits.maxOperations) throw new Error('当前块过大，超出单次复制上限。')
    const record = engine.getBlock(id)!
    const target = newId()
    copies?.set(id, target)
    const slots = slotNames(engine, id)
    const initialText = Object.fromEntries(slots.map(slot => {
      cursor ??= { blockId: target, slot, offset: 0, assoc: 1 }
      const runs = engine.getText(id, slot)!.toRuns()
      return [slot, runs.map(run => 'text' in run ? run : { ...run, atomId: newId() })]
    }))
    operations.push({ kind: 'block.insert', parent, before, record: { ...record, id: target },
      ...(slots.length ? { initialText } : {}) })
    for (const child of engine.iterateChildren(id)) copy(child, target, null)
    return target
  }
  const ids = sources.map(id => copy(id, parent, before))
  // 前向引用可能跨越多棵子树，须在整组编号分配完成后交给宿主解释。
  if (remap && copies) {
    for (const [index, op] of operations.entries()) {
      const attrs = remap(engine, op.record, copies)
      if (attrs) operations[index] = { ...op, record: { ...op.record, attrs } }
    }
  }
  return { ids, operations, cursor }
}

export function deltaForRange(from: number, to: number, runs: readonly Run[]): TextDelta {
  const head: TextDelta = from ? [{ retain: from }] : []
  const deletion: TextDelta = to > from ? [{ delete: to - from }] : []
  const insertion: TextDelta = runs.flatMap((run): TextDelta =>
    'text' in run && !run.text ? [] : [{
      insert: 'text' in run ? run.text : { atomId: run.atomId, atomType: run.atomType, attrs: run.attrs },
      attributes: Object.fromEntries((run.marks ?? []).map((mark) => [mark.type, mark.attrs ?? true])),
    }],
  )
  return [...head, ...deletion, ...insertion]
}

/** 结构粘贴保留目标段落的前后正文。空段作为粘贴后的继续输入位置。 */
export function pasteBlockBefore(engine: DocumentReader, start: Point | undefined, end: Point | undefined,
  newId: () => string, add: (op: Operation) => void): string | null {
  if (!start || !end) return null
  const id = start.blockId
  const length = engine.getText(id, 'body')!.length
  if (start.offset !== end.offset) add({ kind: 'text.delta', id, slot: 'body', delta: deltaForRange(start.offset, end.offset, []) })
  if (!start.offset) return id
  if (end.offset === length) {
    const parent = engine.getParent(id)!
    return engine.getChildAt(parent, engine.getChildRank(parent, id)! + 1) ?? null
  }
  const before = newId()
  add({ kind: 'block.split', id, slot: 'body', offset: start.offset, newId: before })
  return before
}

export function runLength(runs: readonly Run[]): number {
  return runs.reduce((size, run) => size + ('text' in run ? run.text.length : 1), 0)
}

function canJoin(engine: DocumentReader, left: Point, right: Point): boolean {
  if (left.slot !== right.slot || engine.getParent(left.blockId) !== engine.getParent(right.blockId)) return false
  // 跨到同级后项时，前项的子块已全部选中，合并前会先移除。后项未选的子树仍归后项。
  if (engine.getChildCount(right.blockId) ||
      (engine.getChildCount(left.blockId) && engine.getBlock(left.blockId)?.type !== 'list-item')) return false
  const supported = [left, right].every(({ blockId }) => {
    const block = engine.getBlock(blockId)!
    const type = engine.schema.get(block.type)
    return type?.canMerge && Object.keys(type.slots ?? {}).length === 1
  })
  if (!supported) return false
  const format = engine.schema.slot(engine.getBlock(left.blockId)!.type, left.slot)!
  const rightText = engine.getText(right.blockId, right.slot)!
  return rightText.slice(right.offset, rightText.length).every((run) => {
    if ('text' in run) return (run.marks ?? []).every((mark) => format.marks?.includes(mark.type))
    return format.atoms?.includes(run.atomType) && (run.marks ?? []).every((mark) => format.atomMarks?.includes(mark.type))
  })
}

function removeInterior(engine: DocumentReader, start: Point, end: Point, operations: Operation[], removeEnd: boolean): void {
  const from = pathTo(engine, start.blockId)
  const to = pathTo(engine, end.blockId)
  let shared = 0
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared++
  const clearSlots = (id: string) => {
    for (const slot of slotNames(engine, id)) {
      const length = engine.getText(id, slot)!.length
      if (length) operations.push({ kind: 'text.delta', id, slot, delta: [{ delete: length }] })
    }
  }
  const clearText = (id: string) => {
    clearSlots(id)
    for (const child of engine.iterateChildren(id)) clearText(child)
  }
  const addSiblings = (parent: string, after: string | undefined, before: string | undefined) => {
    const a = after === undefined ? 0 : (engine.getChildRank(parent, after) ?? -1) + 1
    const b = before === undefined ? engine.getChildCount(parent) : engine.getChildRank(parent, before)!
    const type = engine.getBlock(parent)?.type
    for (const id of engine.iterateChildren(parent, a, b - a)) {
      // 表格里只清空被完整选中的行和单元格，保留跨度与网格约束。
      if (type === 'table' || type === 'table-row') clearText(id)
      else operations.push({ kind: 'block.delete', id })
    }
  }
  // 正文排在所有子块之前。离开起点分支时，混排子段也已落在选区内。
  if (shared < from.length) {
    const type = engine.getBlock(start.blockId)?.type
    if (type === 'list-item') addSiblings(start.blockId, undefined, undefined)
    // 原生跨格选字与完整经过的中间格一致，只清文字，保留格内非文本内容。
    if (type === 'table-cell') for (const child of engine.iterateChildren(start.blockId)) clearText(child)
  }
  for (let i = from.length - 1; i > shared; i--) addSiblings(from[i - 1], from[i], undefined)
  let last = to.length - 1
  if (removeEnd) {
    // 末项选满时，向上收拢完整覆盖的列表子树，不能跨越公共祖先或未选中的后续兄弟。
    while (last > shared) {
      const parent = to[last - 1]
      const type = engine.getBlock(parent)?.type
      if (type !== 'list' && type !== 'list-item') break
      if (engine.getChildAt(parent, engine.getChildCount(parent) - 1) !== to[last]) break
      last--
    }
    operations.push({ kind: 'block.delete', id: to[last] })
  }
  for (let i = last; i > shared; i--) {
    const parent = to[i - 1]
    // 保留通向未选内容的层级，但沿途父项自身的正文已经选中。
    const type = engine.getBlock(parent)?.type
    if (type === 'list-item' || type === 'table-cell') clearSlots(parent)
    addSiblings(parent, undefined, to[i])
  }
  if (shared < from.length || shared < to.length) addSiblings(from[shared - 1], from[shared], to[shared])
}

export function replaceSelection(
  engine: DocumentReader,
  selection: LogicalSelection,
  inserted: readonly (readonly Run[])[],
  createBlockId: () => string,
  priorRemoval?: readonly Operation[],
): BrowserEdit {
  const [start, end] = orderedSelection(engine, selection)
  const operations: Operation[] = []
  const addDelta = (point: Point, to: number, runs: readonly Run[]) => {
    if (to !== point.offset || runLength(runs)) {
      operations.push({ kind: 'text.delta', id: point.blockId, slot: point.slot, delta: deltaForRange(point.offset, to, runs) })
    }
  }
  const sameBlock = start.blockId === end.blockId
  const sameSlot = sameBlock && start.slot === end.slot
  const startText = engine.getText(start.blockId, start.slot)
  const endText = engine.getText(end.blockId, end.slot)
  if (!startText || !endText) throw new Error('Selection points must reference text slots')
  const block = engine.getBlock(start.blockId)!
  const startType = engine.schema.get(block.type)
  const listItem = block.type === 'list-item' && start.slot === 'body'
  const canSplit = startType?.canSplit && Object.keys(startType.slots ?? {}).length === 1 &&
    (listItem || !engine.getChildCount(start.blockId))
  const lines = inserted.length > 1 && !canSplit
    ? [inserted.flatMap((line, index) => index ? [{ text: '\n' }, ...line] : [...line])]
    : inserted
  addDelta(start, sameSlot ? end.offset : startText.length, lines[0] ?? [])

  if (!sameSlot) {
    const join = !sameBlock && canJoin(engine, start, end)
    // 自定义列表项可能还有附注等槽，仅正文选满时不能连同其他槽一起删除。
    const removeEnd = !sameBlock && !join && end.slot === 'body' && end.offset === endText.length &&
      engine.getBlock(end.blockId)?.type === 'list-item' && !engine.getChildCount(end.blockId) &&
      slotNames(engine, end.blockId).length === 1
    if (!sameBlock) removeInterior(engine, start, end, operations, removeEnd)
    let inner = adjacentPoint(engine, start, 1)
    // 文本容器可能拥有多个 slot，结构删除仅覆盖完全选中的块。
    while (inner && (inner.blockId === start.blockId || inner.blockId === end.blockId)) {
      if (inner.blockId === end.blockId && inner.slot === end.slot) break
      addDelta(inner, engine.getText(inner.blockId, inner.slot)!.length, [])
      inner = adjacentPoint(engine, inner, 1)
    }
    if (!sameBlock && !removeEnd) {
      for (const slot of slotNames(engine, end.blockId)) {
        if (slot === end.slot) break
        if (!operations.some((op) => op.kind === 'text.delta' && op.id === end.blockId && op.slot === slot)) {
          addDelta({ ...end, slot, offset: 0 }, engine.getText(end.blockId, slot)!.length, [])
        }
      }
    }
    if (!removeEnd) addDelta({ ...end, offset: 0 }, end.offset, [])
    if (join) {
      operations.push({ kind: 'block.merge', leftId: start.blockId, rightId: end.blockId, slot: start.slot })
    }
  }

  let cursor: Point = { ...start, offset: start.offset + runLength(lines[0] ?? []), assoc: 1 }
  for (const line of lines.slice(1)) {
    const previous = cursor
    cursor = { ...cursor, blockId: createBlockId(), offset: 0 }
    operations.push({ kind: 'block.split', id: previous.blockId, slot: previous.slot, offset: previous.offset, newId: cursor.blockId })
    // 后续拆分沿用上一行的属性，只需重置第一条新待办。
    if (listItem && previous.blockId === start.blockId && block.attrs.taskChecked === true) {
      operations.push({ kind: 'block.setAttrs', id: cursor.blockId, patch: { set: { taskChecked: false } } })
    }
    addDelta(cursor, 0, line)
    cursor = { ...cursor, offset: runLength(line) }
  }
  if (listItem && lines.length > 1 && engine.getChildCount(start.blockId)) {
    // 多段选区和拖放基于同一份快照规划，前面的删除还没提交。只将剩余子树移动到末行一次。
    const removed = new Set<string>()
    if (priorRemoval) for (const op of priorRemoval) if (op.kind === 'block.delete') removed.add(op.id)
    for (const op of operations) if (op.kind === 'block.delete') removed.add(op.id)
    for (const id of engine.iterateChildren(start.blockId)) {
      if (!removed.has(id)) operations.push({ kind: 'block.move', id, parent: cursor.blockId, before: null, expectedParent: start.blockId })
    }
  }
  return { operations, cursor }
}

/** 按 Firefox 的原生行为，在首段插入一次，同时从右向左删除其它不相交范围。 */
export function replaceRanges(engine: DocumentReader, ranges: readonly LogicalSelection[], inserted: readonly (readonly Run[])[],
  createBlockId: () => string): BrowserEdit {
  const operations: Operation[] = []
  let pending = ranges[ranges.length - 1]
  for (let index = ranges.length - 2; index >= 0; index--) {
    const previous = ranges[index]
    // 两段恰好相接时，一起规划。否则右段会先把余文合入交界项，左段再按旧长度删除整项。
    if (samePoint(previous.focus, pending.anchor)) {
      pending = { anchor: previous.anchor, focus: pending.focus }
    } else {
      operations.push(...replaceSelection(engine, pending, [], createBlockId).operations)
      pending = previous
    }
  }
  const first = replaceSelection(engine, pending, inserted, createBlockId, operations)
  return { operations: [...operations, ...first.operations], cursor: first.cursor }
}

/** 拖放先移除源范围，再按同一批删除和合并操作换算原始落点。 */
export function planDragRemoval(engine: DocumentReader, selections: readonly LogicalSelection[], point: Point,
  createBlockId: () => string): { operations: readonly Operation[]; target: Point } | undefined {
  if (selections.some(selection => containsPoint(engine, selection, point))) return
  const { operations } = replaceRanges(engine, selections, [], createBlockId)
  const lengths = new Map<string, number>()
  const slotKey = (id: string, slot: string) => JSON.stringify([id, slot])
  const length = (id: string, slot: string) => lengths.get(slotKey(id, slot)) ?? engine.getText(id, slot)!.length
  let target = point
  for (const operation of operations) {
    if (operation.kind === 'text.delta') {
      const { id, slot, delta } = operation
      const atTarget = id === target.blockId && slot === target.slot
      let at = 0
      let removed = 0
      let removedBefore = 0
      for (const part of delta) {
        if ('retain' in part) at += part.retain
        else if ('delete' in part) {
          if (atTarget) removedBefore += Math.max(0, Math.min(part.delete, target.offset - at))
          removed += part.delete
          at += part.delete
        }
      }
      lengths.set(slotKey(id, slot), length(id, slot) - removed)
      if (atTarget) target = { ...target, offset: target.offset - removedBefore }
    } else if (operation.kind === 'block.merge') {
      const { leftId, rightId, slot } = operation
      const prefix = length(leftId, slot)
      lengths.set(slotKey(leftId, slot), prefix + length(rightId, slot))
      if (target.blockId === rightId) target = { ...target, blockId: leftId, offset: prefix + target.offset }
    } else if (operation.kind === 'block.delete') {
      for (let id: string | undefined = target.blockId; id !== undefined; id = engine.getParent(id)) {
        if (id === operation.id) return
      }
    }
  }
  return { operations, target }
}
