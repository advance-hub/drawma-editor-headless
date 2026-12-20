import type { DocumentReader, Mark, Point, TextBuffer } from '../core/index.ts'
import { deltaForRange, type BrowserEdit } from './editing.ts'

const replacements = new Map([
  ['->', '→'], ['<-', '←'], ['=>', '⇒'], ['--', '—'], ['...', '…'],
  ['(c)', '©'], ['(r)', '®'], ['(tm)', '™'],
  ['1/2', '½'], ['1/4', '¼'], ['3/4', '¾'], ['!=', '≠'], ['>=', '≥'], ['<=', '≤'],
])
const triggers = new Set([...replacements.keys()].map(pattern => pattern.slice(-1)))
const protectedMark = (mark: Mark) => mark.type === 'code' || mark.type === 'link'

// 只在后缀确实命中后回看同一词。网址可能跨多个样式片段，超过窗口时保留原文。
function protectedContext(buffer: TextBuffer, from: number, pattern: string, paragraph: boolean) {
  const divider = paragraph && pattern === '--'
  const parts = [pattern]
  let length = 0
  let lineStart = from === 0
  for (const run of buffer.iterateRunsBefore(from)) {
    if (!('text' in run) || run.marks?.some(protectedMark)) break
    let i = run.text.length
    while (i && !/\s/u.test(run.text[i - 1])) {
      if (++length > 4096) return true
      i--
    }
    parts.push(run.text.slice(i))
    lineStart = length === from || i > 0 && /[\r\n]/.test(run.text[i - 1])
    if (i) break
  }
  const word = parts.reverse().join('')
  // 在已有后文之前键入第三个横线也应保留字面量，不能消费部分分隔线。
  if (divider && lineStart && (word === '--' || word === '---')) return true
  return /:\/\/|www\.|mailto:|[a-z\d-]\.[a-z]{2,}[/:?#]/i.test(word)
}

/** 最后一个字符尚未写入。用单条增量替换标记，保留光标后面的正文和原有标记。 */
export function textShortcut(engine: DocumentReader, point: Point, key: string, marks?: readonly Mark[]): BrowserEdit | undefined {
  if (!triggers.has(key) || point.offset < 1 || marks?.some(protectedMark)) return
  const { blockId: id, slot, offset } = point
  const type = engine.getBlock(id)?.type
  if (!type || type === 'code') return
  const buffer = engine.getText(id, slot)
  if (!buffer) return
  try { buffer.assertBoundary(offset) } catch { return }
  let pattern = key
  for (const run of buffer.iterateRunsBefore(offset)) {
    if (!('text' in run) || run.marks?.some(protectedMark)) return
    marks ??= run.marks ?? []
    for (let i = run.text.length - 1; i >= 0; i--) {
      pattern = run.text[i] + pattern
      const replacement = replacements.get(pattern)
      if (replacement) {
        const from = offset - pattern.length + 1
        if (protectedContext(buffer, from, pattern, type === 'paragraph')) return
        const delta = deltaForRange(from, offset, [{ text: replacement, marks }])
        return { operations: [{ kind: 'text.delta', id, slot, delta }], cursor: { ...point, offset: from + replacement.length } }
      }
      if (pattern.length === 4) return
    }
  }
}
