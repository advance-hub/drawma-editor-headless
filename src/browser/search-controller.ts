import type { DeltaPart, DocumentReader, Mark, Operation, Point } from '../core/index.ts'
import { objectReplacement, pointToDom, type SlotView } from './dom-slot.ts'
import { deltaForRange, type BrowserEdit } from './editing.ts'
import { documentMatches, findDocumentText, findPattern, type BrowserFindOptions } from './literal-search.ts'
import type { LogicalSelection } from './text-traversal.ts'
import { orderedSelection } from './text-traversal.ts'
import { searchRegex, type RegexMatches } from './regex-search.ts'

export interface SearchResult {
  readonly count: number
  readonly revision: number
  readonly index: number
  readonly selection: LogicalSelection
}

interface Matches {
  accepts(query: string, options: BrowserFindOptions): boolean
  find(request: number | 'fromCaret', caret?: Point): SearchResult | undefined
}

export type CreateMatches = (reader: DocumentReader, query: string, options: BrowserFindOptions, previous?: Matches) => Matches

// 独立版按文档顺序遍历，不为密集命中分配一组长期存活的选区。
function findByScan(engine: DocumentReader, query: string, options: BrowserFindOptions,
  request: number | 'fromCaret', caret?: Point): SearchResult | undefined {
  let first: LogicalSelection | undefined
  let found: LogicalSelection | undefined
  let count = 0, index = 0
  for (const selection of documentMatches(engine, query, options)) {
    first ??= selection
    const match = request === 'fromCaret'
      ? !found && (!caret || orderedSelection(engine, { anchor: caret, focus: selection.anchor })[0] === caret)
      : request < 0 || request === count
    if (match) { found = selection; index = count }
    count++
  }
  return first && { count, revision: engine.revision, index, selection: found ?? first }
}

interface SearchPorts {
  readonly createMatches?: CreateMatches
  workerFactory(): (() => Worker) | undefined
  reveal(id: string): void
  disposed(): boolean
  focus(): Point | undefined
  views(): Iterable<{ readonly id: string; readonly slots: ReadonlyMap<string, SlotView> }>
  visible(view: SlotView): boolean
  canReplace(): boolean
  marksAt(point: Point): readonly Mark[]
  apply(edit: BrowserEdit, before: LogicalSelection): void
}

/** 查询与缓存属于当前修订。替换计划必须通过宿主统一的历史和选区路径发布。 */
export class SearchController {
  readonly #engine: DocumentReader
  readonly #ports: SearchPorts
  #matches?: Matches
  #regexTask?: AbortController

  constructor(engine: DocumentReader, ports: SearchPorts) {
    this.#engine = engine
    this.#ports = ports
  }

  invalidate(): void {
    this.#matches = undefined
    this.#regexTask?.abort()
    this.#regexTask = undefined
  }

  findText(query: string, options?: BrowserFindOptions): readonly LogicalSelection[] {
    return this.#ports.disposed() ? [] : findDocumentText(this.#engine, query, options)
  }

  /** 仅供当前投影绘制高亮。正文或挂载窗口变化后应丢弃旧范围并重新枚举。 */
  *mountedMatchRanges(query: string, options: Omit<BrowserFindOptions, 'limit'> = {}): Generator<StaticRangeInit> {
    const pattern = findPattern(query, options)
    if (pattern) yield* this.#matchRanges(pattern)
  }

  *#matchRanges(source: RegExp | RegexMatches, valid?: () => boolean): Generator<StaticRangeInit> {
    if (this.#ports.disposed()) return
    for (const { id: blockId, slots } of this.#ports.views()) {
      for (const [slot, view] of slots) {
        if (!this.#ports.visible(view)) continue
        const range = (from: number, to: number) => {
          const start = pointToDom(view, { blockId, slot, offset: from, assoc: 1 })
          const end = pointToDom(view, { blockId, slot, offset: to, assoc: -1 })
          if (start && end) return { startContainer: start[0], startOffset: start[1], endContainer: end[0], endOffset: end[1] }
        }
        if (source instanceof RegExp) {
          const text = this.#engine.getText(blockId, slot)
          if (!text) continue
          for (const match of text.plainText().matchAll(source)) {
            const result = range(match.index, match.index + match[0].length)
            if (result) yield result
          }
        } else {
          const offsets = source.offsets(blockId, slot)
          if (!offsets) continue
          for (let i = 0; i < offsets.length; i += 2) {
            // 迭代器可能在任务取消或正文变更后才开始消费。
            if (valid && !valid()) return
            const result = range(offsets[i], offsets[i + 1])
            if (result) yield result
          }
        }
      }
    }
  }

  /** 返回绑定当前修订的查询句柄，不能把外部传入的范围当作正文写入位置。 */
  async prepareRegex(query: string, options: Omit<BrowserFindOptions, 'limit'> = {}, signal?: AbortSignal) {
    if (this.#ports.disposed()) throw new Error('编辑器已关闭')
    this.#regexTask?.abort()
    const task = this.#regexTask = new AbortController()
    const abort = () => task.abort()
    const revision = this.#engine.revision
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
    const valid = () => !this.#ports.disposed() && !signal?.aborted && !task.signal.aborted && revision === this.#engine.revision
    try {
      const matches = await searchRegex(this.#engine, query, options, task.signal, this.#ports.workerFactory())
      task.signal.throwIfAborted()
      return {
        count: matches.count,
        find: (index: number | 'fromCaret', reveal = false) => {
          if (!valid()) return
          const match = matches.find(this.#engine, index === 'fromCaret' ? 0 : index,
            index === 'fromCaret' ? this.#ports.focus() : undefined)
          if (match && reveal) this.#ports.reveal(match.selection.focus.blockId)
          return match
        },
        ranges: () => valid() ? this.#matchRanges(matches, valid) : undefined,
        replace: (replacement: string, target: 'all' | { index: number; revision: number }) => {
          if (!valid()) return 0
          if (target === 'all') return this.#replaceMatches(matches.all(), replacement)
          if (target.revision !== revision || target.index < 0 || !Number.isSafeInteger(target.index) || target.index >= matches.count) return 0
          return this.#replaceMatches([matches.find(this.#engine, target.index)!.selection], replacement)
        },
      }
    } finally { signal?.removeEventListener('abort', abort) }
  }

  findMatch(query: string, index: number | 'fromCaret', options: Omit<BrowserFindOptions, 'limit'> = {}) {
    if (this.#ports.disposed()) return
    const create = this.#ports.createMatches
    if (!create) return findByScan(this.#engine, query, options, index, index === 'fromCaret' ? this.#ports.focus() : undefined)
    if (!this.#matches?.accepts(query, options)) {
      if (!query || query.length > 4096) {
        this.#matches = undefined
        return
      }
      this.#matches = create(this.#engine, query, options, this.#matches)
    }
    return this.#matches.find(index, index === 'fromCaret' ? this.#ports.focus() : undefined)
  }

  replaceText(query: string, replacement: string, target: 'all' | { index: number; revision: number },
    options: Omit<BrowserFindOptions, 'limit'> = {}): number {
    if (query.includes(objectReplacement)) return 0
    if (target !== 'all' && (target.revision !== this.#engine.revision || !Number.isSafeInteger(target.index) || target.index < 0)) return 0
    const cached = target !== 'all' && this.#matches?.accepts(query, options) ? this.#matches.find(target.index) : undefined
    // 导航越界时回到第一处，单项替换则必须精确命中目标序号。
    if (target !== 'all' && cached && cached.index !== target.index) return 0
    return this.#replaceMatches(cached ? [cached.selection] : documentMatches(this.#engine, query, options), replacement,
      cached || target === 'all' ? undefined : target.index)
  }

  #replaceMatches(matches: Iterable<LogicalSelection>, replacement: string, singleIndex?: number): number {
    if (!this.#ports.canReplace() ||
      !replacement.isWellFormed() || replacement.includes(objectReplacement)) return 0
    const operations: Operation[] = []
    let first: LogicalSelection | undefined
    let previous: Point | undefined
    let delta: DeltaPart[] = []
    let count = 0
    let index = 0
    let inserted = 0
    for (const match of matches) {
      if (singleIndex !== undefined && index++ !== singleIndex) continue
      const { anchor, focus } = match
      if (!previous || previous.blockId !== anchor.blockId || previous.slot !== anchor.slot) {
        delta = []
        operations.push({ kind: 'text.delta', id: anchor.blockId, slot: anchor.slot, delta })
        previous = undefined
      }
      // 各段保留量都相对原文中上一次命中的末尾，插入字符不参与下一次匹配。
      const gap = anchor.offset - (previous?.offset ?? 0)
      inserted += replacement.length
      if (operations.length > this.#engine.limits.maxOperations || inserted > this.#engine.limits.maxTransactionBytes) {
        throw new Error('替换内容超出单次编辑上限，请缩小查找范围。')
      }
      const runs = replacement ? [{ text: replacement, marks: this.#ports.marksAt(anchor) }] : []
      delta.push(...deltaForRange(gap, gap + focus.offset - anchor.offset, runs))
      previous = focus
      first ??= match
      count++
      if (singleIndex !== undefined) break
    }
    if (!first) return 0
    const cursor = { ...first.anchor, offset: first.anchor.offset + replacement.length }
    this.#ports.apply({ operations, cursor }, first)
    return count
  }
}
