import type { DocumentReader, Point } from '../core/index.ts'
import type { BrowserFindOptions } from './literal-search.ts'
import { documentTextSlots, orderedSelection, type LogicalSelection } from './text-traversal.ts'
import type { RegexBatch, RegexReply } from './regex-batch.ts'

interface Row {
  blockId: string
  slot: string
  index: number
  offsets: Uint32Array
}

function selection(row: Row, local: number): LogicalSelection {
  const { blockId, slot, offsets } = row
  return {
    anchor: { blockId, slot, offset: offsets[local * 2], assoc: 1 },
    focus: { blockId, slot, offset: offsets[local * 2 + 1], assoc: -1 },
  }
}

export class RegexMatches {
  #rows: Row[] = []
  #slots = new Map<string, Map<string, Uint32Array>>()
  count = 0

  append(blockId: string, slot: string, offsets: Uint32Array) {
    if (!offsets.length) return
    this.#rows.push({ blockId, slot, offsets, index: this.count })
    let slots = this.#slots.get(blockId)
    if (!slots) this.#slots.set(blockId, slots = new Map())
    slots.set(slot, offsets)
    this.count += offsets.length / 2
  }

  offsets(blockId: string, slot: string) {
    return this.#slots.get(blockId)?.get(slot)
  }

  *all() {
    for (const row of this.#rows) {
      for (let local = 0; local < row.offsets.length / 2; local++) yield selection(row, local)
    }
  }

  find(engine: DocumentReader, requested: number, caret?: Point) {
    if (!this.count) return
    let index = requested < 0 ? this.count - 1 : requested < this.count && Number.isInteger(requested) ? requested : 0
    let low = 0, high = this.#rows.length
    while (low < high) {
      const mid = (low + high) >>> 1
      const row = this.#rows[mid]
      const size = row.offsets.length / 2
      const before = caret ? orderedSelection(engine, { anchor: caret, focus: selection(row, size - 1).anchor })[0] !== caret
        : row.index + size <= index
      if (before) low = mid + 1
      else high = mid
    }
    const row = this.#rows[low] ?? this.#rows[0]
    if (caret) {
      let local = 0
      if (low < this.#rows.length && caret.blockId === row.blockId && caret.slot === row.slot) {
        let end = row.offsets.length / 2
        while (local < end) {
          const mid = (local + end) >>> 1
          if (row.offsets[mid * 2] < caret.offset) local = mid + 1
          else end = mid
        }
      }
      index = row.index + local
    }
    return { count: this.count, revision: engine.revision, index, selection: selection(row, index - row.index) }
  }
}

/** 每次只保留一批待匹配的正文，超时直接销毁执行表达式的线程。 */
export async function searchRegex(engine: DocumentReader, query: string, options: Omit<BrowserFindOptions, 'limit'>,
  signal: AbortSignal, createWorker?: () => Worker): Promise<RegexMatches> {
  signal.throwIfAborted()
  if (!query || query.length > 4096 || !query.isWellFormed()) throw new Error('请输入有效的正则表达式，最多 4096 个字符')
  if (!createWorker && typeof Worker === 'undefined') throw new Error('当前环境不支持正则查找，请使用普通查找')
  const worker = createWorker ? createWorker() : new Worker(new URL('./regex.worker.ts', import.meta.url), { type: 'module' })
  const results = new RegexMatches()
  const source = documentTextSlots(engine)
  const { wholeWord, caseSensitive } = options
  try {
    let done = false
    do {
      const slots: Array<{ blockId: string; slot: string; text: string }> = []
      let length = 0
      while (slots.length < 256 && length < 262144) {
        const next = source.next()
        if (next.done) { done = true; break }
        slots.push(next.value)
        length += next.value.text.length
      }
      if (!slots.length && results.count) break
      const request: RegexBatch = { query, wholeWord, caseSensitive, texts: slots.map(slot => slot.text),
        remaining: 1_000_000 - results.count }
      let cleanup: () => void
      const reply = await new Promise<RegexReply>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        const timer = setTimeout(() => reject(new Error('正则查找超时，请简化表达式')), 2000)
        signal.addEventListener('abort', abort, { once: true })
        worker.onmessage = event => resolve(event.data)
        worker.onerror = worker.onmessageerror = () => reject(new Error('正则查找线程不可用，请使用普通查找'))
        cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
        worker.postMessage(request)
      }).finally(() => cleanup())
      signal.throwIfAborted()
      if ('error' in reply) throw new Error(reply.error)
      slots.forEach(({ blockId, slot }, i) => results.append(blockId, slot, reply.offsets[i]))
    } while (!done)
    return results
  } finally { worker.terminate() }
}
