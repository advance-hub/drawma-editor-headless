import type { Commit, DocumentReader, Point, Run } from '../core/index.ts'

export interface LogicalSelection {
  readonly anchor: Point
  readonly focus: Point
}

export function samePoint(left: Point, right: Point): boolean {
  return left.blockId === right.blockId && left.slot === right.slot && left.offset === right.offset
}

export function slotNames(engine: DocumentReader, id: string): readonly string[] {
  const block = engine.getBlock(id)
  return block ? Object.keys(engine.schema.get(block.type)?.slots ?? {}) : []
}

export function pathTo(engine: DocumentReader, id: string): string[] {
  const path = [id]
  let parent = engine.getParent(id)
  while (parent !== undefined) {
    path.push(parent)
    parent = engine.getParent(parent)
  }
  return path.reverse()
}

export function orderedSelection(engine: DocumentReader, selection: LogicalSelection): readonly [Point, Point] {
  const { anchor, focus } = selection
  let order = 0
  if (anchor.blockId === focus.blockId) {
    const slots = slotNames(engine, anchor.blockId)
    order = slots.indexOf(anchor.slot) - slots.indexOf(focus.slot) || anchor.offset - focus.offset
  } else {
    const a = pathTo(engine, anchor.blockId)
    const b = pathTo(engine, focus.blockId)
    let shared = 0
    while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++
    if (shared === a.length || shared === b.length) order = a.length - b.length
    else {
      const parent = a[shared - 1]
      order = (engine.getChildRank(parent, a[shared]) ?? -1) - (engine.getChildRank(parent, b[shared]) ?? -1)
    }
  }
  return order <= 0 ? [anchor, focus] : [focus, anchor]
}

export function mapSelection(selection: LogicalSelection, commit: Commit): LogicalSelection | undefined {
  const anchor = commit.mapping.map(selection.anchor)
  const focus = commit.mapping.map(selection.focus)
  const a = anchor.kind === 'mapped' ? anchor.point : anchor.kind === 'deleted' ? anchor.nearby : undefined
  const f = focus.kind === 'mapped' ? focus.point : focus.kind === 'deleted' ? focus.nearby : undefined
  if (!a && !f) return undefined
  return { anchor: a ?? f!, focus: f ?? a! }
}

export function blockTextBoundary(engine: DocumentReader, id: string, direction: -1 | 1): Point | undefined {
  if (direction === -1) {
    for (let i = engine.getChildCount(id) - 1; i >= 0; i--) {
      const point = blockTextBoundary(engine, engine.getChildAt(id, i)!, direction)
      if (point) return point
    }
  }
  const slots = slotNames(engine, id)
  const slot = direction === 1 ? slots[0] : slots.at(-1)
  if (slot) {
    const text = engine.getText(id, slot)
    if (text) return { blockId: id, slot, offset: direction === 1 ? 0 : text.length, assoc: direction }
  }
  if (direction === 1) {
    for (const child of engine.iterateChildren(id)) {
      const point = blockTextBoundary(engine, child, direction)
      if (point) return point
    }
  }
}

export function documentBoundary(engine: DocumentReader, direction: -1 | 1): Point | undefined {
  return blockTextBoundary(engine, engine.rootId, direction)
}

/** 全选的第一级为当前单槽顶层文字。已选满该块时才允许宿主扩大范围。 */
export function localSelectAll(engine: DocumentReader, selection?: LogicalSelection): LogicalSelection | undefined {
  if (!selection || selection.anchor.blockId !== selection.focus.blockId) return
  const id = selection.anchor.blockId
  if (engine.getParent(id) !== engine.rootId ||
      !['code', 'paragraph', 'heading', 'quote'].includes(engine.getBlock(id)!.type)) return
  const anchor = blockTextBoundary(engine, id, 1)
  const focus = blockTextBoundary(engine, id, -1)
  const [start, end] = orderedSelection(engine, selection)
  if (anchor && focus && (!samePoint(start, anchor) || !samePoint(end, focus))) return { anchor, focus }
}

/** 一次顺序遍历，避免逐段反查父块和兄弟序号。 */
export function* documentTextSlots(engine: DocumentReader, blocks: Iterable<string> = [engine.rootId]):
  Generator<{ blockId: string; slot: string; text: string }> {
  for (const blockId of blocks) {
    for (const slot of slotNames(engine, blockId)) {
      const buffer = engine.getText(blockId, slot)
      if (buffer?.length) yield { blockId, slot, text: buffer.plainText() }
    }
    if (engine.getChildCount(blockId)) yield* documentTextSlots(engine, engine.iterateChildren(blockId))
  }
}

export function adjacentPoint(engine: DocumentReader, from: Point, direction: -1 | 1): Point | undefined {
  const slots = slotNames(engine, from.blockId)
  const slot = slots[slots.indexOf(from.slot) + direction]
  if (slot) {
    const text = engine.getText(from.blockId, slot)!
    return { blockId: from.blockId, slot, offset: direction === 1 ? 0 : text.length, assoc: direction }
  }
  if (direction === 1) {
    for (const id of engine.iterateChildren(from.blockId)) {
      const point = blockTextBoundary(engine, id, direction)
      if (point) return point
    }
  }
  let id: string | undefined = from.blockId
  while (id !== undefined) {
    const parent: string | undefined = engine.getParent(id)
    if (parent === undefined) return undefined
    const rank = engine.getChildRank(parent, id)!
    const count = engine.getChildCount(parent)
    for (let index = rank + direction; index >= 0 && index < count; index += direction) {
      const point = blockTextBoundary(engine, engine.getChildAt(parent, index)!, direction)
      if (point) return point
    }
    id = parent
    if (direction === -1) {
      const parentSlot = slotNames(engine, id).at(-1)
      if (parentSlot) {
        return { blockId: id, slot: parentSlot, offset: engine.getText(id, parentSlot)!.length, assoc: direction }
      }
    }
  }
}

export function* selectedRanges(
  engine: DocumentReader,
  selection: LogicalSelection,
): Generator<{ id: string; slot: string; from: number; to: number; runs: readonly Run[] }> {
  for (const { id, slot, from, to, text } of selectedTextSpans(engine, selection)) {
    yield { id, slot, from, to, runs: text.slice(from, to) }
  }
}

export function* selectedTextSpans(engine: DocumentReader, selection: LogicalSelection) {
  const [start, end] = orderedSelection(engine, selection)
  for (const id of selectedBlockIds(engine, start, end)) {
    const names = slotNames(engine, id)
    const from = id === start.blockId ? names.indexOf(start.slot) : 0
    for (let i = from; i < names.length; i++) {
      const slot = names[i]
      const text = engine.getText(id, slot)
      if (!text) return
      const first = id === start.blockId && slot === start.slot
      const last = id === end.blockId && slot === end.slot
      const begin = first ? start.offset : 0
      const stop = last ? end.offset : text.length
      yield { id, slot, from: begin, to: stop, text }
      if (last) return
    }
  }
}

// 块样式只需要路径和块 ID，不为密集选区切片或展开文字。
export function* selectedBlockIds(engine: DocumentReader, start: Point, end: Point): Generator<string> {
  const path = pathTo(engine, start.blockId)
  const stack = path.slice(1).map((id, index) => {
    const parent = path[index]
    return engine.iterateChildren(parent, (engine.getChildRank(parent, id) ?? -1) + 1)
  })
  let id: string | undefined = start.blockId
  while (id !== undefined) {
    yield id
    if (id === end.blockId) return
    stack.push(engine.iterateChildren(id))
    let child = stack.at(-1)?.next()
    while (child?.done) {
      stack.pop()
      child = stack.at(-1)?.next()
    }
    id = child?.value
  }
}

export function* selectedRuns(engine: DocumentReader, selection: LogicalSelection): Generator<readonly Run[]> {
  for (const range of selectedRanges(engine, selection)) yield range.runs
}

export function containsPoint(engine: DocumentReader, selection: LogicalSelection, point: Point): boolean {
  const [start, end] = orderedSelection(engine, selection)
  return orderedSelection(engine, { anchor: start, focus: point })[0] === start &&
    orderedSelection(engine, { anchor: point, focus: end })[0] === point
}
