import { captureEditBase, type EditPlan } from './commands.ts'
import { DocumentError, readDocument, type Commit, type DocumentEngine, type DocumentReader, type Operation } from './core/index.ts'
import { DocumentHistory, type DocumentHistoryState, type ExternalHistoryMapper, type HistoryResult, type HistorySelection } from './history/index.ts'

export type { HistorySelection } from './history/index.ts'

type SessionWrite = {
  readonly id?: string
  readonly origin: 'local' | 'history'
  readonly expectedRevision?: number
  readonly expectedEngineGeneration: string
}

export interface DocumentSessionState extends DocumentHistoryState {
  readonly documentEpoch: string
  readonly engineGeneration: string
  readonly localRevision: number
}

export interface SessionPort<State extends DocumentSessionState> {
  readonly engine: DocumentReader
  readonly mapExternal?: ExternalHistoryMapper
  submitLocal(operations: readonly Operation[], options: SessionWrite): Commit
  state(current: DocumentSessionState, disposed: boolean): State
  assertOpen?(): void
  subscribeReset?(listener: () => void): () => void
  subscribeState?(listener: () => void): () => void
}

export interface DocumentSessionOptions {
  readonly assertWrite?: () => void
  readonly onWrite?: (commit: Commit) => void
  readonly onObserverError?: (error: unknown) => void
}

export interface SessionEditOptions {
  readonly id?: string
  readonly group?: string
  readonly expectedRevision?: number
  readonly expectedEngineGeneration?: string
  readonly selectionBefore?: HistorySelection
  readonly selectionAfter?: HistorySelection
}

export type EditingCapability = 'retypeBlock' | 'retypeCode' | 'retypeQuote' | 'retypeListItem' | 'moveText'

/** 会话统一检查写入权限和版本，宿主可以扩展状态并接管事务提交。 */
export class DocumentSession<State extends DocumentSessionState = DocumentSessionState> {
  readonly #port: SessionPort<State>
  readonly #options: DocumentSessionOptions
  readonly #observers = new Set<() => void>()
  readonly #stateObservers = new Map<object, () => void>()
  readonly #unsubscribeReset?: () => void
  readonly #unsubscribeState?: () => void
  #unsubscribeCommit!: () => void
  #reader!: DocumentReader
  #history!: DocumentHistory
  #state?: State
  #publishedState: State
  #editing = false
  #publishing = false
  #disposed = false

  static local(engine: DocumentEngine, options?: DocumentSessionOptions): DocumentSession {
    return new DocumentSession({
      engine: readDocument(engine),
      state: current => current,
      submitLocal: (ops, input) => engine.execute(ops, { ...input, captureInverse: true }),
    }, options)
  }

  protected constructor(port: SessionPort<State>, options: DocumentSessionOptions = {}) {
    this.#port = port
    this.#options = options
    this.#bindReader()
    this.#publishedState = this.getState()
    this.#unsubscribeReset = port.subscribeReset?.(() => {
      if (this.#bindReader() && !port.subscribeState) this.#refresh()
    })
    this.#unsubscribeState = port.subscribeState?.(() => {
      this.#bindReader()
      this.#refresh()
    })
  }

  get reader(): DocumentReader {
    this.#assertOpen()
    this.#bindReader()
    return this.#reader
  }

  get version() {
    const reader = this.reader
    return Object.freeze({ documentEpoch: reader.epoch, engineGeneration: reader.engineGeneration,
      localRevision: reader.revision })
  }

  get canUndo(): boolean { return this.getState().canUndo }
  get canRedo(): boolean { return this.getState().canRedo }

  /** 默认本地会话支持所有内建编辑。宿主可在每次执行命令前重新判断当前能力。 */
  supportsEdit(_capability: EditingCapability): boolean { return true }

  getState(): State {
    const previous = this.#state
    const reader = this.#reader
    const history = this.#disposed ? undefined : this.#history.getState()
    const current = this.#port.state({
      documentEpoch: reader.epoch, engineGeneration: reader.engineGeneration, localRevision: reader.revision,
      canUndo: history?.canUndo ?? false, canRedo: history?.canRedo ?? false,
      undoConflict: history?.undoConflict, redoConflict: history?.redoConflict,
    }, this.#disposed)
    if (previous) {
      const keys = Object.keys(current) as (keyof State)[]
      if (keys.length === Object.keys(previous).length && keys.every(key => Object.hasOwn(previous, key) &&
          Object.is(previous[key], current[key]))) return previous
    }
    return this.#state = Object.freeze(current)
  }

  subscribeState(listener: (state: State) => void): () => void {
    this.#assertOpen()
    if (!this.#stateObservers.has(listener)) this.#stateObservers.set(listener, () => listener(this.#publishedState))
    return () => this.#stateObservers.delete(listener)
  }

  subscribe(listener: () => void): () => void {
    this.#assertOpen()
    this.#observers.add(listener)
    return () => this.#observers.delete(listener)
  }

  execute(operations: readonly Operation[], options: SessionEditOptions = {}): Commit {
    return this.#run(options.expectedEngineGeneration, () => this.#history.execute(operations, options))
  }

  apply(plan: EditPlan, options: Pick<SessionEditOptions, 'group' | 'selectionBefore' | 'selectionAfter'> = {}): Commit {
    const base = captureEditBase(this.reader)
    if (plan.documentId !== base.documentId || plan.epoch !== base.epoch || plan.engineGeneration !== base.engineGeneration) {
      throw new DocumentError('conflict', '编辑计划属于其他文档或引擎实例')
    }
    return this.execute(plan.ops, { ...options, expectedRevision: plan.revision, expectedEngineGeneration: plan.engineGeneration })
  }

  undo(expectedEngineGeneration?: string): HistoryResult {
    return this.#run(expectedEngineGeneration, () => this.#history.undo())
  }

  redo(expectedEngineGeneration?: string): HistoryResult {
    return this.#run(expectedEngineGeneration, () => this.#history.redo())
  }

  discardHistoryConflict(direction: 'undo' | 'redo'): boolean {
    this.#assertOpen()
    this.#assertIdle()
    const discarded = this.#history.discardConflict(direction)
    if (discarded) this.#refresh()
    return discarded
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubscribeReset?.()
    this.#unsubscribeState?.()
    this.#unsubscribeCommit()
    this.#history.dispose()
    this.#observers.clear()
    this.#refresh()
  }

  #assertOpen(): void {
    if (this.#disposed) throw new DocumentError('lifecycle', '当前文档会话已关闭')
  }

  #bindReader(): boolean {
    const reader = this.#port.engine
    if (this.#reader === reader) return false
    this.#unsubscribeCommit?.()
    this.#history?.dispose()
    this.#reader = reader
    this.#history = new DocumentHistory(reader, {
      mapExternal: this.#port.mapExternal,
      executeEdit: (ops, options) => this.#write(ops, { ...options, origin: 'local', expectedEngineGeneration: reader.engineGeneration }),
      executeHistory: ops => this.#write(ops, { origin: 'history', expectedRevision: reader.revision, expectedEngineGeneration: reader.engineGeneration }),
    })
    this.#unsubscribeCommit = this.#port.subscribeState ? () => {} : reader.subscribe(() => this.#refresh())
    return true
  }

  #run<T>(generation: string | undefined, action: () => T): T {
    const reader = this.reader
    if (generation !== undefined && generation !== reader.engineGeneration) {
      throw new DocumentError('conflict', '文档版本已更换，请在新的视图中继续编辑')
    }
    this.#assertIdle()
    this.#editing = true
    try {
      this.#options.assertWrite?.()
      return action()
    } finally {
      this.#editing = false
      this.#refresh()
    }
  }

  #assertIdle(): void {
    this.#port.assertOpen?.()
    if (this.#editing || this.#publishing) throw new DocumentError('lifecycle', '当前事务尚未完成')
  }

  #write(operations: readonly Operation[], options: SessionWrite): Commit {
    const commit = this.#port.submitLocal(operations, options)
    this.#observe(() => this.#options.onWrite?.(commit))
    return commit
  }

  #refresh(): void {
    if (this.#editing || this.#publishing) return
    this.#publishing = true
    try {
      for (let state = this.getState(); state !== this.#publishedState; state = this.getState()) {
        const previous = this.#publishedState
        this.#publishedState = state
        if (state.engineGeneration !== previous.engineGeneration || state.localRevision !== previous.localRevision ||
          state.canUndo !== previous.canUndo || state.canRedo !== previous.canRedo ||
          state.undoConflict !== previous.undoConflict || state.redoConflict !== previous.redoConflict) {
          for (const observer of [...this.#observers]) if (this.#observers.has(observer)) this.#observe(observer)
        }
        for (const [listener, observer] of [...this.#stateObservers]) {
          if (this.#stateObservers.has(listener)) this.#observe(observer)
        }
      }
    } finally {
      this.#publishing = false
      if (this.#disposed) this.#stateObservers.clear()
    }
  }

  #observe(observer: () => void): void {
    try { observer() }
    catch (error) {
      try { this.#options.onObserverError?.(error) } catch { /* 观察者异常不能改变已完成事务的结果。 */ }
    }
  }
}
