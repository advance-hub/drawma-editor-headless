import { DocumentError, type Commit, type DocumentReader, type TextRange } from './core/index.ts'
import { assertKey } from './core/json.ts'
import type { EditorPlugin, PluginContext, PluginRuntime } from './editor/plugins.ts'

export interface CommentMessage {
  readonly author: string
  readonly content: string
}

export interface NewComment extends CommentMessage {
  readonly id: string
  /** 创建时锚定当前版本的一个非空文本范围，编辑后可以跨槽分段。 */
  readonly range: TextRange
}

export type AnnotationAnchor =
  | { readonly status: 'attached'; readonly segments: readonly TextRange[] }
  | { readonly status: 'detached'; readonly reason: 'deleted' | 'unresolvable'; readonly segments: readonly [] }

export interface CommentThread extends CommentMessage {
  readonly id: string
  readonly status: 'open' | 'resolved'
  readonly anchor: AnnotationAnchor
  readonly replies: readonly CommentMessage[]
}

export interface AnnotationState {
  readonly threads: readonly CommentThread[]
  readonly selectedId?: string
}

function message({ author, content }: CommentMessage): CommentMessage {
  for (const text of [author, content]) {
    if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
      throw new DocumentError('invalid-data', '评论作者和正文必须是非空有效文本')
    }
  }
  return Object.freeze({ author, content })
}

function validRange(reader: DocumentReader, range: TextRange): boolean {
  const buffer = reader.getText(range.blockId, range.slot)
  if (!buffer || range.from >= range.to) return false
  try {
    buffer.assertBoundary(range.from)
    buffer.assertBoundary(range.to)
    return true
  } catch { return false }
}

function attached(segments: TextRange[]): AnnotationAnchor {
  return Object.freeze({ status: 'attached', segments: Object.freeze(segments) })
}

function detached(reason: 'deleted' | 'unresolvable'): AnnotationAnchor {
  return Object.freeze({ status: 'detached', reason, segments: Object.freeze([] as const) })
}

function remap(reader: DocumentReader, anchor: AnnotationAnchor, commit?: Commit): AnnotationAnchor {
  if (anchor.status === 'detached') return anchor
  if (!commit) return detached('unresolvable')
  const segments: TextRange[] = []
  for (const range of anchor.segments) {
    // 选区内新增的字符随正文保留，边界外输入不扩展批注。替换和删除不寻找邻近替代位置。
    const mapped = commit.mapping.mapRange(range, 'include-interior')
    if (mapped.status === 'unresolvable') return detached('unresolvable')
    for (const part of mapped.segments) {
      if (!validRange(reader, part)) return detached('unresolvable')
      const last = segments.at(-1)
      if (last && last.blockId === part.blockId && last.slot === part.slot && last.to === part.from) {
        segments[segments.length - 1] = Object.freeze({ ...last, to: part.to })
      } else {
        segments.push(Object.freeze(part))
      }
    }
  }
  if (!segments.length) return detached('deleted')
  if (segments.length === anchor.segments.length && segments.every((segment, index) => {
    const previous = anchor.segments[index]
    return segment.blockId === previous.blockId && segment.slot === previous.slot &&
      segment.from === previous.from && segment.to === previous.to
  })) return anchor
  return attached(segments)
}

const connect = Symbol('comments')

/** 线程、回复和面板选中项均由宿主持有，不生成文档操作。 */
export class AnnotationStore {
  readonly #listeners = new Set<(state: AnnotationState) => void>()
  readonly #onError?: (error: unknown) => void
  #state: AnnotationState = Object.freeze({ threads: Object.freeze([]) })
  #context?: PluginContext
  #generation?: string
  #revision = 0
  #publishing = false

  constructor(options: { onError?: (error: unknown) => void } = {}) {
    this.#onError = options.onError
  }

  getState(): AnnotationState { return this.#state }

  subscribe(listener: (state: AnnotationState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  create({ id, range, author, content }: NewComment): CommentThread {
    assertKey(id, '评论标识')
    const body = message({ author, content })
    const { blockId, slot, from, to } = range
    const segment = Object.freeze({ blockId, slot, from, to })
    const reader = this.#current()
    if (this.#state.threads.some(thread => thread.id === id)) throw new DocumentError('invalid-data', '评论标识已存在')
    if (!validRange(reader, segment)) throw new DocumentError('invalid-data', '评论范围不在当前文本槽或未对齐字符边界')
    const thread = Object.freeze({ ...body, id, status: 'open', anchor: attached([segment]), replies: Object.freeze([]) })
    this.#publish([...this.#state.threads, thread], this.#state.selectedId)
    return thread
  }

  reply(id: string, input: CommentMessage): void {
    const reply = message(input)
    const thread = this.#require(id)
    this.#update(Object.freeze({ ...thread, replies: Object.freeze([...thread.replies, reply]) }))
  }

  resolve(id: string): void {
    const thread = this.#require(id)
    if (thread.status !== 'resolved') this.#update(Object.freeze({ ...thread, status: 'resolved' }))
  }

  select(id: string | undefined): void {
    if (id === undefined) this.#current()
    else this.#require(id)
    if (id !== this.#state.selectedId) this.#publish(this.#state.threads, id)
  }

  [connect](context: PluginContext): PluginRuntime {
    if (this.#context) throw new DocumentError('lifecycle', '评论库已绑定其他编辑器')
    const { reader } = context
    if (this.#state.threads.length && reader.engineGeneration !== this.#generation) {
      throw new DocumentError('conflict', '评论库属于其他文档实例')
    }
    this.#context = context
    this.#generation = reader.engineGeneration
    // 借用会话可在插件卸载时继续编辑，不能将旧版本的范围直接套用到新正文。
    if (this.#revision !== reader.revision) this.#advance(reader)
    return {
      onCommit: commit => this.#advance(reader, commit),
      destroy: () => { this.#context = undefined },
    }
  }

  #current(): DocumentReader {
    if (!this.#context || this.#publishing) throw new DocumentError('lifecycle', '评论库未连接或正在通知')
    const { reader } = this.#context
    if (reader.engineGeneration !== this.#context.getSessionState().engineGeneration || reader.revision !== this.#revision) {
      throw new DocumentError('conflict', '评论库与编辑器版本不一致')
    }
    return reader
  }

  #require(id: string): CommentThread {
    this.#current()
    const thread = this.#state.threads.find(item => item.id === id)
    if (!thread) throw new DocumentError('invalid-data', '未找到评论')
    return thread
  }

  #update(thread: CommentThread): void {
    this.#publish(this.#state.threads.map(item => item.id === thread.id ? thread : item), this.#state.selectedId)
  }

  #advance(reader: DocumentReader, commit?: Commit): void {
    const current = commit && commit.baseLocalRevision === this.#revision && commit.localRevision === reader.revision
      ? commit : undefined
    this.#revision = reader.revision
    if (!this.#state.threads.length || current && !current.mapping.steps.length) return
    // 普通输入只需映射命中的文本块。跨块移动也会改变目的块原有锚点的偏移。
    const touched = new Set<string>()
    for (const step of current?.mapping.steps ?? []) {
      if (step.kind === 'moveText') {
        touched.add(step.source.blockId)
        touched.add(step.destination.blockId)
      } else touched.add(step.kind === 'split' || step.kind === 'merge' ? step.from : step.id)
    }
    const { threads } = this.#state
    let changed: CommentThread[] | undefined
    for (let index = 0; index < threads.length; index++) {
      const thread = threads[index]
      if (current && !thread.anchor.segments.some(part => touched.has(part.blockId))) continue
      const anchor = remap(reader, thread.anchor, current)
      if (anchor === thread.anchor) continue
      changed ??= threads.slice()
      changed[index] = Object.freeze({ ...thread, anchor })
    }
    if (changed) this.#publish(changed, this.#state.selectedId)
  }

  #publish(threads: readonly CommentThread[], selectedId?: string): void {
    this.#state = Object.freeze({ threads: Object.freeze(threads), selectedId })
    if (this.#publishing) return
    this.#publishing = true
    try {
      // 观察者可以触发文档提交。若期间锚点已更新，再送出最新状态。
      let state
      do {
        state = this.#state
        for (const listener of [...this.#listeners]) {
          if (!this.#listeners.has(listener)) continue
          try { listener(state) }
          catch (error) {
            try { this.#onError?.(error) } catch { /* 观察异常不能回滚线程或阻止其他观察者。 */ }
          }
        }
      } while (state !== this.#state)
    } finally { this.#publishing = false }
  }
}

export function CommentPlugin({ store }: { readonly store: AnnotationStore }): EditorPlugin {
  return { key: 'comments', setup: context => store[connect](context) }
}
