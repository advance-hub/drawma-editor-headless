import type { BlockRecord, DocumentReader, JsonObject } from './core/index.ts'
import { styleValue, type BlockStyleAdapter } from './block-style.ts'

const digits = '零一二三四五六七八九'
const units = ' 十百千'

export type NumberingStyle = 'standard' | 'multilevel' | 'chinese' | 'chinese-parenthesized'

export function isNumberingStyle(value: unknown): value is NumberingStyle {
  return value === 'standard' || value === 'multilevel' || value === 'chinese' || value === 'chinese-parenthesized'
}

export interface Numbering {
  start: number
  numberingStyle?: NumberingStyle
  ancestors?: readonly number[]
}

export function htmlNumbering(start: string | undefined, style: string | undefined): Numbering {
  const raw = start?.trim()
  return listNumbering({ ordered: true, start: raw && /^[+-]?\d+$/.test(raw) ? Number(raw) : 1, numberingStyle: style ?? '' })!
}

function chinese(value: number): string {
  if (value < 1 || value > 9999) return String(value)
  let result = ''
  let gap = false
  for (let power = 3; power >= 0; power--) {
    const digit = Math.floor(value / 10 ** power) % 10
    if (!digit) {
      if (result) gap = true
      continue
    }
    if (gap) result += '零'
    if (result || digit !== 1 || power !== 1) result += digits[digit]
    if (power) result += units[power]
    gap = false
  }
  return result
}

function alphabetic(value: number): string {
  let text = ''
  while (value > 0) {
    value--
    text = String.fromCharCode(97 + value % 26) + text
    value = Math.floor(value / 26)
  }
  return text
}

const romanDigits = [
  ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix'],
  ['', 'x', 'xx', 'xxx', 'xl', 'l', 'lx', 'lxx', 'lxxx', 'xc'],
  ['', 'c', 'cc', 'ccc', 'cd', 'd', 'dc', 'dcc', 'dccc', 'cm'],
  ['', 'm', 'mm', 'mmm'],
]

function roman(value: number): string {
  // 起点来自外部文档，超出常规罗马数字范围时不按千位重复拼接。
  if (value > 3999) return String(value)
  let text = ''
  for (let power = 3; power >= 0; power--) text += romanDigits[power][Math.floor(value / 10 ** power) % 10]
  return text
}

export function listMarker(numbering: Numbering, rank: number): string {
  const value = numbering.start + rank
  const { numberingStyle: style, ancestors } = numbering
  const depth = ancestors?.length ?? 0
  if (style === 'multilevel') return (ancestors?.length ? ancestors.join('.') + '.' : '') + value + '.'
  if (style === 'chinese' || style === 'chinese-parenthesized') {
    const level = (depth + Number(style === 'chinese-parenthesized')) % 3
    if (!level) return chinese(value) + '、'
    if (level === 1) return '（' + chinese(value) + '）'
  } else if (value > 0) {
    if (depth % 3 === 1) return alphabetic(value) + '.'
    if (depth % 3 === 2) return roman(value) + '.'
  }
  return value + '.'
}

export function orderedMarker(marker: string): Numbering | undefined {
  const normalized = marker.replace(/[０-９．（）]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
  if (/^\d{1,9}[.)。、]$/.test(normalized)) return { start: Number(normalized.slice(0, -1)) }
  const match = /^(?:([零一二三四五六七八九十百千]+)、|\(([零一二三四五六七八九十百千]+)\))$/.exec(normalized)
  if (!match) return
  const word = match[1] ?? match[2]
  let value = 0
  let digit = 0
  for (const char of word) {
    if (digits.includes(char)) digit = digits.indexOf(char)
    else {
      value += (digit || 1) * 10 ** units.indexOf(char)
      digit = 0
    }
  }
  const start = value + digit
  // 只消费规范写法，避免把年份、一二或一百一等正文误判成编号。
  if (chinese(start) !== word) return
  return { start, numberingStyle: match[1] ? 'chinese' : 'chinese-parenthesized' }
}

export function listNumbering(attrs: JsonObject, styles?: BlockStyleAdapter): Numbering | undefined {
  if (attrs.ordered !== true) return
  const start = styleValue(attrs, 'start', styles)
  const style = styleValue(attrs, 'numberingStyle', styles)
  return {
    start: typeof start === 'number' && Number.isInteger(start) && start >= -2147483648 && start <= 2147483647 ? start : 1,
    numberingStyle: isNumberingStyle(style) ? style : undefined,
  }
}

export function parentOrderedList(engine: DocumentReader, id: string): BlockRecord | undefined {
  const item = engine.getParent(id)
  if (!item || engine.getBlock(item)?.type !== 'list-item') return
  const parent = engine.getParent(item)
  const block = parent && engine.getBlock(parent)
  if (block && block.type === 'list' && block.attrs.ordered === true) return block
}

/** 每个列表只计算一次祖先路径，排名来自模型，和滚动窗口内的 DOM 顺序无关。 */
export function resolvedNumbering(engine: DocumentReader, list: BlockRecord, styles = engine.blockStyles): Numbering | undefined {
  const result = listNumbering(list.attrs, styles)
  if (!result) return
  const ancestors: number[] = []
  for (let parent = parentOrderedList(engine, list.id); parent; parent = parentOrderedList(engine, list.id)) {
    const numbering = listNumbering(parent.attrs, styles)!
    const rank = engine.getChildRank(parent.id, engine.getParent(list.id)!)!
    ancestors.push(numbering.start + rank)
    result.numberingStyle ??= numbering.numberingStyle
    list = parent
  }
  if (ancestors.length) result.ancestors = ancestors.reverse()
  return result
}
