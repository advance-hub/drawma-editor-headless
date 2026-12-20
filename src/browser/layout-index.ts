export interface LayoutEntry {
  readonly id: string
  readonly estimatedHeight: number
}

export interface LayoutPosition {
  readonly id: string
  readonly rank: number
  readonly top: number
  readonly height: number
  readonly measured: boolean
}

export interface ScrollAnchor {
  readonly id: string
  readonly offsetInsideBlock: number
  readonly viewportY: number
  readonly layoutEpoch: number
  readonly fallbackRank: number
}

export function checkedHeight(value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError('Layout height must be finite and positive')
  return value
}

interface Row {
  id: string
  height: number
  measuredEpoch: number
}

// 只约定公开读写能力，允许宿主提供不同的顺序索引。
export type LayoutIndex = Pick<LayoutRows, keyof LayoutRows>
class LayoutRows {
  #rows: Row[] = []
  #epoch = 0

  constructor(entries: readonly LayoutEntry[] = []) { this.reset(entries) }

  get size() { return this.#rows.length }
  get epoch() { return this.#epoch }
  get totalHeight() { return this.#rows.reduce((sum, row) => sum + row.height, 0) }
  get measurementCount() { return this.#rows.reduce((sum, row) => sum + Number(row.measuredEpoch === this.#epoch), 0) }

  reset(entries: readonly LayoutEntry[]): void {
    const previous = new Map(this.#rows.map(row => [row.id, row]))
    const seen = new Set<string>()
    this.#rows = entries.map(({ id, estimatedHeight }) => {
      if (seen.has(id)) throw new Error('Duplicate layout ID: ' + id)
      seen.add(id)
      const old = previous.get(id)
      return old && old.measuredEpoch >= 0 ? old : { id, height: checkedHeight(estimatedHeight), measuredEpoch: -1 }
    })
  }

  invalidateMeasurements(): number { return ++this.#epoch }

  measure(id: string, height: number, epoch = this.#epoch): boolean {
    const row = this.#rows.find(item => item.id === id)
    if (!row || epoch !== this.#epoch) return false
    const changed = row.height !== height
    row.height = checkedHeight(height)
    row.measuredEpoch = epoch
    return changed
  }

  invalidate(id: string): void {
    const row = this.#rows.find(item => item.id === id)
    if (row) row.measuredEpoch = -1
  }

  #before(id: string | null): number {
    if (id === null) return this.size
    const rank = this.#rows.findIndex(row => row.id === id)
    if (rank < 0) throw new Error('Unknown layout anchor: ' + id)
    return rank
  }

  insertBefore(entry: LayoutEntry, anchor: string | null): void {
    if (this.#rows.some(row => row.id === entry.id)) throw new Error('Duplicate layout ID: ' + entry.id)
    this.#rows.splice(this.#before(anchor), 0, { id: entry.id, height: checkedHeight(entry.estimatedHeight), measuredEpoch: -1 })
  }

  remove(id: string): boolean {
    const index = this.#rows.findIndex(row => row.id === id)
    if (index < 0) return false
    this.#rows.splice(index, 1)
    return true
  }

  moveBefore(id: string, anchor: string | null): void {
    const from = this.#before(id), to = this.#before(anchor)
    if (from === to || from + 1 === to) return
    const [row] = this.#rows.splice(from, 1)
    this.#rows.splice(to > from ? to - 1 : to, 0, row)
  }

  position(id: string): LayoutPosition | undefined {
    return this.at(this.#rows.findIndex(row => row.id === id))
  }

  at(rank: number): LayoutPosition | undefined {
    if (!this.#rows[rank]) return
    let top = 0
    for (let i = 0; i < rank; i++) top += this.#rows[i].height
    return this.#position(this.#rows[rank], rank, top)
  }

  atOffset(offset: number): LayoutPosition | undefined {
    if (!Number.isFinite(offset) || offset < 0) return
    let top = 0
    for (const [rank, row] of this.#rows.entries()) {
      if (offset < top + row.height) return this.#position(row, rank, top)
      top += row.height
    }
  }

  range(start: number, end: number): LayoutPosition[] {
    if (!(end > start)) return []
    const result: LayoutPosition[] = []
    let top = 0
    for (const [rank, row] of this.#rows.entries()) {
      if (top >= end) break
      if (top + row.height > start) result.push(this.#position(row, rank, top))
      top += row.height
    }
    return result
  }

  captureAnchor(scrollTop: number, viewportY = 0): ScrollAnchor | undefined {
    const offset = scrollTop + viewportY
    const entry = this.atOffset(offset)
    if (!entry) return undefined
    return { id: entry.id, offsetInsideBlock: offset - entry.top, viewportY, layoutEpoch: this.#epoch, fallbackRank: entry.rank }
  }

  restoreAnchor(anchor: ScrollAnchor, viewportHeight = 0): number {
    const entry = this.position(anchor.id) ?? this.at(Math.min(anchor.fallbackRank, this.size - 1))
    if (!entry) return 0
    const offset = Math.min(entry.height, Math.max(0, anchor.offsetInsideBlock))
    return Math.min(Math.max(0, this.totalHeight - viewportHeight), Math.max(0, entry.top + offset - anchor.viewportY))
  }

  #position(node: Row, rank: number, top: number): LayoutPosition {
    return { id: node.id, rank, top, height: node.height, measured: node.measuredEpoch === this.#epoch }
  }
}

export const LayoutIndex: new (entries?: readonly LayoutEntry[]) => LayoutIndex = LayoutRows
