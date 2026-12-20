import { assertArray, assertKey, cloneJson, copyInverseGroups, type JsonUsage } from './json.ts'
import { emptyChildren, Overlay, PublishRollbackError, publishWrites, type Authority, type WriteView } from './overlay.ts'
import { OrderedSequence } from './order.ts'
import { PositionMapping, type MapStep } from './position.ts'
import { defaultSchema, type SchemaRegistry } from './schema.ts'
import { advanceSnapshotBudget, initialSnapshotBudget, type SnapshotBudget } from './snapshot-usage.ts'
import { defaultLimits, openSnapshot, snapshotChunks, snapshotOf, type DocumentLimits } from './snapshot.ts'
import { MarkPool, type TextBuffer } from './text.ts'
import { Transaction, type CommitOrigin } from './transaction.ts'
import { DocumentError, type BlockRecord, type DocumentSnapshot, type JsonValue, type Operation } from './types.ts'
import type { BlockStyleAdapter } from '../block-style.ts'

function withMergeLengths(ops: readonly Operation[], steps: readonly MapStep[]): readonly Operation[] {
  if (!ops.some(op => op.kind === 'block.merge')) return ops
  const merges = steps.filter(step => step.kind === 'merge')
  let index = 0
  return Object.freeze(ops.map(op => op.kind === 'block.merge' ?
    Object.freeze({ ...op, prefixLength: merges[index++]!.prefixLength }) : op))
}

export interface ExecuteOptions {
  readonly id?: string
  readonly origin?: CommitOrigin
  readonly expectedEpoch?: string
  readonly expectedEngineGeneration?: string
  readonly expectedRevision?: number
  readonly captureInverse?: boolean
  /** 累计操作数。每组完成后验证不变量并捕获对应的逆操作，所有组一次提交。 */
  readonly inverseGroups?: readonly number[]
}

export interface Commit {
  readonly id: string
  readonly baseLocalRevision: number
  readonly localRevision: number
  readonly origin: CommitOrigin
  readonly ops: readonly Operation[]
  readonly mapping: PositionMapping
  readonly inverse?: readonly Operation[]
  readonly inverseGroups?: readonly (readonly Operation[])[]
}

/** 仅在单次预备事务内使用。宿主的额外校验失败时，写入和通知均不发布。 */
export interface TransactionPolicy {
  readonly mapping?: PositionMapping
  readonly shouldRetire?: (id: string) => boolean
  metadata?(groups: Commit['inverseGroups']): object
}

export interface PreparedCommit {
  readonly commit: Commit
  readonly snapshotUsage: JsonUsage
  publish(): Commit
  dispose(): void
}

// 结束后只保留公开的提交结果，避免历史记录中的预备句柄长期持有引擎和旧索引。
function preparedCommit(commit: Commit, snapshotUsage: JsonUsage,
  pending: { check(): void; publish(): Commit } | undefined): PreparedCommit {
  return Object.freeze({
    commit, snapshotUsage,
    publish() {
      if (!pending) throw new DocumentError('lifecycle', '预备事务已经结束')
      pending.check()
      const actions = pending
      pending = undefined
      return actions.publish()
    },
    dispose() { pending = undefined },
  })
}

export interface DocumentEngineOptions {
  readonly blockStyles?: BlockStyleAdapter
  readonly epoch?: string
  readonly schema?: SchemaRegistry
  readonly limits?: Partial<DocumentLimits>
  readonly onObserverError?: (error: unknown, commit: Commit) => void
}

export type CommitObserver = (commit: Commit, writes: WriteView) => void
export type CommitPhase = 'projection' | 'invalidate' | 'notify'

const origins = new Set<CommitOrigin>(['local', 'remote', 'history', 'migration'])

/** 内建来源的操作可直接用于局部投影。宿主定制来源可能使用另一套位置映射。 */
export function isDirectCommit(commit: Commit): boolean {
  return origins.has(commit.origin)
}

let localEpoch = 0
let localGeneration = 0
let localGenerationNamespace: string | undefined

function nextEngineGeneration(): string {
  // Headless Core 不依赖 DOM 或 Node 类型。世代只用于本地实例间比较。
  const platform = globalThis as { crypto?: { randomUUID?(): string } }
  const uuid = platform.crypto?.randomUUID?.()
  if (uuid) return uuid
  localGenerationNamespace ??= `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `engine-${localGenerationNamespace}-${++localGeneration}`
}

export class DocumentEngine {
  /** 只有各入口的内置模型允许无签名 v1，显式传入的自定义模型仍需严格核对。 */
  protected static readonly baseSchema = defaultSchema
  readonly blockStyles?: BlockStyleAdapter
  readonly documentId: string
  readonly rootId: string
  readonly epoch: string
  readonly engineGeneration: string
  readonly schema: SchemaRegistry
  readonly schemaVersion: number
  readonly limits: DocumentLimits
  readonly #state: Authority
  readonly #pool = new MarkPool()
  readonly #onObserverError: DocumentEngineOptions['onObserverError']
  readonly #projection = new Set<CommitObserver>()
  readonly #invalidate = new Set<CommitObserver>()
  readonly #notify = new Set<CommitObserver>()
  #snapshotBudget: SnapshotBudget
  #revision = 0
  #readLocks = 0
  #phase: 'idle' | 'prepare' | 'publish' | 'notify' | 'disposed' = 'idle'

  constructor(snapshot: DocumentSnapshot, options: DocumentEngineOptions = {}) {
    this.blockStyles = options.blockStyles
    const base = new.target.baseSchema
    this.schema = options.schema ?? base
    this.schemaVersion = this.schema.version
    this.limits = Object.freeze({ ...defaultLimits, ...options.limits })
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value < (name === 'maxDepth' ? 0 : 1)) {
        throw new DocumentError('limit', `非法引擎上限 ${name}`)
      }
    }
    const opened = openSnapshot(snapshot, this.schema, this.#pool, this.limits, base)
    this.documentId = opened.documentId
    this.rootId = opened.rootId
    // 持久化和同步的 epoch 由调用方提供。临时引擎的游标仅在当前进程内可比较。
    this.epoch = options.epoch ?? `local-${++localEpoch}`
    this.engineGeneration = nextEngineGeneration()
    assertKey(this.epoch, '文档 epoch')
    this.#state = opened.state
    this.#snapshotBudget = initialSnapshotBudget(this.documentId, this.rootId, this.schema, this.#state, this.limits)
    this.#onObserverError = options.onObserverError
    Object.freeze(this)
  }

  get revision(): number {
    return this.#revision
  }

  /** 当前规范快照的累计节点数、保守预算字节数和实际 UTF-8 字节数。 */
  get snapshotUsage(): JsonUsage {
    this.#assertReadable()
    return this.#snapshotBudget.usage
  }

  #assertReadable() {
    if (this.#phase === 'disposed' || this.#phase === 'publish') {
      throw new DocumentError('lifecycle', '当前引擎状态不可读取')
    }
  }

  #assertWritable() {
    if (this.#phase !== 'idle' || this.#readLocks) {
      throw new DocumentError('lifecycle', '文档只允许在空闲时启动写入')
    }
  }

  getBlock(id: string): BlockRecord | undefined {
    this.#assertReadable()
    return this.#state.records.get(id)
  }

  getAttr(id: string, key: string): JsonValue | undefined {
    const attrs = this.getBlock(id)?.attrs
    return attrs && Object.hasOwn(attrs, key) ? attrs[key] : undefined
  }

  getChildren(id: string): readonly string[] {
    this.#assertReadable()
    return this.#state.children.get(id)?.toArray() ?? emptyChildren
  }

  getChildCount(id: string): number {
    this.#assertReadable()
    return this.#state.children.get(id)?.length ?? 0
  }

  getChildAt(id: string, rank: number): string | undefined {
    this.#assertReadable()
    return this.#state.children.get(id)?.at(rank)
  }

  getChildRank(parent: string, id: string): number | undefined {
    this.#assertReadable()
    return this.#state.children.get(parent)?.rank(id, this.#state.locations.get(id))
  }

  iterateChildren(id: string, from = 0, count = this.getChildCount(id) - from): IterableIterator<string> {
    this.#assertReadable()
    if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(count) || count < 0) {
      throw new DocumentError('invalid-data', '子块顺序范围非法')
    }
    const sequence = this.#state.children.get(id) ?? OrderedSequence.empty
    return sequence.iterate(from, count)
  }

  getParent(id: string): string | undefined {
    this.#assertReadable()
    return this.#state.parents.get(id)
  }

  getText(id: string, slot: string): TextBuffer | undefined {
    this.#assertReadable()
    return this.#state.texts.get(id)?.get(slot)
  }

  /** 无序同步遍历现存文本槽。回调返回 false 时提前退出，完整遍历才返回 true。 */
  visitTextBuffers(visit: (id: string, slot: string, buffer: TextBuffer) => boolean): boolean {
    return this.readonly(() => {
      for (const [id, slots] of this.#state.texts) {
        for (const [slot, buffer] of slots) {
          if (!visit(id, slot, buffer)) return false
        }
      }
      return true
    })
  }

  exportSnapshot(): DocumentSnapshot {
    this.#assertReadable()
    return snapshotOf(this.documentId, this.rootId, this.schema, this.#state)
  }

  /** 快照完整性要求锁住所属引擎的写入，分段让出事件循环供其他文档继续工作。 */
  async exportSnapshotYielding(yieldTask: () => Promise<unknown>, batch = 512): Promise<DocumentSnapshot> {
    this.#assertReadable()
    if (!Number.isSafeInteger(batch) || batch < 1) throw new DocumentError('invalid-data', '快照分段数量必须为正整数')
    this.#readLocks++
    try {
      const work = snapshotChunks(this.documentId, this.rootId, this.schema, this.#state, batch)
      for (let piece = work.next(); ; piece = work.next()) {
        if (piece.done) return piece.value
        await yieldTask()
      }
    } finally { this.#readLocks-- }
  }

  /** 在同步读取、计算和自定义回调期间拦截意外的嵌套写入。 */
  readonly<T>(read: () => T): T {
    this.#assertReadable()
    this.#readLocks++
    try {
      return read()
    } finally {
      this.#readLocks--
    }
  }

  subscribe(listener: CommitObserver, options: { readonly phase?: CommitPhase } = {}): () => void {
    this.#assertReadable()
    const listeners = options.phase === 'projection' ? this.#projection :
      options.phase === 'invalidate' ? this.#invalidate : this.#notify
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  prepare(ops: readonly Operation[], options: ExecuteOptions = {}): PreparedCommit {
    this.#assertWritable()
    this.#phase = 'prepare'
    try {
      const { expectedEpoch, expectedEngineGeneration, expectedRevision } = options
      if (expectedEpoch !== undefined && expectedEpoch !== this.epoch ||
        expectedEngineGeneration !== undefined && expectedEngineGeneration !== this.engineGeneration ||
        expectedRevision !== undefined && expectedRevision !== this.#revision) {
        throw new DocumentError('conflict', '事务基线已过期')
      }
      return this.#prepare(ops, options)
    } finally {
      this.#phase = 'idle'
    }
  }

  execute(ops: readonly Operation[], options: ExecuteOptions = {}): Commit {
    return this.prepare(ops, options).publish()
  }

  protected transactionPolicy?(origin: CommitOrigin, options: ExecuteOptions,
    hasId: (id: string) => boolean): TransactionPolicy | undefined

  #prepare(input: readonly Operation[], options: ExecuteOptions): PreparedCommit {
    assertArray(input, '操作集合')
    if (input.length > this.limits.maxOperations || this.#revision >= Number.MAX_SAFE_INTEGER) {
      throw new DocumentError('limit', '事务操作数量或提交版本超出上限')
    }
    const origin = options.origin ?? 'local'
    const policy = this.transactionPolicy?.(origin, options, key =>
      this.#state.records.has(key) || this.#state.retired.has(key))
    if (!origins.has(origin) && !policy) throw new DocumentError('invalid-data', '未知提交来源')
    const id = options.id ?? `${this.#revision + 1}`
    assertKey(id, '事务 ID')
    const budget = { maxBytes: this.limits.maxTransactionBytes, maxNodes: this.limits.maxSnapshotNodes }
    const ops = cloneJson(input, budget)
    const groups = options.inverseGroups
    if (groups !== undefined) {
      assertArray(groups, '逆操作分组')
      if (groups.length > this.limits.maxOperations) throw new DocumentError('limit', '逆操作分组超出上限')
      let previous = 0
      for (const endpoint of groups) {
        if (!Number.isSafeInteger(endpoint) || endpoint < previous || endpoint > ops.length) {
          throw new DocumentError('invalid-data', '逆操作分组边界非法')
        }
        previous = endpoint
      }
      if (previous !== ops.length) throw new DocumentError('invalid-data', '逆操作分组必须覆盖整个事务')
    }
    const overlay = new Overlay(this.#state)
    const captureInverse = options.captureInverse === true || groups !== undefined
    const transaction = new Transaction({
      overlay, schema: this.schema, pool: this.#pool, rootId: this.rootId, limits: this.limits, captureInverse, origin,
      shouldRetire: policy?.shouldRetire,
    })
    const parts: (readonly Operation[])[] = []
    let index = 0
    for (const endpoint of groups ?? [ops.length]) {
      const inverse = transaction.applyGroup(ops, index, endpoint)
      transaction.validate()
      if (captureInverse) parts.push(inverse)
      index = endpoint
    }
    const mapping = policy?.mapping ?? (transaction.steps.length ? new PositionMapping(transaction.steps) : PositionMapping.empty)
    const frozenParts = captureInverse ? copyInverseGroups(parts, budget) : undefined
    const commit: Commit = Object.freeze({
      ...policy?.metadata?.(frozenParts),
      id,
      baseLocalRevision: this.#revision,
      localRevision: this.#revision + 1,
      origin,
      ops: withMergeLengths(ops, transaction.steps),
      mapping,
      ...(options.captureInverse && frozenParts ? { inverse: Object.freeze([...frozenParts].reverse().flat()) } : {}),
      ...(groups !== undefined ? { inverseGroups: frozenParts! } : {}),
    })
    const writes = overlay.prepare()
    const snapshotBudget = advanceSnapshotBudget(this.#snapshotBudget, this.#state, overlay, this.limits)
    return preparedCommit(commit, snapshotBudget.usage, {
      check: () => {
        this.#assertWritable()
        if (commit.baseLocalRevision !== this.#revision) throw new DocumentError('conflict', '预备事务的基线已过期')
      },
      publish: () => this.#publish(commit, overlay, writes, snapshotBudget),
    })
  }

  #publish(commit: Commit, overlay: Overlay, writes: ReturnType<Overlay['prepare']>, snapshotBudget: SnapshotBudget): Commit {
    this.#phase = 'publish'
    try {
      publishWrites(writes)
    } catch (error) {
      if (error instanceof PublishRollbackError) this.#release()
      else this.#phase = 'idle'
      throw error
    }
    try {
      this.#snapshotBudget = snapshotBudget
      this.#revision = commit.localRevision
      this.#phase = 'notify'
      const observerErrors: unknown[] | undefined = this.#onObserverError ? [] : undefined
      overlay.withView((view) => {
        const projection = [...this.#projection]
        const invalidate = [...this.#invalidate]
        const notify = [...this.#notify]
        // 先推进所有同步投影，再刷新 Signals，外部观察者最后收到完整版本。
        this.#observe(this.#projection, projection, commit, view, observerErrors)
        this.#observe(this.#invalidate, invalidate, commit, view, observerErrors)
        this.#observe(this.#notify, notify, commit, view, observerErrors)
      })
      for (const error of observerErrors ?? []) {
        try {
          this.#onObserverError?.(error, commit)
        } catch {
          // 错误汇报在投影和外部通知之后，不能改变已发布事务的结果。
        }
      }
      return commit
    } finally {
      this.#phase = 'idle'
    }
  }

  #observe(listeners: Set<CommitObserver>, selected: readonly CommitObserver[], commit: Commit, view: WriteView,
    errors?: unknown[]) {
    for (const listener of selected) {
      if (!listeners.has(listener)) continue
      try {
        listener(commit, view)
      } catch (error) {
        errors?.push(error)
      }
    }
  }

  dispose(): void {
    if (this.#phase === 'disposed') return
    this.#assertWritable()
    this.#release()
  }

  #release(): void {
    this.#phase = 'disposed'
    this.#projection.clear()
    this.#invalidate.clear()
    this.#notify.clear()
    this.#pool.clear()
    this.#state.records.clear()
    this.#state.children.clear()
    this.#state.parents.clear()
    this.#state.locations.clear()
    this.#state.texts.clear()
    this.#state.retired.clear()
  }
}
