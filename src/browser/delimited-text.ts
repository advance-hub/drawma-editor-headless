import type { Run } from '../core/index.ts'

const tooLarge = '粘贴表格过大，请缩小范围。'

// 仅在两种分隔符同时存在时检查。连续两个双引号不改变所在字段的引用状态。
export function hasTabSeparator(text: string) {
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === '\t') return true
  }
  return false
}

// 调用方已统一换行并去掉一个末尾换行。TSV 的单列与不等长行留给粘贴目标判断。
export function parseDelimited(text: string, delimiter: ',' | '\t', limit: number): Run[][][] | undefined {
  const csv = delimiter === ','
  if (csv) {
    text = text.trim()
    if (!text.includes(',') || !text.includes('\n')) return
  }
  const rows: Run[][][] = [[]]
  let count = 0
  let columns = 0
  let height = 0
  let widest = 0
  let narrowest = Infinity
  let oversized = false
  let i = 0
  while (i <= text.length) {
    columns++
    if (++count > limit || columns > 256) {
      // 长篇正文也可能有大量逗号。停止分配单元格，确认是 CSV 后再报超限。
      if (!csv) throw new Error(tooLarge)
      oversized = true
    }
    if (csv) while (text[i] === ' ' || text[i] === '\t') i++
    let value = ''
    if (text[i] === '"') {
      const start = ++i
      while (i < text.length) {
        if (text[i] !== '"') i++
        else if (text[i + 1] === '"') i += 2
        else break
      }
      if (i === text.length) return
      if (!oversized) value = text.slice(start, i).replace(/""/g, '"')
      i++
      if (csv) while (text[i] === ' ' || text[i] === '\t') i++
      if (i < text.length && text[i] !== delimiter && text[i] !== '\n') return
    } else {
      const start = i
      while (i < text.length && text[i] !== delimiter && text[i] !== '\n') {
        if (csv && text[i] === '"') return
        i++
      }
      if (!oversized) value = csv ? text.slice(start, i).trim() : text.slice(start, i)
    }
    if (!oversized) rows[rows.length - 1].push(value ? [{ text: value }] : [])
    if (text[i++] === delimiter) continue
    if (csv) {
      height++
      widest = Math.max(widest, columns)
      narrowest = Math.min(narrowest, columns)
      if (narrowest < 2 || narrowest * 4 < widest * 3) return
    }
    columns = 0
    if (i <= text.length && !oversized) rows.push([])
  }
  if (csv) {
    if (height < 2) return
    if (oversized || height * widest > limit) throw new Error(tooLarge)
    for (const row of rows) while (row.length < widest) row.push([])
  }
  return rows
}
