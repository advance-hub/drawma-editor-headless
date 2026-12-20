import { DocumentEngine, DocumentError, PositionMapping, type Commit, type DocumentReader, type MappedPoint, type MappedRange,
  type Operation, type RangeMappingPolicy, type TextRange, type VersionedPoint, type WriteView } from '../core/index.ts'
import { restoredContentBytes } from '../core/json.ts'
import { DiffHistory, utf8Length } from '../derived/diff-history.ts'
import type { DiffHistoryOptions } from '../derived/diff-history.ts'
import { captureHistorySelection, type HistorySelection } from './selection.ts'

export type { HistorySelection } from './selection.ts'

function historyBytes(ops: readonly Operation[]): number {
  let shells: Operation[] | undefined
  let contents = 0
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.kind !== 'block.restore') continue
    const size = restoredContentBytes(op.blocks)
    if (size === undefined) continue
    shells ??= ops.slice()
    shells[i] = { ...op, blocks: [] }
    contents += size
  }
  return contents + utf8Length(JSON.stringify(shells ?? ops))
}

export interface VersionedTextRange {
  readonly documentEpoch: string
  readonly engineGeneration: string
  readonly revision: number
  readonly range: TextRange
}

interface EditPart {
  readonly id: string
  readonly ops: readonly Operation[]
}

export interface HistoryChange {
  readonly parts: readonly EditPart[]
  readonly sourceSelection?: HistorySelection
  readonly targetSelection?: HistorySelection
}

interface Entry {
  readonly group?: string
  readonly createdAt: number
  parts: readonly EditPart[]
  bytes: number
  conflict?: string
  sourceSelection?: HistorySelection
  targetSelection?: HistorySelection
}

export type HistoryResult =
  | { readonly kind: 'applied'; readonly commit: Commit; readonly selection?: HistorySelection }
  | { readonly kind: 'empty' | 'noop' }
  | { readonly kind: 'conflict'; readonly reason: string }

const interruptedHistory = '正文已经变更，撤销历史无法安全同步'

export interface DocumentHistoryState {
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly undoConflict?: string
  readonly redoConflict?: string
}

/** 分别为撤销栈和重做栈创建映射，按从新到旧的顺序调用。无法安全映射时返回冲突原因。 */
export type ExternalHistoryMapper = (reader: DocumentReader, commit: Commit, writes: WriteView) =>
  (change: HistoryChange, newest: boolean) => HistoryChange | string

export interface DocumentHistoryOptions extends DiffHistoryOptions {
  readonly mapExternal?: ExternalHistoryMapper
  readonly executeEdit?: (ops: readonly Operation[], options: { readonly id?: string; readonly expectedRevision?: number }) => Commit
  readonly executeHistory?: (ops: readonly Operation[]) => Commit
}

export interface HistoryEditOptions {
  readonly group?: string
  readonly id?: string
  readonly expectedRevision?: number
  readonly selectionBefore?: HistorySelection
  readonly selectionAfter?: HistorySelection
}

export class DocumentHistory {
  readonly #engine: DocumentReader
  readonly #undo: Entry[] = []
  readonly #redo: Entry[] = []
  readonly #maxEntries: number
  readonly #maxBytes: number
  readonly #maxAgeMs: number
  readonly #now: () => number
  readonly #unsubscribe: () => void
  readonly #mapExternal?: ExternalHistoryMapper
  readonly #executeEdit: DocumentHistoryOptions['executeEdit']
  readonly #executeHistory: DocumentHistoryOptions['executeHistory']
  #edit?: HistoryEditOptions
  #groupCanContinue = false
  #applying = false
  #disposed = false
  #state?: DocumentHistoryState

  constructor(engine: DocumentReader, options: DocumentHistoryOptions = {}) {
    this.#engine = engine
    this.#maxEntries = options.maxEntries ?? 100
    this.#maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    this.#maxAgeMs = options.maxAgeMs ?? 30 * 60_000
    this.#now = options.now ?? Date.now
    this.#mapExternal = options.mapExternal
    this.#executeEdit = options.executeEdit ?? (engine instanceof DocumentEngine
      ? (ops, input) => engine.execute(ops, { ...input, origin: 'local', captureInverse: true }) : undefined)
    this.#executeHistory = options.executeHistory ?? (engine instanceof DocumentEngine
      ? ops => engine.execute(ops, { origin: 'history', captureInverse: true, expectedRevision: engine.revision }) : undefined)
    for (const limit of [this.#maxEntries, this.#maxBytes, this.#maxAgeMs]) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid undo history limit')
    }
    this.#unsubscribe = engine.subscribe((commit, writes) => {
      try { this.#observe(commit, writes) }
      catch (error) {
        if (commit.origin === 'local' && commit.inverse?.length && !this.#undo.length) {
          let createdAt = Date.now()
          try { createdAt = this.#now() } catch { /* 时钟异常仍保留撤销中断边界。 */ }
          this.#undo.push({ createdAt, parts: [], bytes: 0, conflict: interruptedHistory })
        }
        this.#interrupt()
        throw error
      }
    }, { phase: 'projection' })
  }

  get canUndo(): boolean {
    this.#prune()
    return this.#undo.length > 0
  }

  get canRedo(): boolean {
    this.#prune()
    return this.#redo.length > 0
  }

  getState(): DocumentHistoryState {
    this.#prune()
    const undo = this.#undo.at(-1)
    const redo = this.#redo.at(-1)
    const state = this.#state
    if (state && state.canUndo === !!undo && state.canRedo === !!redo &&
      state.undoConflict === undo?.conflict && state.redoConflict === redo?.conflict) return state
    return this.#state = Object.freeze({ canUndo: !!undo, canRedo: !!redo, undoConflict: undo?.conflict, redoConflict: redo?.conflict })
  }

  execute(ops: readonly Operation[], options: HistoryEditOptions = {}): Commit {
    this.#assertOpen()
    if (!this.#executeEdit) throw new DocumentError('lifecycle', '历史记录缺少编辑入口')
    this.#edit = { ...options, selectionBefore: captureHistorySelection(this.#engine, options.selectionBefore) }
    try {
      return this.#executeEdit(ops, { id: options.id, expectedRevision: options.expectedRevision })
    } finally {
      this.#edit = undefined
    }
  }

  undo(): HistoryResult {
    return this.#apply(this.#undo, this.#redo)
  }

  redo(): HistoryResult {
    return this.#apply(this.#redo, this.#undo)
  }

  /** 释放已标记的冲突项，使宿主能明确确认历史边界。 */
  discardConflict(direction: 'undo' | 'redo'): boolean {
    this.#assertOpen()
    this.#prune()
    const stack = direction === 'undo' ? this.#undo : this.#redo
    if (!stack.at(-1)?.conflict) return false
    stack.pop()
    this.#groupCanContinue = false
    return true
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#undo.length = 0
    this.#redo.length = 0
  }

  #assertOpen(): void {
    if (this.#disposed) throw new Error('DocumentHistory is disposed')
  }

  #newEntry(id: string, ops: readonly Operation[], group?: string): Entry {
    return { group, parts: [{ id, ops }], bytes: historyBytes(ops), createdAt: this.#now() }
  }

  #interrupt(): void {
    this.#groupCanContinue = false
    for (const entry of this.#undo) entry.conflict ??= interruptedHistory
    for (const entry of this.#redo) entry.conflict ??= interruptedHistory
  }

  #apply(from: Entry[], into: Entry[]): HistoryResult {
    this.#assertOpen()
    this.#prune()
    const entry = from.at(-1)
    if (!entry) return { kind: 'empty' }
    if (entry.conflict) return { kind: 'conflict', reason: entry.conflict }
    const operations = entry.parts.flatMap(part => part.ops)
    if (!operations.length) {
      from.pop()
      return { kind: 'noop' }
    }
    if (!this.#executeHistory) throw new DocumentError('lifecycle', '历史记录缺少撤销入口')
    this.#applying = true
    const revision = this.#engine.revision
    try {
      const commit = this.#executeHistory(operations)
      const selection = captureHistorySelection(this.#engine, entry.targetSelection)
      if (commit.inverse?.length) into.push({ ...this.#newEntry(commit.id, commit.inverse), sourceSelection: selection, targetSelection: entry.sourceSelection })
      from.pop()
      this.#groupCanContinue = false
      this.#prune()
      return selection ? { kind: 'applied', commit, selection } : { kind: 'applied', commit }
    } catch (error) {
      if (this.#engine.revision !== revision) {
        // 写入已经提交。保留显式冲突，避免再次应用同一个逆操作。
        if (!from.length) from.push({ ...entry, conflict: interruptedHistory })
        this.#interrupt()
        return { kind: 'conflict', reason: interruptedHistory }
      }
      if (!(error instanceof DocumentError) || error.code === 'lifecycle') throw error
      for (const item of from) item.conflict ??= error.message
      return { kind: 'conflict', reason: error.message }
    } finally {
      this.#applying = false
    }
  }

  #observe(commit: Commit, writes: WriteView): void {
    if (this.#applying) return
    this.#prune()
    if (commit.origin === 'local' && commit.inverse?.length) {
      const last = this.#undo.at(-1)
      const group = this.#edit?.group
      const sourceSelection = captureHistorySelection(this.#engine, this.#edit?.selectionAfter)
      if (last && !last.conflict && group && this.#groupCanContinue && last.group === group) {
        last.parts = [{ id: commit.id, ops: commit.inverse }, ...last.parts]
        last.bytes = historyBytes(last.parts.flatMap(part => part.ops))
        last.sourceSelection = sourceSelection
      } else {
        this.#undo.push({ ...this.#newEntry(commit.id, commit.inverse, group), sourceSelection, targetSelection: this.#edit?.selectionBefore })
      }
      this.#redo.length = 0
      this.#groupCanContinue = true
    } else if (commit.ops.length) {
      this.#groupCanContinue = false
      if (!this.#undo.length && !this.#redo.length) return
      // 外部提交可能使逆操作的位置失效。未提供宿主策略时，宁可保留冲突也不按旧坐标写入。
      if (!this.#mapExternal) {
        this.#interrupt()
        return
      }
      for (const stack of [this.#undo, this.#redo]) {
        if (stack.length) this.#transform(stack, this.#mapExternal(this.#engine, commit, writes))
      }
    }
    this.#prune()
  }

  #transform(stack: Entry[], map: ReturnType<ExternalHistoryMapper>): void {
    let conflict: string | undefined
    for (let index = stack.length - 1; index >= 0; index--) {
      const entry = stack[index]
      conflict ??= entry.conflict
      if (!conflict) {
        const { parts, sourceSelection, targetSelection } = entry
        const result = map({ parts, sourceSelection, targetSelection }, index === stack.length - 1)
        if (typeof result !== 'string') {
          entry.sourceSelection = result.sourceSelection
          entry.targetSelection = result.targetSelection
          entry.parts = result.parts
          entry.bytes = historyBytes(result.parts.flatMap(part => part.ops))
          continue
        }
        conflict = result || interruptedHistory
      }
      entry.conflict = conflict
    }
  }

  #prune(): void {
    const now = this.#now()
    for (const stack of [this.#undo, this.#redo]) {
      while (stack.length && now - stack[0].createdAt >= this.#maxAgeMs) stack.shift()
    }
    let bytes = [...this.#undo, ...this.#redo].reduce((sum, item) => sum + item.bytes, 0)
    while (this.#undo.length + this.#redo.length > this.#maxEntries || bytes > this.#maxBytes) {
      const firstUndo = this.#undo[0]
      const firstRedo = this.#redo[0]
      const oldest = !firstRedo || firstUndo && firstUndo.createdAt <= firstRedo.createdAt ? this.#undo : this.#redo
      bytes -= oldest.shift()!.bytes
    }
  }
}

export class PositionTimeline {
  readonly #engine: DocumentReader
  readonly #history: DiffHistory<PositionMapping>
  readonly #unsubscribe: () => void
  #disposed = false

  constructor(engine: DocumentReader, options: DiffHistoryOptions = {}) {
    this.#engine = engine
    this.#history = new DiffHistory(this.#cursor(), options)
    this.#unsubscribe = engine.subscribe(commit => {
      const at = this.#cursor()
      try {
        const steps = commit.mapping.steps
        this.#history.append(at, steps.length ? [commit.mapping] : [], steps.length ? utf8Length(JSON.stringify(steps)) : 0)
      } catch (error) {
        this.#history.reset(at)
        throw error
      }
    }, { phase: 'projection' })
  }

  #cursor() {
    const { epoch, engineGeneration, revision } = this.#engine
    return { epoch, engineGeneration, revision }
  }

  protected get reader(): DocumentReader {
    if (this.#disposed) throw new Error('PositionTimeline is disposed')
    return this.#engine
  }

  capture(point: VersionedPoint['point']): VersionedPoint {
    if (this.#disposed) throw new Error('PositionTimeline is disposed')
    if (!this.#validPoint(point)) throw new DocumentError('invalid-data', '锚点不在当前文本槽或未对齐字符边界')
    return Object.freeze({ documentEpoch: this.#engine.epoch, engineGeneration: this.#engine.engineGeneration,
      revision: this.#engine.revision, point: Object.freeze({ ...point }) })
  }

  captureRange(range: TextRange): VersionedTextRange {
    if (this.#disposed) throw new Error('PositionTimeline is disposed')
    if (!this.validRange(range)) throw new DocumentError('invalid-data', '锚点范围不在当前文本槽或未对齐字符边界')
    const { blockId, slot, from, to } = range
    return Object.freeze({ documentEpoch: this.#engine.epoch, engineGeneration: this.#engine.engineGeneration,
      revision: this.#engine.revision, range: Object.freeze({ blockId, slot, from, to }) })
  }

  mapRange({ documentEpoch, engineGeneration, revision, range }: VersionedTextRange, policy?: RangeMappingPolicy): MappedRange {
    if (this.#disposed) throw new Error('PositionTimeline is disposed')
    const unavailable: MappedRange = { status: 'unresolvable', segments: [] }
    if (engineGeneration !== this.#engine.engineGeneration) return unavailable
    const history = this.#history.read({ epoch: documentEpoch, engineGeneration, revision })
    if (history.kind === 'reset') return unavailable
    const mapping = history.changes.length > 1 ? new PositionMapping(history.changes.flatMap(item => item.steps)) :
      history.changes[0] ?? PositionMapping.empty
    const result = mapping.mapRange(range, policy)
    return result.segments.every(segment => this.validRange(segment)) ? result : unavailable
  }

  map({ documentEpoch, engineGeneration, revision, point }: VersionedPoint): MappedPoint {
    if (this.#disposed) throw new Error('PositionTimeline is disposed')
    if (engineGeneration !== this.#engine.engineGeneration || !Number.isSafeInteger(point.offset) || point.offset < 0 ||
        (point.assoc !== -1 && point.assoc !== 1)) return { kind: 'unresolvable' }
    const history = this.#history.read({ epoch: documentEpoch, engineGeneration, revision })
    if (history.kind === 'reset') return { kind: 'unresolvable' }
    let result: MappedPoint = { kind: 'mapped', point }
    for (const mapping of history.changes) {
      const current = result.kind === 'mapped' ? result.point : result.kind === 'deleted' ? result.nearby : undefined
      if (!current) return result
      const next = mapping.map(current)
      if (result.kind === 'deleted' && next.kind === 'mapped') result = { kind: 'deleted', nearby: next.point }
      else result = next
    }
    const current = result.kind === 'mapped' ? result.point : result.kind === 'deleted' ? result.nearby : undefined
    if (current && !this.#validPoint(current)) return { kind: 'unresolvable' }
    return result
  }

  #validPoint(point: VersionedPoint['point']): boolean {
    const text = this.#engine.getText(point.blockId, point.slot)
    if (!text || (point.assoc !== -1 && point.assoc !== 1)) return false
    try { text.assertBoundary(point.offset); return true }
    catch { return false }
  }

  protected validRange(range: TextRange): boolean {
    const text = this.#engine.getText(range.blockId, range.slot)
    if (!text || range.from >= range.to) return false
    try {
      text.assertBoundary(range.from)
      text.assertBoundary(range.to)
      return true
    } catch {
      return false
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribe()
    this.#history.reset(this.#cursor())
  }
}
