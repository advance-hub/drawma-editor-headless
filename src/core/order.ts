type Page = readonly string[]
export const sequencePageSize = 128
export const sequencePromotionSize = 1_024
const demotionSize = sequencePromotionSize / 2

export interface SequenceLocation {
  readonly page: Page
  readonly slot: number
}

type Locate = (id: string, location: SequenceLocation | undefined) => void

/** 短列表直接使用数组。宽列表只复制受影响的页及页目录，定位索引由事务维护。 */
export class OrderedSequence implements Iterable<string> {
  static readonly empty = new OrderedSequence([], [])
  readonly length: number
  readonly #short: readonly string[] | undefined
  readonly #pages: readonly Page[]
  readonly #ends: readonly number[]
  #array: { value?: readonly string[] }

  private constructor(short: readonly string[] | undefined, pages: readonly Page[]) {
    this.#short = short
    this.#pages = pages
    let count = 0
    this.#ends = pages.map((page) => count += page.length)
    this.length = short?.length ?? count
    this.#array = short === undefined ? {} : { value: Object.freeze(short) }
  }

  static from(ids: readonly string[], locate: Locate): OrderedSequence {
    if (!ids.length) return OrderedSequence.empty
    if (ids.length < sequencePromotionSize) return new OrderedSequence(ids.slice(), [])
    const pages: Page[] = []
    for (let offset = 0; offset < ids.length; offset += sequencePageSize) {
      pages.push(OrderedSequence.#page(ids.slice(offset, offset + sequencePageSize), locate))
    }
    return new OrderedSequence(undefined, pages)
  }

  static #page(ids: string[], locate: Locate): Page {
    const page = Object.freeze(ids)
    for (let slot = 0; slot < page.length; slot++) locate(page[slot], { page, slot })
    return page
  }

  #pageFor(rank: number): number {
    let first = 0
    let last = this.#pages.length - 1
    while (first < last) {
      const mid = first + ((last - first) >>> 1)
      if (this.#ends[mid] <= rank) first = mid + 1
      else last = mid
    }
    return first
  }

  #pageStart(index: number): number {
    return this.#ends[index - 1] ?? 0
  }

  at(rank: number): string | undefined {
    if (rank < 0 || rank >= this.length || !Number.isInteger(rank)) return undefined
    if (this.#short) return this.#short[rank]
    const index = this.#pageFor(rank)
    return this.#pages[index][rank - this.#pageStart(index)]
  }

  rank(id: string, location: SequenceLocation | undefined): number | undefined {
    if (this.#short) {
      const index = this.#short.indexOf(id)
      return index < 0 ? undefined : index
    }
    if (!location || location.page[location.slot] !== id) return undefined
    const page = this.#pages.indexOf(location.page)
    return page < 0 ? undefined : this.#pageStart(page) + location.slot
  }

  *iterate(from = 0, count = this.length - from): IterableIterator<string> {
    const end = Math.min(from + count, this.length)
    if (from < 0 || from >= end) return
    if (this.#short) {
      for (let rank = from; rank < end; rank++) yield this.#short[rank]
      return
    }
    let index = this.#pageFor(from)
    let offset = from - this.#pageStart(index)
    for (let rank = from; rank < end; index++, offset = 0) {
      const page = this.#pages[index]
      for (; offset < page.length && rank < end; offset++, rank++) yield page[offset]
    }
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.iterate()
  }

  toArray(): readonly string[] {
    return this.#array.value ??= Object.freeze([...this.iterate()])
  }

  insert(rank: number, id: string, locate: Locate): OrderedSequence {
    if (this.#short) {
      const ids = this.#short.slice()
      ids.splice(rank, 0, id)
      return ids.length >= sequencePromotionSize ? OrderedSequence.from(ids, locate) : new OrderedSequence(ids, [])
    }
    const index = this.#pageFor(rank)
    const contents = this.#pages[index].slice()
    contents.splice(rank - this.#pageStart(index), 0, id)
    const pages = this.#pages.slice()
    if (contents.length > sequencePageSize) {
      const tail = contents.splice(contents.length >>> 1)
      pages.splice(index, 1, OrderedSequence.#page(contents, locate), OrderedSequence.#page(tail, locate))
    } else {
      pages[index] = OrderedSequence.#page(contents, locate)
    }
    return new OrderedSequence(undefined, pages)
  }

  /** 同一锚点的连续插入只复制一次命中页，其它页和定位保持共享。 */
  insertMany(rank: number, ids: readonly string[], locate: Locate): OrderedSequence {
    if (!ids.length) return this
    if (this.#short) {
      const all = this.#short.slice(0, rank).concat(ids, this.#short.slice(rank))
      return all.length < sequencePromotionSize ? new OrderedSequence(all, []) : OrderedSequence.from(all, locate)
    }
    const index = this.#pageFor(rank)
    const offset = rank - this.#pageStart(index)
    const page = this.#pages[index]
    const contents = page.slice(0, offset).concat(ids, page.slice(offset))
    const pages = this.#pages.slice(0, index)
    for (let i = 0; i < contents.length; i += sequencePageSize) {
      pages.push(OrderedSequence.#page(contents.slice(i, i + sequencePageSize), locate))
    }
    return new OrderedSequence(undefined, pages.concat(this.#pages.slice(index + 1)))
  }

  remove(rank: number, locate: Locate): OrderedSequence {
    if (this.#short) {
      const ids = this.#short.slice()
      ids.splice(rank, 1)
      return ids.length ? new OrderedSequence(ids, []) : OrderedSequence.empty
    }
    if (this.length - 1 < demotionSize) {
      const ids = [...this]
      for (const id of ids) locate(id, undefined)
      ids.splice(rank, 1)
      return new OrderedSequence(ids, [])
    }
    const index = this.#pageFor(rank)
    const contents = this.#pages[index].slice()
    const [removed] = contents.splice(rank - this.#pageStart(index), 1)
    locate(removed, undefined)
    const pages = this.#pages.slice()
    const previous = pages[index - 1]
    const next = pages[index + 1]
    if (!contents.length) {
      pages.splice(index, 1)
    } else if (contents.length < sequencePageSize / 2 && previous && previous.length + contents.length <= sequencePageSize) {
      pages.splice(index - 1, 2, OrderedSequence.#page([...previous, ...contents], locate))
    } else if (contents.length < sequencePageSize / 2 && next && next.length + contents.length <= sequencePageSize) {
      pages.splice(index, 2, OrderedSequence.#page([...contents, ...next], locate))
    } else {
      pages[index] = OrderedSequence.#page(contents, locate)
    }
    return new OrderedSequence(undefined, pages)
  }

  move(from: number, to: number, locate: Locate): OrderedSequence {
    if (from === to) return this
    if (this.#short) {
      const ids = this.#short.slice()
      const [id] = ids.splice(from, 1)
      ids.splice(to, 0, id)
      return new OrderedSequence(ids, [])
    }
    const id = this.at(from)!
    return this.remove(from, locate).insert(to, id, locate)
  }

  // 页边界可随分裂和收缩改变，比较按元素顺序，跳过共享页。
  equals(other: OrderedSequence): boolean {
    if (this === other || this.#array === other.#array) return true
    if (this.length !== other.length) return false
    const left = this.#short ? [this.#short] : this.#pages
    const right = other.#short ? [other.#short] : other.#pages
    let a = 0
    let b = 0
    let i = 0
    let j = 0
    while (a < left.length) {
      const leftPage = left[a]
      const rightPage = right[b]
      const count = Math.min(leftPage.length - i, rightPage.length - j)
      if (leftPage !== rightPage || i !== j) {
        for (let offset = 0; offset < count; offset++) {
          if (leftPage[i + offset] !== rightPage[j + offset]) return false
        }
      }
      i += count
      j += count
      if (i === leftPage.length) { a++; i = 0 }
      if (j === rightPage.length) { b++; j = 0 }
    }
    return true
  }

  preserveViewOf(original: OrderedSequence): void {
    this.#array = original.#array
  }

  sharesViewWith(other: OrderedSequence): boolean {
    return this.#array === other.#array
  }
}
