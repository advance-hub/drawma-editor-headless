import { isSafeLink, type DocumentReader, type Operation, type Point } from '../core/index.ts'

const maxWordLength = 4096

export function webAddress(word: string): string | undefined {
  if (!/^(?:https?:\/\/|www\.)[^\s<>"']+$/i.test(word)) return
  const href = /^www\./i.test(word) ? 'https://' + word : word
  if (isSafeLink(href) && URL.canParse(href)) return href
}

/** 只在空格和回车时检查前一个词。分批向前读，短词不扫描整段，超长词不截断识别。 */
export function autoLinkBefore(engine: DocumentReader, point: Point): Operation | undefined {
  const { blockId, slot, offset } = point
  const type = engine.getBlock(blockId)?.type
  if (!type || offset < 5 || type === 'code' || !engine.schema.slot(type, slot)?.marks?.includes('link')) return
  const buffer = engine.getText(blockId, slot)!
  const limit = Math.max(0, offset - maxWordLength - 1)
  let end = offset
  let word = ''
  for (let size = 64; end > limit; size *= 2) {
    let start = Math.max(limit, end - size)
    // 窗口恰好切进代理对时多取一个代码单元。
    try { buffer.assertBoundary(start) }
    catch { start-- }
    let part = ''
    let protectedUntil = 0
    for (const run of buffer.iterateRuns(start, end)) {
      part += 'text' in run ? run.text : '\ufffc'
      if (run.marks?.some(mark => mark.type === 'link' || mark.type === 'code')) protectedUntil = part.length
    }
    let from = part.length
    while (from && !/\s/.test(part[from - 1])) from--
    if (protectedUntil > from) return
    word = part.slice(from) + word
    if (word.length > maxWordLength || word.includes('\ufffc')) return
    if (from) break
    end = start
  }
  const href = webAddress(word)
  if (!href) return
  const before = offset - word.length
  const link = { retain: word.length, attributes: { link: { href } } }
  return { kind: 'text.delta', id: blockId, slot, delta: before ? [{ retain: before }, link] : [link] }
}
