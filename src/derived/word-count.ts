import type { Operation, TextBuffer, TextDelta } from '../core/index.ts'

export interface WordCount {
  readonly total: number
  readonly alphabet: Alphabet
}

type Alphabet = 'simple' | 'ascii' | 'unicode'

interface TextChange {
  readonly from: number
  readonly beforeEnd: number
  readonly afterEnd: number
  readonly alphabet: Alphabet
}

export type TextChangeHint = 'format' | TextChange | undefined

// 在此子集中，空格和原子占位符均隔断单词。其余语言的词界交给 Intl。
const simpleText = /^[A-Za-z0-9 \ufffc]*$/
const printableAscii = /^[\x20-\x7e]*$/

export function alphabetOf(text: string): Alphabet {
  if (simpleText.test(text)) return 'simple'
  return printableAscii.test(text) ? 'ascii' : 'unicode'
}

export function countWords(text: string, segmenter: Intl.Segmenter): WordCount {
  const alphabet = alphabetOf(text)
  const total = alphabet === 'simple' ? startsOfWords([text]) : segmentCount(text, segmenter)
  return { total, alphabet }
}

function segmentCount(text: string, segmenter: Intl.Segmenter): number {
  let total = 0
  for (const item of segmenter.segment(text)) if (item.isWordLike) total++
  return total
}

function startsOfWords(chunks: Iterable<string>): number {
  let total = 0
  let inWord = false
  for (const chunk of chunks) {
    for (let index = 0; index < chunk.length; index++) {
      const code = chunk.charCodeAt(index)
      const word = code !== 32 && code !== 0xfffc
      total += Number(word && !inWord)
      inWord = word
    }
  }
  return total
}

function* textChunks(buffer: TextBuffer, from: number, to: number): Iterable<string> {
  for (const run of buffer.iterateRuns(from, to)) {
    yield 'text' in run ? run.text : '\ufffc'
  }
}

export function recountChangedWords(previous: WordCount | undefined, before: TextBuffer | undefined, after: TextBuffer,
  hint: TextChangeHint, segmenter: Intl.Segmenter): WordCount | undefined {
  if (hint && hint !== 'format' && previous && before) {
    if (hint.alphabet === 'simple' && previous.alphabet === 'simple') {
      // 在变更区两侧各带一个未改变的字符，比较词首变化，也覆盖删除空格后的连词。
      const from = Math.max(hint.from - 1, 0)
      const oldStarts = startsOfWords(textChunks(before, from, Math.min(hint.beforeEnd + 1, before.length)))
      const newStarts = startsOfWords(textChunks(after, from, Math.min(hint.afterEnd + 1, after.length)))
      return { total: previous.total - oldStarts + newStarts, alphabet: 'simple' }
    }
    if (hint.alphabet !== 'unicode' && previous.alphabet !== 'unicode') {
      const window = asciiWindow(before, hint)
      if (window) {
        const [from, beforeEnd] = window
        const oldCount = segmentCount([...textChunks(before, from, beforeEnd)].join(''), segmenter)
        const newCount = segmentCount([...textChunks(after, from, beforeEnd + after.length - before.length)].join(''), segmenter)
        return { total: previous.total - oldCount + newCount, alphabet: 'ascii' }
      }
    }
  }
}

function asciiWindow(before: TextBuffer, hint: TextChange): readonly [number, number] | undefined {
  // ASCII 标点用 Intl 复现词界。词不会跨越不变的 ASCII 空格；窗口找不到分隔时回退。
  const start = Math.max(hint.from - 128, 0)
  const end = Math.min(hint.beforeEnd + 128, before.length)
  const left = [...textChunks(before, start, hint.from)].join('').lastIndexOf(' ')
  const right = [...textChunks(before, hint.beforeEnd, end)].join('').indexOf(' ')
  if (left < 0 && start !== 0 || right < 0 && end !== before.length) return undefined
  return [start + left + 1, right < 0 ? end : hint.beforeEnd + right]
}

function textChange(delta: TextDelta): 'format' | TextChange {
  let from: number | undefined
  let before = 0
  let after = 0
  let beforeEnd = 0
  let afterEnd = 0
  let alphabet: Alphabet = 'simple'
  for (const part of delta) {
    if ('retain' in part) {
      before += part.retain
      after += part.retain
      continue
    }
    from ??= before
    if ('delete' in part) before += part.delete
    else if (typeof part.insert === 'string') {
      after += part.insert.length
      const inserted = alphabetOf(part.insert)
      if (alphabet === 'simple' || inserted === 'unicode') alphabet = inserted
    } else {
      after++
    }
    beforeEnd = before
    afterEnd = after
  }
  return from === undefined ? 'format' : { from, beforeEnd, afterEnd, alphabet }
}

export function textChanges(ops: readonly Operation[]): ReadonlyMap<string, ReadonlyMap<string, TextChangeHint>> {
  const changes = new Map<string, Map<string, TextChangeHint>>()
  for (const op of ops) {
    // 分割、合并与恢复也会写入文本，混合事务统一走完整校验路径。
    if (op.kind !== 'text.delta') return new Map()
    let slots = changes.get(op.id)
    if (!slots) changes.set(op.id, slots = new Map())
    const change = textChange(op.delta)
    if (!slots.has(op.slot) || slots.get(op.slot) === 'format') slots.set(op.slot, change)
    else if (change !== 'format') slots.set(op.slot, undefined)
  }
  return changes
}
