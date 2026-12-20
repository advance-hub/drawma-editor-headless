export interface RevisionCursor {
  readonly epoch: string
  /** 本机派生游标随引擎替换失效，即使服务端文档代际保持一致。 */
  readonly engineGeneration?: string
  readonly revision: number
}

export type DeltaResult<D> =
  | { readonly kind: 'delta'; readonly from: RevisionCursor; readonly to: RevisionCursor; readonly changes: readonly D[] }
  | { readonly kind: 'reset'; readonly at: RevisionCursor }

export interface DiffHistoryOptions {
  readonly maxEntries?: number
  readonly maxBytes?: number
  readonly maxAgeMs?: number
  readonly now?: () => number
}

interface Entry<D> {
  readonly revision: number
  readonly writtenAt: number
  readonly bytes: number
  readonly changes: readonly D[]
}

const nonAscii = /[^\x00-\x7f]/

export function utf8Length(text: string): number {
  // 历史操作中的结构键和 ID 通常为 ASCII，不为大批量删除逐个迭代字符。
  const first = text.search(nonAscii)
  if (first < 0) return text.length
  let bytes = text.length
  for (let i = first; i < text.length; i++) {
    const code = text.codePointAt(i)!
    if (code < 0x80) continue
    bytes += code < 0x800 ? 1 : 2
    // 四字节字符已计入两个代码单元，孤立代理项按三字节替换字符计。
    if (code > 0xffff) i++
  }
  return bytes
}

export class DiffHistory<D> {
  readonly #entries: Entry<D>[] = []
  readonly #maxEntries: number
  readonly #maxBytes: number
  readonly #maxAgeMs: number
  readonly #now: () => number
  #bytes = 0
  #floor: number
  #at: RevisionCursor

  constructor(at: RevisionCursor, options: DiffHistoryOptions = {}) {
    this.#at = Object.freeze({ ...at })
    this.#floor = at.revision
    this.#maxEntries = options.maxEntries ?? 128
    this.#maxBytes = options.maxBytes ?? 1024 * 1024
    this.#maxAgeMs = options.maxAgeMs ?? 5 * 60_000
    this.#now = options.now ?? Date.now
    for (const limit of [this.#maxEntries, this.#maxBytes, this.#maxAgeMs]) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid history limit')
    }
  }

  get cursor(): RevisionCursor { return this.#at }
  get bytes(): number {
    this.#evict(this.#now())
    return this.#bytes
  }

  reset(at: RevisionCursor): void {
    this.#entries.length = 0
    this.#bytes = 0
    this.#at = Object.freeze({ ...at })
    this.#floor = at.revision
  }

  append(at: RevisionCursor, changes: readonly D[], bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError('Invalid projection size')
    if (at.epoch !== this.#at.epoch || at.engineGeneration !== this.#at.engineGeneration || at.revision !== this.#at.revision + 1) {
      this.reset(at)
      return
    }
    try {
      const now = this.#now()
      // 空提交只推进游标，避免把无关操作计入保留条数。
      if (changes.length) {
        this.#entries.push({ revision: at.revision, writtenAt: now, bytes, changes: Object.freeze([...changes]) })
        this.#bytes += bytes
      }
      this.#at = Object.freeze({ ...at })
      this.#evict(now)
    } catch (error) {
      // 对应正文已经发布，这段投影只能从当前版本重置。
      this.reset(at)
      throw error
    }
  }

  read(from: RevisionCursor, matches?: (change: D) => boolean): DeltaResult<D> {
    this.#evict(this.#now())
    if (from.epoch !== this.#at.epoch || from.engineGeneration !== this.#at.engineGeneration || !Number.isSafeInteger(from.revision)
      || from.revision < this.#floor || from.revision > this.#at.revision) {
      return { kind: 'reset', at: this.#at }
    }
    const changes: D[] = []
    const entries = this.#entries.slice()
    const to = this.#at
    for (const entry of entries) {
      if (entry.revision <= from.revision) continue
      for (const change of entry.changes) if (!matches || matches(change)) changes.push(change)
    }
    return { kind: 'delta', from: Object.freeze({ ...from }), to, changes: Object.freeze(changes) }
  }

  #evict(now: number): void {
    while (this.#entries.length) {
      const oldest = this.#entries[0]
      if (this.#entries.length <= this.#maxEntries && this.#bytes <= this.#maxBytes
        && now - oldest.writtenAt < this.#maxAgeMs) break
      this.#entries.shift()
      this.#bytes -= oldest.bytes
      this.#floor = oldest.revision
    }
  }
}
