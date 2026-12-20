import type { DeltaPart, DocumentReader, Point, TextBuffer } from '../core/index.ts'
import type { HistorySelection } from '../history/index.ts'
import type { BrowserEdit } from './editing.ts'

function beforeKey(buffer: TextBuffer, offset: number, key: string, limit: number): string {
  let line = ''
  let end = offset
  for (let size = 64; end > limit; size *= 2) {
    let start = Math.max(limit, end - size)
    try { buffer.assertBoundary(start) }
    catch { start-- }
    let part = ''
    for (const run of buffer.iterateRuns(start, end)) {
      if (!('text' in run) || run.marks?.some(mark => mark.type === 'code' || mark.type === 'link')) {
        part = ''
        continue
      }
      const split = Math.max(run.text.lastIndexOf('\n'), run.text.lastIndexOf('\r'))
      part = split < 0 ? part + run.text : run.text.slice(split + 1)
    }
    line = part + line
    if (part.length < end - start) break
    // 识别起始符前的完整单词即可排除网址，无需扫描更早的密集样式。
    const double = line.endsWith(key)
    const index = double ? line.lastIndexOf(key + key, line.length - 3) : line.lastIndexOf(key)
    if (index > 0 && /\s/.test(line.slice(0, index))) break
    end = start
  }
  return line
}

/** 在最后一个分隔符写入前转换。只删除标记，保留正文的其它样式和位置映射。 */
export function inlineShortcut(engine: DocumentReader, point: Point, key: string):
  (BrowserEdit & { exitMark: NonNullable<HistorySelection['exitMark']> }) | undefined {
  if (key !== '*' && key !== '_' && key !== '~' && key !== '`') return
  const { blockId: id, slot, offset } = point
  const type = engine.getBlock(id)?.type
  if (!type || type === 'code' || offset < 2) return
  const allowed = engine.schema.slot(type, slot)?.marks
  if (!allowed?.length) return
  const buffer = engine.getText(id, slot)!
  const limit = Math.max(0, offset - 4096)
  const line = beforeKey(buffer, offset, key, Math.max(0, limit - 1))
  const double = line.endsWith(key)
  if (key === '~' && !double || key === '`' && double) return
  const exitMark = key === '`' ? 'code' : key === '~' ? 'strike' : double ? 'bold' : 'italic'
  if (!allowed.includes(exitMark)) return
  const end = double ? line.length - 1 : line.length
  const marker = double ? key + key : key
  const index = line.lastIndexOf(marker, end - marker.length)
  // 双分隔符的第一个闭合键不能把第二个起始符误判为斜体。
  if (index < 0 || line[index - 1] === key || line[index + marker.length] === key) return
  const from = offset - line.length + index
  if (from < limit || !line.slice(index + marker.length, end).trim()) return
  let word = index
  while (word && !/\s/.test(line[word - 1])) word--
  if (line[index - 1] === '\\' || /https?:\/\/|www\./i.test(line.slice(word, index)) ||
      key === '_' && index && /[a-z0-9]/i.test(line[index - 1])) return
  const length = end - index - marker.length
  const delta: DeltaPart[] = []
  if (from) delta.push({ retain: from })
  delta.push({ delete: marker.length }, { retain: length, attributes: { [exitMark]: true } })
  if (double) delta.push({ delete: 1 })
  return { operations: [{ kind: 'text.delta', id, slot, delta }], cursor: { ...point, offset: from + length }, exitMark }
}
