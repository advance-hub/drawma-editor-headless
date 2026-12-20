import { HeadingProjection, type HeadingEntry } from './outline.ts'
import type { BlockRecord, Commit, DocumentReader, TextBuffer, WriteView } from '../core/index.ts'
import { createProjectionDependency } from '../reactive/index.ts'
import { DiffHistory, utf8Length } from './diff-history.ts'
import type { DeltaResult, DiffHistoryOptions, RevisionCursor } from './diff-history.ts'
import { SearchIndex } from './search-index.ts'
import type { TextIndexWorker } from './text-index-worker.ts'
import { countWords, recountChangedWords, textChanges, type TextChangeHint, type WordCount } from './word-count.ts'

export * from './diff-history.ts'
export * from './text-index-worker.ts'

export { observeOutline, type HeadingEntry } from './outline.ts'

export type IndexChange =
  | { readonly kind: 'word-count'; readonly count: number }
  | { readonly kind: 'heading'; readonly id: string }
  | { readonly kind: 'heading-order' }
  /** 块的纯文本变化。具体词项在搜索索引推进后确定。 */
  | { readonly kind: 'search'; readonly id: string }
  | { readonly kind: 'reference'; readonly resourceId: string }

export interface DocumentIndexesOptions {
  readonly search?: boolean
  readonly history?: DiffHistoryOptions
  readonly locale?: string
  readonly referenceOf?: (block: BlockRecord) => readonly string[]
  /** 提供由索引独占的 Worker。长槽的完整分词交给 Worker，精确的字数差分仍同步更新。 */
  readonly deferredText?: { readonly worker: TextIndexWorker; readonly minLength?: number }
}

export type IndexedResult<T> =
  | { readonly kind: 'ready'; readonly indexedAt: RevisionCursor; readonly value: T }
  | { readonly kind: 'pending' | 'error'; readonly target: RevisionCursor; readonly indexedAt?: RevisionCursor }

interface SlotProjection {
  readonly buffer: TextBuffer
  at?: RevisionCursor
  count?: WordCount
}

const timers = globalThis as {
  readonly setTimeout?: (callback: () => void, delay: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
}

function put(map: Map<string, Set<string>>, key: string, block: string): void {
  let group = map.get(key)
  if (!group) map.set(key, group = new Set())
  group.add(block)
}

function remove(map: Map<string, Set<string>>, key: string, block: string): void {
  const group = map.get(key)
  group?.delete(block)
  if (!group?.size) map.delete(key)
}

export class DocumentIndexes {
  readonly #slots = new Map<string, Map<string, SlotProjection>>()
  readonly #worker: TextIndexWorker | undefined
  readonly #minLength: number
  readonly #locale: string
  readonly #pending = new Set<SlotProjection>()
  readonly #tasks = new Set<SlotProjection>()
  readonly #queued = new Set<SlotProjection>()
  readonly #failed = new Set<SlotProjection>()
  readonly #deferredListeners = new Set<() => void>()
  #activeTask: SlotProjection | undefined
  #workerTimer: unknown
  #indexedAt: RevisionCursor | undefined
  readonly #headings: HeadingProjection
  readonly #references = new Map<string, Set<string>>()
  readonly #referencesByBlock = new Map<string, ReadonlySet<string>>()
  readonly #engine: DocumentReader
  readonly #segmenter: Intl.Segmenter
  readonly #search: SearchIndex | undefined
  readonly #referenceOf: (block: BlockRecord) => readonly string[]
  readonly #history: DiffHistory<IndexChange> | undefined
  readonly #unsubscribe: () => void
  readonly #unsubscribeDeferredCommit: (() => void) | undefined
  readonly #wordCountDependency: ReturnType<typeof createProjectionDependency>
  readonly #outlineDependency: ReturnType<typeof createProjectionDependency>
  readonly #referencesDependency: ReturnType<typeof createProjectionDependency>
  #total = 0
  #dirty = false
  #disposed = false
  #notifyAfterCommit = false

  constructor(engine: DocumentReader, options: DocumentIndexesOptions = {}) {
    this.#engine = engine
    this.#headings = new HeadingProjection(engine, 1)
    this.#locale = options.locale ?? 'und'
    this.#segmenter = new Intl.Segmenter(this.#locale, { granularity: 'word' })
    this.#worker = options.deferredText?.worker
    this.#minLength = options.deferredText?.minLength ?? 16_384
    if (!Number.isSafeInteger(this.#minLength) || this.#minLength < 1) throw new RangeError('文本延迟索引门槛应为正整数')
    this.#search = options.search ? new SearchIndex(this.#segmenter, () => this.#notifyDeferred()) : undefined
    this.#referenceOf = options.referenceOf ?? (() => [])
    this.#history = options.history && new DiffHistory(this.cursor, options.history)
    this.#wordCountDependency = createProjectionDependency(engine)
    this.#outlineDependency = createProjectionDependency(engine)
    this.#referencesDependency = createProjectionDependency(engine)
    this.#rebuild()
    this.#unsubscribe = engine.subscribe((commit, writes) => {
      try {
        if (this.#dirty) {
          this.#rebuild()
          this.#invalidateAll()
        } else {
          this.#apply(commit, writes)
        }
      } catch (error) {
        this.#dirty = true
        this.#history?.reset(this.cursor)
        this.#search?.clear()
        this.#invalidateAll()
        throw error
      }
    }, { phase: 'projection' })
    this.#unsubscribeDeferredCommit = this.#worker && engine.subscribe(() => {
      if (!this.#notifyAfterCommit && !this.#tasks.size) return
      this.#notifyAfterCommit = false
      this.#notifyDeferred()
    })
  }

  get cursor(): RevisionCursor {
    return Object.freeze({ epoch: this.#engine.epoch, engineGeneration: this.#engine.engineGeneration,
      revision: this.#engine.revision })
  }

  /** 兼容同步字数查询。交互界面应订阅 wordCountState。 */
  get wordCount(): number { return this.countWordsExact() }

  /** 导出等需要同步精确结果时调用，可能在当前线程完成待处理长槽。 */
  countWordsExact(): number {
    this.#wordCountDependency.read()
    this.#assertReady()
    if (this.#pending.size) this.#finishCounts()
    return this.#total
  }

  /** 无同步分词。尚未完成的版本只返回状态与游标。 */
  get wordCountState(): IndexedResult<number> {
    this.#assertReady()
    return this.#pending.size
      ? { kind: this.#hasFailedCount() ? 'error' : 'pending', target: this.cursor, indexedAt: this.#indexedAt }
      : { kind: 'ready', indexedAt: this.cursor, value: this.#total }
  }

  subscribeDeferredText(listener: () => void): () => void {
    this.#assertReady()
    this.#deferredListeners.add(listener)
    return () => { this.#deferredListeners.delete(listener) }
  }

  retryDeferredText(): void {
    this.#assertReady()
    if (!this.#failed.size) return
    for (const slot of this.#failed) this.#queued.add(slot)
    this.#failed.clear()
    this.#scheduleWorker()
    this.#notifyDeferred()
  }

  #hasFailedCount(): boolean {
    for (const slot of this.#failed) if (this.#pending.has(slot)) return true
    return false
  }

  outline(): readonly HeadingEntry[] {
    this.#outlineDependency.read()
    this.#assertReady()
    return this.#headings.snapshot()
  }

  search(query: string): readonly string[] {
    this.#assertReady()
    if (!this.#search) throw new Error('Search index is disabled')
    return this.#search.search(query)
  }

  lookupIndexed(query: string): IndexedResult<readonly string[]> {
    this.#assertReady()
    if (!this.#search) throw new Error('Search index is disabled')
    const at = this.#search.cursor
    return at ? { kind: 'ready', indexedAt: at, value: this.#search.lookupIndexed(query) }
      : { kind: this.#failed.size ? 'error' : 'pending', target: this.cursor }
  }

  /** 后台词项全部可用时返回游标。主动调用 search 始终得到当前版本。 */
  get searchCursor(): RevisionCursor | undefined {
    this.#assertReady()
    return this.#search?.cursor
  }

  references(resourceId: string): readonly string[] {
    this.#referencesDependency.read()
    this.#assertReady()
    return Object.freeze([...(this.#references.get(resourceId) ?? [])].sort())
  }

  changesSince(cursor: RevisionCursor, filter?: (change: IndexChange) => boolean): DeltaResult<IndexChange> {
    this.#assertReady()
    if (this.#pending.size) return { kind: 'reset', at: this.#indexedAt ?? this.cursor }
    return this.#history?.read(cursor, filter) ?? { kind: 'reset', at: this.cursor }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#unsubscribeDeferredCommit?.()
    this.#clear()
    this.#worker?.dispose()
    this.#deferredListeners.clear()
    this.#history?.reset(this.cursor)
  }

  #assertReady(): void {
    if (this.#disposed) throw new Error('DocumentIndexes is disposed')
    if (this.#dirty) this.#rebuild()
  }

  #clear(): void {
    this.#slots.clear()
    this.#pending.clear()
    this.#tasks.clear()
    this.#queued.clear()
    this.#failed.clear()
    this.#cancelActiveTask()
    this.#indexedAt = undefined
    if (this.#workerTimer !== undefined) timers.clearTimeout?.(this.#workerTimer)
    this.#workerTimer = undefined
    this.#search?.clear()
    this.#references.clear()
    this.#referencesByBlock.clear()
    this.#headings.clear()
    this.#total = 0
  }

  #rebuild(): void {
    this.#clear()
    this.#engine.readonly(() => {
      const pending = [this.#engine.rootId]
      while (pending.length) {
        const id = pending.pop()!
        const block = this.#engine.getBlock(id)!
        for (const slot of Object.keys(this.#engine.schema.get(block.type)?.slots ?? {})) {
          this.#setSlot(id, slot, undefined, this.#engine.getText(id, slot), undefined)
        }
        if (this.#slots.has(id)) this.#markSearch(id)
        this.#headings.update(id, block)
        this.#replaceReferences(id, this.#referenceOf(block))
        for (const child of this.#engine.iterateChildren(id)) pending.push(child)
      }
    })
    const cursor = this.cursor
    if (!this.#pending.size) this.#indexedAt = cursor
    this.#search?.advance(cursor, true)
    this.#history?.reset(cursor)
    this.#dirty = false
  }

  #invalidateAll(): void {
    this.#wordCountDependency.invalidate()
    this.#outlineDependency.invalidate()
    this.#referencesDependency.invalidate()
  }

  #markSearch(id: string): void {
    if (!this.#search) return
    const buffers: TextBuffer[] = []
    for (const slot of this.#slots.get(id)?.values() ?? []) buffers.push(slot.buffer)
    this.#search.mark(id, buffers)
  }

  #setSlot(id: string, slot: string, before: TextBuffer | undefined, after: TextBuffer | undefined, hint: TextChangeHint): void {
    let slots = this.#slots.get(id)
    const previous = slots?.get(slot)
    this.#total -= previous?.count?.total ?? 0
    if (previous) {
      this.#pending.delete(previous)
      this.#tasks.delete(previous)
      this.#queued.delete(previous)
      this.#failed.delete(previous)
    }
    if (after?.length) {
      const value = recountChangedWords(previous?.count, before, after, hint, this.#segmenter)
      const projected: SlotProjection = { buffer: after, count: value }
      if (!slots) this.#slots.set(id, slots = new Map())
      slots.set(slot, projected)
      if (this.#worker && after.length >= this.#minLength && (!value || this.#search)) {
        projected.at = this.cursor
        this.#search?.defer(after)
        if (!value) this.#pending.add(projected)
        this.#tasks.add(projected)
        this.#queued.add(projected)
        this.#scheduleWorker()
      } else {
        this.#cancelObsoleteTask()
        projected.count ??= countWords(after.plainText(), this.#segmenter)
      }
      this.#total += projected.count?.total ?? 0
    } else {
      this.#cancelObsoleteTask()
      slots?.delete(slot)
      if (!slots?.size) this.#slots.delete(id)
    }
  }

  #cancelObsoleteTask(): void {
    if (this.#activeTask && !this.#tasks.has(this.#activeTask)) this.#cancelActiveTask()
  }

  #cancelActiveTask(): void {
    if (!this.#activeTask) return
    try { this.#worker?.cancel?.() }
    catch { /* 旧请求的结果已失效，取消失败时仍由原请求自然退出。 */ }
  }

  #scheduleWorker(): void {
    if (this.#disposed || this.#activeTask || this.#workerTimer !== undefined || !this.#queued.size) return
    const start = () => {
      this.#workerTimer = undefined
      void this.#runWorker()
    }
    if (timers.setTimeout) this.#workerTimer = timers.setTimeout(start, 0)
    else {
      this.#workerTimer = true
      void Promise.resolve().then(start)
    }
  }

  async #runWorker(): Promise<void> {
    if (this.#disposed || this.#activeTask) return
    const slot = this.#queued.values().next().value
    if (!slot) return
    this.#queued.delete(slot)
    this.#activeTask = slot
    try {
      const result = await this.#worker!.segment({
        at: slot.at!, locale: this.#locale, search: !!this.#search, text: slot.buffer.plainText(),
      })
      if (!this.#tasks.has(slot)) return
      if (!Number.isSafeInteger(result.count.total) || result.count.total < 0 || result.count.total > slot.buffer.length ||
          !['simple', 'ascii', 'unicode'].includes(result.count.alphabet) ||
          (this.#search && (!Array.isArray(result.terms) || result.terms.some(term => typeof term !== 'string')))) {
        throw new Error('文本索引 Worker 返回值无效')
      }
      const resolvedCount = this.#setDeferredCount(slot, result.count)
      this.#tasks.delete(slot)
      this.#search?.complete(slot.buffer, result.terms)
      this.#advanceDeferred(resolvedCount)
      this.#notifyDeferred()
    } catch {
      if (this.#tasks.has(slot)) {
        this.#failed.add(slot)
        this.#notifyDeferred()
      }
    } finally {
      this.#activeTask = undefined
      this.#scheduleWorker()
    }
  }

  #setDeferredCount(slot: SlotProjection, count: WordCount): boolean {
    if (!this.#pending.delete(slot)) return false
    slot.count = count
    this.#total += count.total
    return true
  }

  #finishCounts(): void {
    for (const slot of this.#pending) {
      this.#setDeferredCount(slot, countWords(slot.buffer.plainText(), this.#segmenter))
      if (!this.#search) {
        this.#tasks.delete(slot)
        this.#queued.delete(slot)
        this.#failed.delete(slot)
      }
    }
    this.#cancelObsoleteTask()
    this.#advanceDeferred(true)
  }

  #advanceDeferred(resetHistory: boolean): void {
    const cursor = this.cursor
    this.#search?.advance(cursor, true)
    if (this.#pending.size) return
    this.#indexedAt = cursor
    // 中间版本没有精确字数，完成时建立新游标而非补造差分。
    if (resetHistory) this.#history?.reset(cursor)
  }

  #notifyDeferred(): void {
    if (this.#disposed) return
    for (const listener of [...this.#deferredListeners]) {
      try { listener() }
      catch { /* 外部订阅者不改变索引结果。 */ }
    }
  }

  #replaceReferences(id: string, values: readonly string[]): Set<string> {
    const previous = this.#referencesByBlock.get(id)
    const next = new Set(values)
    const changed = this.#replaceGroups(this.#references, id, previous, next)
    if (next.size) this.#referencesByBlock.set(id, next)
    else this.#referencesByBlock.delete(id)
    return changed
  }

  #replaceGroups(index: Map<string, Set<string>>, id: string, oldValues: ReadonlySet<string> | undefined, newValues: ReadonlySet<string>): Set<string> {
    const changed = new Set<string>()
    for (const value of oldValues ?? []) {
      if (newValues.has(value)) continue
      remove(index, value, id)
      changed.add(value)
    }
    for (const value of newValues) {
      if (oldValues?.has(value)) continue
      put(index, value, id)
      changed.add(value)
    }
    return changed
  }

  #apply(commit: Commit, writes: WriteView): void {
    const changes = this.#history ? [] as IndexChange[] : undefined
    const headings = new Set<string>()
    const resources = new Set<string>()
    const searchChanges = new Set<string>()
    const contentHints = textChanges(commit.ops)
    const total = this.#total
    const hadPending = this.#pending.size > 0
    let hasCountChanges = false
    writes.forEachRecord(null, (id, _before, record) => {
      headings.add(id)
      const values = record ? this.#referenceOf(record) : []
      for (const resource of this.#replaceReferences(id, values)) resources.add(resource)
    })
    writes.forEachTextSlot((id, slot, before, after) => {
      const hint = contentHints.get(id)?.get(slot)
      if (hint === 'format') return
      hasCountChanges = true
      if (slot === 'body' && this.#engine.getBlock(id)?.type === 'heading') headings.add(id)
      if (this.#search) searchChanges.add(id)
      this.#setSlot(id, slot, before, after, hint)
    })
    // 标签变动和结构重排各自失效，普通文本编辑不会遍历目录。
    let orderChanged = false
    writes.forEachChangedChildren(() => { orderChanged = true })
    if (orderChanged && this.#headings.reorder()) {
      this.#outlineDependency.invalidate()
      changes?.push(Object.freeze({ kind: 'heading-order' }))
    }
    for (const id of headings) {
      if (this.#headings.update(id, this.#engine.getBlock(id))) {
        this.#outlineDependency.invalidate()
        changes?.push(Object.freeze({ kind: 'heading', id }))
      }
    }
    for (const id of searchChanges) {
      this.#markSearch(id)
      changes?.push(Object.freeze({ kind: 'search', id }))
    }
    if (resources.size) this.#referencesDependency.invalidate()
    for (const resourceId of resources) changes?.push(Object.freeze({ kind: 'reference', resourceId }))
    if (total !== this.#total || (hasCountChanges && this.#pending.size)) {
      this.#wordCountDependency.invalidate()
      if (!this.#pending.size) changes?.push(Object.freeze({ kind: 'word-count', count: this.#total }))
    }
    const cursor = this.cursor
    this.#search?.advance(cursor, searchChanges.size > 0)
    if (!this.#pending.size) this.#indexedAt = cursor
    if (hadPending || hasCountChanges) this.#notifyAfterCommit = true
    if (changes && !this.#pending.size) {
      if (hadPending) this.#history!.reset(cursor)
      else this.#history!.append(cursor, changes, changes.length ? utf8Length(JSON.stringify(changes)) : 0)
    }
  }
}
