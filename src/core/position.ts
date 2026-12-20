import type { TextEdit } from './text.ts'
import type { Point, TextPosition, TextRange } from './types.ts'

export type TextEditMap = readonly TextEdit[]
export type MapStep =
  | { readonly kind: 'text'; readonly id: string; readonly slot: string; readonly edits: TextEditMap }
  | { readonly kind: 'split'; readonly from: string; readonly to: string; readonly slot: string; readonly at: number }
  | { readonly kind: 'merge'; readonly from: string; readonly into: string; readonly slot: string; readonly prefixLength: number }
  | { readonly kind: 'moveText'; readonly source: TextRange; readonly destination: TextPosition }
  | { readonly kind: 'delete'; readonly id: string; readonly fallback?: Point }

type MoveTextStep = Extract<MapStep, { kind: 'moveText' }>

export type MappedPoint =
  | { readonly kind: 'mapped'; readonly point: Point }
  | { readonly kind: 'deleted'; readonly nearby?: Point }
  | { readonly kind: 'unresolvable' }

/** 纯插入可按当前分段的边界扩展，替换一律消费原范围。 */
export type RangeMappingPolicy = 'preserve' | 'include-interior' | 'include-boundaries'

export interface MappedRange {
  readonly status: 'mapped' | 'partial' | 'deleted' | 'unresolvable'
  readonly segments: readonly TextRange[]
}

const indexedStepCount = 16
const noSteps: readonly number[] = Object.freeze([])

function firstStepAfter(indices: readonly number[], step: number): number {
  let lower = 0
  let upper = indices.length
  while (lower < upper) {
    const middle = lower + ((upper - lower) >> 1)
    if (indices[middle] <= step) lower = middle + 1
    else upper = middle
  }
  return lower
}

function freezeStep(step: MapStep): MapStep {
  if (step.kind === 'text') return Object.freeze({ ...step, edits: Object.freeze(step.edits.map((edit) => Object.freeze({ ...edit }))) })
  if (step.kind === 'delete' && step.fallback) return Object.freeze({ ...step, fallback: Object.freeze({ ...step.fallback }) })
  if (step.kind === 'moveText') return Object.freeze({ ...step, source: Object.freeze({ ...step.source }), destination: Object.freeze({ ...step.destination }) })
  return Object.freeze({ ...step })
}

function sameSlot(left: Pick<TextPosition, 'blockId' | 'slot'>, right: Pick<TextPosition, 'blockId' | 'slot'>): boolean {
  return left.blockId === right.blockId && left.slot === right.slot
}

/** 目的点以移动前的版本为基线。移走源文本后，同槽右侧目的点向左收拢。 */
export function textMoveDestinationOffset(source: TextRange, destination: TextPosition): number {
  return sameSlot(source, destination) && destination.offset > source.to ? destination.offset - (source.to - source.from) : destination.offset
}

function moveInsideSource(source: TextRange, destination: TextPosition): boolean {
  return sameSlot(source, destination) && destination.offset >= source.from && destination.offset <= source.to
}

function mapMovedPoint(point: Point, { source, destination }: MoveTextStep): Point {
  if (moveInsideSource(source, destination)) return point
  const width = source.to - source.from
  const destinationOffset = textMoveDestinationOffset(source, destination)
  let { offset } = point
  if (sameSlot(point, source)) {
    if ((offset > source.from || offset === source.from && point.assoc > 0) &&
        (offset < source.to || offset === source.to && point.assoc < 0)) {
      return { ...destination, assoc: point.assoc, offset: destinationOffset + offset - source.from }
    }
    if (offset >= source.to) offset -= width
  }
  if (sameSlot(point, destination) && (offset > destinationOffset || offset === destinationOffset && point.assoc > 0)) offset += width
  return offset === point.offset ? point : { ...point, offset }
}

function applyStep(point: Point, step: MapStep): MappedPoint {
  switch (step.kind) {
    case 'text': {
      if (point.blockId !== step.id || point.slot !== step.slot) break
      let shift = 0
      for (const edit of step.edits) {
        if (point.offset < edit.at) break
        const end = edit.at + edit.deleted
        if (point.offset <= end) {
          const nearby = { ...point, offset: edit.at + shift + (point.assoc > 0 ? edit.inserted : 0) }
          if (point.offset > edit.at && point.offset < end) return { kind: 'deleted', nearby }
          return { kind: 'mapped', point: nearby }
        }
        shift += edit.inserted - edit.deleted
      }
      if (shift) return { kind: 'mapped', point: { ...point, offset: point.offset + shift } }
      break
    }
    case 'split':
      if (point.blockId === step.from && point.slot === step.slot &&
        (point.offset > step.at || point.offset === step.at && point.assoc > 0)) {
        return { kind: 'mapped', point: { ...point, blockId: step.to, offset: point.offset - step.at } }
      }
      break
    case 'merge':
      if (point.blockId === step.from) {
        if (point.slot !== step.slot) return { kind: 'deleted' }
        return { kind: 'mapped', point: { ...point, blockId: step.into, offset: point.offset + step.prefixLength } }
      }
      break
    case 'moveText': return { kind: 'mapped', point: mapMovedPoint(point, step) }
    case 'delete':
      if (point.blockId === step.id) return step.fallback ? { kind: 'deleted', nearby: step.fallback } : { kind: 'deleted' }
      break
  }
  return { kind: 'mapped', point }
}

function appendRange(output: TextRange[], range: TextRange): void {
  const previous = output.at(-1)
  if (previous?.blockId === range.blockId && previous.slot === range.slot && previous.to === range.from) {
    output[output.length - 1] = { ...previous, to: range.to }
  } else {
    output.push(range)
  }
}

function mapTextRange(range: TextRange, edits: TextEditMap, policy: RangeMappingPolicy, output: TextRange[]): boolean {
  let cursor = range.from
  let shift = 0
  let removed = false
  const append = (from: number, to: number) => appendRange(output, { ...range, from, to })
  for (const edit of edits) {
    if (edit.at > range.to) break
    const end = edit.at + edit.deleted
    const retainedEnd = Math.min(edit.at, range.to)
    if (cursor < retainedEnd) append(cursor + shift, retainedEnd + shift)
    if (Math.max(range.from, edit.at) < Math.min(range.to, end)) removed = true
    if (edit.deleted === 0 && edit.inserted > 0 && edit.at >= range.from &&
        (policy === 'include-boundaries' || policy === 'include-interior' && edit.at > range.from && edit.at < range.to)) {
      append(edit.at + shift, edit.at + shift + edit.inserted)
    }
    cursor = Math.max(cursor, end)
    shift += edit.inserted - edit.deleted
  }
  if (cursor < range.to) append(cursor + shift, range.to + shift)
  return removed
}

function mapMovedRange(range: TextRange, { source, destination }: MoveTextStep, output: TextRange[]): void {
  const inSource = sameSlot(range, source)
  const inDestination = sameSlot(range, destination)
  if ((!inSource && !inDestination) || moveInsideSource(source, destination)) {
    appendRange(output, range)
    return
  }
  const width = source.to - source.from
  const at = textMoveDestinationOffset(source, destination)
  const insertion = [{ at, deleted: 0, inserted: width }]
  const append = (from: number, to: number) => {
    const survivor = { ...range, from, to }
    // 移入的文本已有身份，仅原来选中的源字符随移动加入范围。
    if (inDestination) mapTextRange(survivor, insertion, 'preserve', output)
    else appendRange(output, survivor)
  }
  if (!inSource) {
    append(range.from, range.to)
    return
  }
  if (range.from < source.from) append(range.from, Math.min(range.to, source.from))
  const movedFrom = Math.max(range.from, source.from)
  const movedTo = Math.min(range.to, source.to)
  if (movedFrom < movedTo) {
    appendRange(output, { blockId: destination.blockId, slot: destination.slot,
      from: at + movedFrom - source.from, to: at + movedTo - source.from })
  }
  if (range.to > source.to) append(Math.max(range.from, source.to) - width, range.to - width)
}

function mapRangeStep(range: TextRange, step: MapStep, policy: RangeMappingPolicy, output: TextRange[]): boolean {
  switch (step.kind) {
    case 'text':
      if (range.blockId === step.id && range.slot === step.slot) return mapTextRange(range, step.edits, policy, output)
      break
    case 'split':
      if (range.blockId === step.from && range.slot === step.slot && range.to > step.at) {
        if (range.from < step.at) appendRange(output, { ...range, to: step.at })
        appendRange(output, { ...range, blockId: step.to, from: Math.max(range.from, step.at) - step.at, to: range.to - step.at })
        return false
      }
      break
    case 'merge':
      if (range.blockId === step.from) {
        // 合并只转移指定槽，右块中的其它槽随右块删除。
        if (range.slot !== step.slot) return true
        appendRange(output, { ...range, blockId: step.into, from: range.from + step.prefixLength, to: range.to + step.prefixLength })
        return false
      }
      break
    case 'moveText':
      mapMovedRange(range, step, output)
      return false
    case 'delete':
      if (range.blockId === step.id) return true
      break
  }
  appendRange(output, range)
  return false
}

function validPoint(point: Point): boolean {
  return typeof point?.blockId === 'string' && typeof point.slot === 'string' &&
    Number.isSafeInteger(point.offset) && point.offset >= 0 && (point.assoc === -1 || point.assoc === 1)
}

function validRange(range: TextRange): boolean {
  return typeof range?.blockId === 'string' && typeof range.slot === 'string' &&
    Number.isSafeInteger(range.from) && Number.isSafeInteger(range.to) && range.from >= 0 && range.from < range.to
}

export class PositionMapping {
  static readonly empty = new PositionMapping()
  readonly steps: readonly MapStep[]
  #indicesByBlock: ReadonlyMap<string, readonly number[]> | undefined

  constructor(steps: readonly MapStep[] = []) {
    this.steps = Object.freeze(steps.map(freezeStep))
    Object.freeze(this)
  }

  #index(): ReadonlyMap<string, readonly number[]> {
    if (this.#indicesByBlock) return this.#indicesByBlock
    const result = new Map<string, number[]>()
    const add = (source: string, index: number) => {
      const previous = result.get(source)
      if (previous) previous.push(index)
      else result.set(source, [index])
    }
    for (const [index, step] of this.steps.entries()) {
      if (step.kind === 'moveText') {
        add(step.source.blockId, index)
        if (step.destination.blockId !== step.source.blockId) add(step.destination.blockId, index)
      } else {
        add(step.kind === 'split' || step.kind === 'merge' ? step.from : step.id, index)
      }
    }
    return this.#indicesByBlock = result
  }

  map(point: Point): MappedPoint {
    if (!validPoint(point)) return { kind: 'unresolvable' }
    // 常见的小事务直接扫描。大事务按来源块索引，跨块映射只查找当前步骤以后的变化。
    const index = this.steps.length >= indexedStepCount ? this.#index() : undefined
    let indices = index?.get(point.blockId) ?? noSteps
    let position = 0
    let current: Point | undefined = point
    let deleted = false
    while (true) {
      const step = index ? indices[position++] : position++
      if (step === undefined || step >= this.steps.length) break
      const block = current.blockId
      const result = applyStep(current, this.steps[step])
      if (result.kind === 'unresolvable') return result
      if (result.kind === 'deleted') {
        deleted = true
        current = result.nearby
        if (!current) return { kind: 'deleted' }
      } else {
        current = result.point
      }
      if (!validPoint(current)) return { kind: 'unresolvable' }
      if (index && current.blockId !== block) {
        indices = index.get(current.blockId) ?? noSteps
        position = firstStepAfter(indices, step)
      }
    }
    return deleted ? { kind: 'deleted', nearby: current } : { kind: 'mapped', point: current }
  }

  /** 按源内容顺序返回存活分段。位置映射不持有各版本的正文，由调用方校验 UTF-16 字符边界。 */
  mapRange(range: TextRange, policy: RangeMappingPolicy = 'preserve'): MappedRange {
    if (!validRange(range)) return { status: 'unresolvable', segments: [] }
    let segments = [range]
    let removed = false
    for (const step of this.steps) {
      const mapped: TextRange[] = []
      for (const segment of segments) {
        if (mapRangeStep(segment, step, policy, mapped)) removed = true
      }
      if (!mapped.length) return { status: 'deleted', segments: mapped }
      segments = mapped
    }
    if (segments.some(segment => !validRange(segment))) return { status: 'unresolvable', segments: [] }
    return { status: removed ? 'partial' : 'mapped', segments }
  }

  compose(next: PositionMapping): PositionMapping {
    if (!this.steps.length) return next
    if (!next.steps.length) return this
    return new PositionMapping([...this.steps, ...next.steps])
  }
}
