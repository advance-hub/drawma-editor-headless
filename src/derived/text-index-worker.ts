import type { RevisionCursor } from './diff-history.ts'
import { alphabetOf, type WordCount } from './word-count.ts'

export interface TextIndexRequest {
  readonly at: RevisionCursor
  readonly text: string
  readonly locale: string
  readonly search: boolean
}

export interface TextIndexResult {
  readonly count: WordCount
  readonly terms?: readonly string[]
}

export interface TextIndexWorker {
  segment(request: TextIndexRequest): Promise<TextIndexResult>
  /** 支持中断的宿主可释放已被删除或重建的槽，不要求现有适配器重建传输。 */
  cancel?(): void
  dispose(): void
}

export interface TextIndexWorkerMessage extends TextIndexRequest {
  readonly id: number
}

export type TextIndexWorkerReply =
  | { readonly id: number; readonly result: TextIndexResult }
  | { readonly id: number; readonly error: string }

export interface TextIndexTransport {
  send(message: TextIndexWorkerMessage): void
  subscribe(reply: (message: TextIndexWorkerReply) => void, fail: (error: Error) => void): () => void
  cancel?(): void
  close(): void
}

/** 宿主提供 Worker 传输。索引最多提交一笔正在执行的请求。 */
export function createTextIndexWorker(transport: TextIndexTransport): TextIndexWorker {
  let sequence = 0
  let closed: Error | undefined
  let pending: { readonly id: number; resolve(value: TextIndexResult): void; reject(error: Error): void } | undefined
  const unbind = transport.subscribe(message => {
    if (!pending || pending.id !== message.id) return
    const job = pending
    pending = undefined
    if ('error' in message) job.reject(new Error(message.error))
    else job.resolve(message.result)
  }, error => {
    closed = error
    pending?.reject(error)
    pending = undefined
  })
  let disposed = false
  return {
    segment(request) {
      if (closed) return Promise.reject(closed)
      if (pending) return Promise.reject(new Error('文本索引线程仍在处理旧请求'))
      return new Promise((resolve, reject) => {
        const id = ++sequence
        pending = { id, resolve, reject }
        try { transport.send({ id, ...request }) }
        catch (error) { pending = undefined; reject(error) }
      })
    },
    cancel: transport.cancel && (() => {
      if (!pending) return
      const job = pending
      pending = undefined
      try { transport.cancel?.() }
      finally { job.reject(new Error('文本索引请求已取消')) }
    }),
    dispose() {
      if (disposed) return
      disposed = true
      closed = new Error('文本索引线程已关闭')
      pending?.reject(closed)
      pending = undefined
      unbind()
      transport.close()
    },
  }
}

/** 此函数在 Worker 中运行。字数与搜索词项共用一次 Unicode 遍历。 */
export function segmentText(request: TextIndexRequest): TextIndexResult {
  const segmenter = new Intl.Segmenter(request.locale, { granularity: 'word' })
  const terms = request.search ? new Set<string>() : undefined
  let total = 0
  for (const item of segmenter.segment(request.text)) {
    if (!item.isWordLike) continue
    total++
    terms?.add(item.segment.normalize('NFKC').toLowerCase())
  }
  return { count: { total, alphabet: alphabetOf(request.text) }, ...(terms ? { terms: [...terms] } : {}) }
}
