import type { BlockRecord, DocumentReader } from '../core/index.ts'

export interface HeadingEntry {
  readonly id: string
  readonly level: number
  readonly label: string
}

export class HeadingProjection {
  readonly #engine: DocumentReader
  readonly #defaultLevel: number
  readonly #headings = new Map<string, HeadingEntry>()
  #order?: readonly string[]
  #outline?: readonly HeadingEntry[]

  constructor(engine: DocumentReader, defaultLevel: number) {
    this.#engine = engine
    this.#defaultLevel = defaultLevel
  }

  clear() {
    this.#headings.clear()
    this.#order = undefined
    this.#outline = undefined
  }

  reorder() {
    this.#order = undefined
    return this.#headings.size > 0
  }

  update(id: string, record: BlockRecord | undefined): boolean {
    const previous = this.#headings.get(id)
    if (record?.type !== 'heading') {
      if (!previous) return false
      this.#headings.delete(id)
    } else {
      const value = this.#engine.getText(id, 'body')?.plainText() ?? ''
      const level = typeof record.attrs.level === 'number' ? record.attrs.level : this.#defaultLevel
      if (previous?.label === value && previous.level === level) return false
      this.#headings.set(id, Object.freeze({ id, label: value, level }))
    }
    if (!previous || record?.type !== 'heading') this.#order = undefined
    this.#outline = undefined
    return true
  }

  snapshot(): readonly HeadingEntry[] {
    if (!this.#order) {
      // 只定位标题和相关祖先，宽列表不需要读取完整兄弟序列。
      const paths = new Map<string, readonly number[]>()
      const pathOf = (id: string): readonly number[] => {
        const cached = paths.get(id)
        if (cached) return cached
        const parent = this.#engine.getParent(id)
        const path = parent === undefined ? [] : [...pathOf(parent), this.#engine.getChildRank(parent, id)!]
        paths.set(id, path)
        return path
      }
      const order = [...this.#headings.keys()].sort((left, right) => {
        const a = pathOf(left)
        const b = pathOf(right)
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
          if (a[i] !== b[i]) return a[i] - b[i]
        }
        return a.length - b.length
      })
      if (this.#outline?.length !== order.length || order.some((id, i) => this.#outline?.[i].id !== id)) {
        this.#outline = undefined
      }
      this.#order = Object.freeze(order)
    }
    this.#outline ??= Object.freeze(this.#order.map(id => this.#headings.get(id)!))
    return this.#outline
  }
}

/** 仅订阅标题，无需构造全文分词、引用和字数统计。 */
export function observeOutline(engine: DocumentReader, notify: (entries: readonly HeadingEntry[]) => void): () => void {
  const projection = new HeadingProjection(engine, 2)
  const pending = [engine.rootId]
  while (pending.length) {
    const id = pending.pop()!
    const block = engine.getBlock(id)
    if (block?.type === 'heading') projection.update(id, block)
    if (engine.getChildCount(id)) for (const child of engine.iterateChildren(id)) pending.push(child)
  }
  let current = projection.snapshot()
  const unsubscribe = engine.subscribe((_commit, writes) => {
    let changed = false
    writes.forEachChangedChildren(() => { changed = projection.reorder() || changed })
    writes.forEachRecord(null, (id, _before, record) => { changed = projection.update(id, record) || changed })
    writes.forEachTextSlot((id, slot) => {
      if (slot !== 'body') return
      const block = engine.getBlock(id)
      if (block?.type === 'heading') changed = projection.update(id, block) || changed
    })
    if (!changed) return
    const next = projection.snapshot()
    if (current !== next) notify(current = next)
  })
  try { notify(current) }
  catch (error) { unsubscribe(); throw error }
  return unsubscribe
}
