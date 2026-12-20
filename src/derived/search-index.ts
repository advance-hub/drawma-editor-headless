import type { TextBuffer } from '../core/index.ts'
import type { RevisionCursor } from './diff-history.ts'

const idleDelayMs = 50
const sliceBudgetMs = 6

// 独立 Core 的类型配置不依赖 DOM 或 Node。缺少计时器的宿主仍可主动查询。
const host = globalThis as {
  readonly setTimeout?: (callback: () => void, delay: number) => unknown
  readonly clearTimeout?: (timer: unknown) => void
  readonly performance?: { now(): number }
}

function now(): number {
  return host.performance?.now() ?? Date.now()
}

/** 缓存每个块最近的不可变输入，空闲时更新；主动查询可同步推进到最新游标。 */
export class SearchIndex {
  readonly #pending = new Map<string, readonly TextBuffer[]>()
  readonly #termsByBlock = new Map<string, ReadonlySet<string>>()
  readonly #blocksByTerm = new Map<string, Set<string>>()
  readonly #termsByBuffer = new WeakMap<TextBuffer, ReadonlySet<string>>()
  #waiting = new WeakSet<TextBuffer>()
  readonly #segmenter: Intl.Segmenter
  readonly #onSettled: (() => void) | undefined
  #target: RevisionCursor | undefined
  #timer: unknown

  constructor(segmenter: Intl.Segmenter, onSettled?: () => void) {
    this.#segmenter = segmenter
    this.#onSettled = onSettled
  }

  get cursor(): RevisionCursor | undefined {
    return this.#pending.size ? undefined : this.#target
  }

  mark(id: string, buffers: readonly TextBuffer[]): void {
    this.#pending.set(id, buffers)
  }

  defer(buffer: TextBuffer): void {
    this.#waiting.add(buffer)
  }

  complete(buffer: TextBuffer, terms?: readonly string[]): void {
    this.#waiting.delete(buffer)
    if (terms) this.#termsByBuffer.set(buffer, new Set(terms))
  }

  advance(at: RevisionCursor, changed: boolean): void {
    this.#target = at
    // 持续输入时也要处理其他块，已有的时间片不能被新提交延后。
    if (changed && this.#pending.size && this.#timer === undefined) {
      this.#schedule(idleDelayMs)
    }
  }

  search(query: string): readonly string[] {
    const keys = this.#tokenize(query)
    if (!keys.size) return Object.freeze([])
    this.#cancelTimer()
    this.#consume(Infinity, true)
    return this.#matches(keys)
  }

  lookupIndexed(query: string): readonly string[] {
    return this.#matches(this.#tokenize(query))
  }

  #matches(keys: ReadonlySet<string>): readonly string[] {
    const matches = [...keys].map(term => this.#blocksByTerm.get(term)).sort((a, b) => (a?.size ?? 0) - (b?.size ?? 0))
    return Object.freeze([...(matches[0] ?? [])].filter(id => matches.every(group => group?.has(id))).sort())
  }

  clear(): void {
    this.#cancelTimer()
    this.#pending.clear()
    this.#waiting = new WeakSet()
    this.#termsByBlock.clear()
    this.#blocksByTerm.clear()
    this.#target = undefined
  }

  #cancelTimer(): void {
    if (this.#timer !== undefined) host.clearTimeout?.(this.#timer)
    this.#timer = undefined
  }

  #schedule(delay: number): void {
    const timer = host.setTimeout?.(() => {
      this.#timer = undefined
      if (this.#consume(now() + sliceBudgetMs, false)) this.#schedule(0)
      else if (!this.#pending.size) this.#onSettled?.()
    }, delay)
    this.#timer = timer
    if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
  }

  #consume(deadline: number, force: boolean): boolean {
    // 只提交仍在待处理集合中的缓冲区。Worker 未完成时由结果通知再次推进。
    for (const [id, buffers] of this.#pending) {
      if (!force && buffers.some(buffer => this.#waiting.has(buffer) && !this.#termsByBuffer.has(buffer))) continue
      this.#reindex(id, buffers)
      this.#pending.delete(id)
      if (now() >= deadline) return this.#pending.size > 0
    }
    return false
  }

  #tokenize(text: string): ReadonlySet<string> {
    const words = new Set<string>()
    for (const { segment, isWordLike } of this.#segmenter.segment(text)) {
      if (isWordLike) words.add(segment.normalize('NFKC').toLowerCase())
    }
    return words
  }

  #reindex(id: string, buffers: readonly TextBuffer[]): void {
    const after = new Set<string>()
    for (const buffer of buffers) {
      let terms = this.#termsByBuffer.get(buffer)
      if (!terms) {
        terms = this.#tokenize(buffer.plainText())
        this.#termsByBuffer.set(buffer, terms)
      }
      for (const term of terms) after.add(term)
    }
    const before = this.#termsByBlock.get(id)
    for (const term of before ?? []) {
      if (after.has(term)) continue
      const group = this.#blocksByTerm.get(term)!
      group.delete(id)
      if (!group.size) this.#blocksByTerm.delete(term)
    }
    for (const term of after) {
      if (before?.has(term)) continue
      let group = this.#blocksByTerm.get(term)
      if (!group) this.#blocksByTerm.set(term, group = new Set())
      group.add(id)
    }
    if (after.size) this.#termsByBlock.set(id, after)
    else this.#termsByBlock.delete(id)
  }
}
