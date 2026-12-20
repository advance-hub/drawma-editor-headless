import { equalJson } from './json.ts'
import type { OrderedSequence, SequenceLocation } from './order.ts'
import { type TextBuffer } from './text.ts'
import { DocumentError, type BlockRecord } from './types.ts'

type Children = readonly string[]
type TextSlots = ReadonlyMap<string, TextBuffer>

export interface Authority {
  readonly records: Map<string, BlockRecord>
  readonly children: Map<string, OrderedSequence>
  readonly parents: Map<string, string>
  readonly locations: Map<string, SequenceLocation>
  readonly texts: Map<string, TextSlots>
  readonly retired: Map<string, true>
}

type WriteVisitor<T> = (id: string, before: T | undefined, after: T | undefined) => void

export interface WriteView {
  forEachRecord(type: string | null, visit: WriteVisitor<BlockRecord>): void
  forEachTextSlot(visit: (id: string, slot: string, before: TextBuffer | undefined, after: TextBuffer | undefined) => void): void
  forEachChildren(visit: WriteVisitor<Children>): void
  forEachChangedChildren(visit: (id: string) => void): void
  forEachParent(visit: WriteVisitor<string>): void
}

interface PendingWrite {
  apply(): void
  rollback(failures: unknown[]): void
}

export class PublishRollbackError extends AggregateError {
  constructor(cause: unknown, failures: unknown[]) {
    super([cause, ...failures], '发布后无法完整回滚，请从可信快照重新打开文档', { cause })
  }
}

type TextSlotWrite = [id: string, slot: string, before: TextBuffer | undefined, after: TextBuffer | undefined]

export const emptyChildren: Children = Object.freeze([])
export const emptyTextSlots: TextSlots = new Map()

export class OverlayMap<T> {
  readonly #base: Map<string, T>
  readonly #changes = new Map<string, { readonly key: string; readonly before: T | undefined; readonly after: T | undefined }>()
  #sizeDelta = 0

  constructor(base: Map<string, T>) {
    this.#base = base
  }

  get(key: string): T | undefined {
    const entry = this.#changes.get(key)
    return entry ? entry.after : this.#base.get(key)
  }

  /** 返回这次写入前的值。回滚仍以整个事务开始前的值为准。 */
  set(key: string, after: T | undefined): T | undefined {
    const existing = this.#changes.get(key)
    const before = existing ? existing.before : this.#base.get(key)
    const previous = existing ? existing.after : before
    if (previous === after) return previous
    this.#sizeDelta += Number(after !== undefined) - Number(previous !== undefined)
    if (before === after) this.#changes.delete(key)
    // 已准备的批次持有旧记录，后续修改只替换当前索引中的记录。
    else this.#changes.set(key, { key, before, after })
    return previous
  }

  get size() {
    return this.#base.size + this.#sizeDelta
  }

  forEach(visit: WriteVisitor<T>) {
    for (const { key, before, after } of this.#changes.values()) visit(key, before, after)
  }

  compact(equal: (before: T, after: T) => boolean) {
    for (const { key, before, after } of this.#changes.values()) {
      if (before !== undefined && after !== undefined && equal(before, after)) this.#changes.delete(key)
    }
  }

  prepare(): PendingWrite[] {
    if (!this.#changes.size) return []
    const base = this.#base
    const changes = [...this.#changes.values()]
    let applied = 0
    const update = (key: string, next: T | undefined) => {
      if (next === undefined) base.delete(key)
      else base.set(key, next)
    }
    return [{
      apply() {
        applied = 0
        while (applied < changes.length) {
          // Map 可能先写入再抛错，当前键也需要参与回滚。
          const { key, after } = changes[applied++]
          update(key, after)
        }
      },
      rollback(failures) {
        while (applied) {
          const { key, before } = changes[--applied]
          try {
            update(key, before)
          } catch (error) {
            // 一个键恢复失败也要继续处理同批次的其余键和之前的索引。
            failures.push(error)
          }
        }
      },
    }]
  }
}

export function publishWrites(writes: readonly PendingWrite[]): void {
  let applied = 0
  try {
    while (applied < writes.length) {
      const write = writes[applied++]
      write.apply()
    }
  } catch (error) {
    const failures: unknown[] = []
    while (applied) {
      try {
        writes[--applied].rollback(failures)
      } catch (failure) {
        failures.push(failure)
      }
    }
    if (failures.length) throw new PublishRollbackError(error, failures)
    throw error
  }
}

export class Overlay {
  readonly records: OverlayMap<BlockRecord>
  readonly children: OverlayMap<OrderedSequence>
  readonly parents: OverlayMap<string>
  readonly locations: OverlayMap<SequenceLocation>
  readonly texts: OverlayMap<TextSlots>
  readonly retired: OverlayMap<true>
  readonly #textSlotWrites: TextSlotWrite[] = []

  constructor(state: Authority) {
    this.records = new OverlayMap(state.records)
    this.children = new OverlayMap(state.children)
    this.parents = new OverlayMap(state.parents)
    this.locations = new OverlayMap(state.locations)
    this.texts = new OverlayMap(state.texts)
    this.retired = new OverlayMap(state.retired)
  }

  setText(id: string, slot: string, text: TextBuffer) {
    const current = this.texts.get(id)
    if (current?.get(slot) === text) return
    this.texts.set(id, new Map(current).set(slot, text))
  }

  #prepareTexts(): void {
    const writes = this.#textSlotWrites
    writes.length = 0
    this.texts.forEach((id, before, after) => {
      const start = writes.length
      let normalized: Map<string, TextBuffer> | undefined
      for (const [slot, text] of before ?? emptyTextSlots) {
        const next = after?.get(slot)
        if (text === next) continue
        if (next && text.equals(next)) {
          normalized ??= new Map(after)
          normalized.set(slot, text)
        } else writes.push([id, slot, text, next])
      }
      for (const [slot, text] of after ?? emptyTextSlots) {
        if (!before?.has(slot)) writes.push([id, slot, undefined, text])
      }
      if (writes.length === start) this.texts.set(id, before)
      else if (normalized) this.texts.set(id, normalized)
    })
  }

  prepare() {
    this.records.compact(equalJson)
    this.children.forEach((_id, before, after) => {
      if (before && after?.equals(before)) after.preserveViewOf(before)
    })
    this.#prepareTexts()
    return [
      ...this.records.prepare(),
      ...this.children.prepare(),
      ...this.parents.prepare(),
      ...this.locations.prepare(),
      ...this.texts.prepare(),
      ...this.retired.prepare(),
    ]
  }

  withView<T>(consume: (view: WriteView) => T): T {
    let active: Overlay | undefined = this
    const current = () => {
      if (!active) throw new DocumentError('lifecycle', '写入视图仅在提交观察者调用期间有效')
      return active
    }
    const forEachChildChange = (visit: WriteVisitor<OrderedSequence>) => {
      current().children.forEach((id, before, after) => {
        if (before && after?.sharesViewWith(before)) return
        visit(id, before, after)
      })
    }
    const view = Object.freeze<WriteView>({
      forEachRecord: (type, visit) => {
        current().records.forEach((id, before, after) => {
          if (type === null || before?.type === type || after?.type === type) visit(id, before, after)
        })
      },
      forEachTextSlot: (visit) => {
        for (const [id, slot, before, after] of current().#textSlotWrites) visit(id, slot, before, after)
      },
      forEachChildren: (visit) => {
        forEachChildChange((id, before, after) => visit(id, before?.toArray(), after?.toArray()))
      },
      forEachChangedChildren: (visit) => {
        forEachChildChange((id) => visit(id))
      },
      forEachParent: (visit) => {
        current().parents.forEach(visit)
      },
    })
    try {
      return consume(view)
    } finally {
      active = undefined
    }
  }
}
