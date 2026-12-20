import { createTextIndexWorker, type TextIndexWorker, type TextIndexWorkerMessage, type TextIndexWorkerReply } from '../derived/text-index-worker.ts'

export interface BrowserTextIndexWorkerOptions {
  readonly timeoutMs?: number
  readonly createWorker?: () => Worker
}

/** 失败或超时终止当前线程。后续任务可创建新线程，关闭索引会立即取消在途任务。 */
export function createBrowserTextIndexWorker(options: BrowserTextIndexWorkerOptions = {}): TextIndexWorker {
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new RangeError('文本索引超时超出计时器范围')
  const create = options.createWorker ?? (() => new Worker(new URL('./text-index.worker.ts', import.meta.url), { type: 'module' }))
  let worker: Worker | undefined
  let reply: ((message: TextIndexWorkerReply) => void) | undefined
  let pending: TextIndexWorkerMessage['id'] | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = (message: TextIndexWorkerReply) => {
    if (pending === undefined || pending !== message?.id) return
    clearTimeout(timer)
    pending = undefined
    reply?.(message)
  }
  const stop = () => {
    worker?.terminate()
    worker = undefined
    clearTimeout(timer)
  }
  const fail = (reason: string) => {
    stop()
    if (pending !== undefined) settle({ id: pending, error: reason })
  }
  const cancel = () => { pending = undefined; stop() }
  return createTextIndexWorker({
    subscribe(onReply) {
      reply = onReply
      return () => { reply = undefined }
    },
    send(message) {
      if (!worker) {
        const instance = create()
        worker = instance
        instance.addEventListener('message', (event: MessageEvent<TextIndexWorkerReply>) => {
          if (worker === instance) settle(event.data)
        })
        instance.addEventListener('error', event => {
          if (worker !== instance) return
          event.preventDefault()
          fail('文本索引线程执行失败')
        })
        instance.addEventListener('messageerror', () => {
          if (worker === instance) fail('文本索引线程回执无法读取')
        })
      }
      pending = message.id
      timer = setTimeout(() => fail('文本索引线程执行超时'), timeoutMs)
      try { worker.postMessage(message) }
      catch { fail('文本索引请求无法发送') }
    },
    cancel,
    close: cancel,
  })
}
