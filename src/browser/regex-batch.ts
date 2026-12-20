export interface RegexBatch {
  query: string
  caseSensitive?: boolean
  wholeWord?: boolean
  texts: string[]
  remaining: number
}

export type RegexReply = { offsets: Uint32Array[] } | { error: string }

/** 只在独立线程中运行。跳过零宽结果时按码点前进，避免在代理对中间重新匹配。 */
export function matchBatch(batch: RegexBatch): RegexReply {
  const source = batch.wholeWord ? '\\b(?:' + batch.query + ')\\b' : batch.query
  const pattern = new RegExp(source, batch.caseSensitive ? 'gu' : 'giu')
  let remaining = batch.remaining
  const offsets: Uint32Array[] = []
  for (const text of batch.texts) {
    const values: number[] = []
    for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
      if (!hit[0].length) {
        pattern.lastIndex += (text.codePointAt(hit.index) ?? 0) > 0xffff ? 2 : 1
        continue
      }
      if (hit[0].includes('\ufffc')) continue
      if (--remaining < 0) return { error: '匹配超过 100 万处，请缩小查找范围' }
      values.push(hit.index, pattern.lastIndex)
    }
    offsets.push(Uint32Array.from(values))
  }
  return { offsets }
}
