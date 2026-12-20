import { encodeClipboard, type ClipboardSession } from './clipboard-session.ts'
import {
  checkedClipboardText, ClipboardCodec, clipboardMime, displayText, isClipboardRun, plainLines, plainText, withinClipboardLimit,
} from '../clipboard.ts'
import type { BrowserTextStyles } from './runtime-configuration.ts'
import { isSafeLink, type JsonObject, type Run, type TextSlotDefinition } from '../core/index.ts'
import { fontMark } from '../codec/font.ts'
import { columnWidth } from '../table-widths.ts'
import { webAddress } from './auto-link.ts'
import { listNumbering } from '../list-numbering.ts'
import { decodeBlockRows, isListRow, renderBlockRows, type BlockRow, type PasteRow } from './block-fragment.ts'
import { clipboardTable, parseClipboardHtml } from './paste-html.ts'
import { clipboardMarkdown, hasCodeFence } from './paste-markdown.ts'
import { hasTabSeparator, parseDelimited } from './delimited-text.ts'
import { cellFormat, type CellFormat } from '../codec/table-format.ts'

export { checkedClipboardText, clipboardMime, maxClipboardBytes, plainLines, plainText } from '../clipboard.ts'
const maxPastedLinks = 1000

export interface EditorClipboard {
  readonly text: string
  readonly html: string
  readonly fragment: string
  readonly hasCellChildren?: true
  readonly hasListChildren?: true
}

export function clipboardFor(document: Document, lines: readonly (readonly Run[])[], rows?: BlockRow[],
  append?: (index: number, item: HTMLElement, plain: string[]) => ClipboardChild[] | undefined, styles?: BrowserTextStyles, session?: ClipboardSession): EditorClipboard {
  const container = document.createElement('div')
  const listRows = rows?.every(isListRow) ? rows : undefined
  const first = listRows?.[0]?.list
  // 简写编号不包含逐项样式，带对齐或底线的列表必须保留完整行记录。
  const numbering = typeof first === 'object' && listRows?.every((row, i) => !row.align && !row.blockUnderline && (!i || !row.list))
    ? first : undefined
  const listChildren: [number, ClipboardChild[]][] = []
  const text = lines.map(plainText)
  renderBlockRows(document, container, lines, rows, append && ((index, item) => {
    const plain = [text[index]]
    const nodes = append(index, item, plain)
    if (nodes?.length) {
      listChildren.push([index, nodes])
      text[index] = plain.join('\n')
    }
  }), styles)
  return {
    text: text.join('\n'),
    html: container.innerHTML,
    ...(listChildren.length && { hasListChildren: true as const }),
    fragment: encodeClipboard({ version: 1, lines, numbering, listRows: numbering ? undefined : listRows, blockRows: listRows ? undefined : rows,
      listChildren: listChildren.length ? listChildren : undefined }, session, document, styles),
  }
}

export function writeClipboard(target: DataTransfer, contents: EditorClipboard): void {
  if ((contents.hasCellChildren || contents.hasListChildren) && !withinClipboardLimit(contents.fragment)) {
    throw new Error('子块内容超出剪贴板上限，请缩小复制范围。')
  }
  target.setData('text/plain', contents.text)
  target.setData('text/html', contents.html)
  target.setData(clipboardMime, contents.fragment)
}

export interface ClipboardTable {
  rows: Run[][][]
  csv?: boolean
  headerRow?: boolean
  headerColumn?: boolean
  spans?: Map<number, { rowSpan: number; colSpan: number }>
  covered?: Set<number>
  colWidths?: number[]
  formats?: Map<number, CellFormat>
  children?: Map<number, ClipboardChild[]>
}

export interface ClipboardChild {
  parent: number
  type: string
  attrs: JsonObject
  texts: Record<string, Run[]>
}

export function readBlockForest(raw: unknown, limit: number, newId: () => string) {
  return readChildren([[0, raw]], () => true, 1, limit, newId).get(0)!
}

// 父序号必须先于子块，-1 指本次插入的父容器。严禁片段引用目标文档的任意块。
function readChildren(raw: unknown, accepts: (index: number) => boolean, count: number, limit: number, newId: () => string) {
  const invalid = () => new Error('子块数据无效，已取消粘贴。')
  if (!Array.isArray(raw) || !raw.length || raw.length > count) throw invalid()
  const result = new Map<number, ClipboardChild[]>()
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) throw invalid()
    const [index, nodes] = entry
    if (!Number.isSafeInteger(index) || index < 0 || index >= count || !accepts(index) ||
        result.has(index) || !Array.isArray(nodes) || !nodes.length) throw invalid()
    if ((limit -= nodes.length) < 0) throw new Error('粘贴子块过多，请缩小范围。')
    const children: ClipboardChild[] = []
    for (const node of nodes) {
      if (!node || typeof node !== 'object') throw invalid()
      const { parent, type, attrs, texts } = node
      if (!Number.isSafeInteger(parent) || parent < -1 || parent >= children.length ||
          typeof type !== 'string' || !attrs || typeof attrs !== 'object' || Array.isArray(attrs) ||
          !texts || typeof texts !== 'object' || Array.isArray(texts)) throw invalid()
      const slots: Record<string, Run[]> = Object.create(null)
      for (const [slot, runs] of Object.entries(texts)) {
        if (!Array.isArray(runs) || !runs.every(isClipboardRun)) throw invalid()
        slots[slot] = renewAtoms([runs], newId)[0]
      }
      children.push({ parent, type, attrs, texts: slots })
    }
    result.set(index, children)
  }
  return result
}

function withSpans(rows: Run[][][], columns: number, layout: unknown[]): ClipboardTable | undefined {
  const spans = new Map<number, { rowSpan: number; colSpan: number }>()
  const covered = new Set<number>()
  for (const span of layout) {
    if (!Array.isArray(span) || span.length !== 3 || !span.every(Number.isSafeInteger)) return
    const [index, rowSpan, colSpan] = span
    if (index < 0 || index >= rows.length * columns || rowSpan < 1 || colSpan < 1 ||
        index % columns + colSpan > columns || Math.floor(index / columns) + rowSpan > rows.length) return
    for (let y = 0; y < rowSpan; y++) for (let x = 0; x < colSpan; x++) {
      const i = index + y * columns + x
      if (covered.has(i) || spans.has(i)) return
      // 伪造跨度不能掩盖原本有内容的格子。
      if (i !== index) {
        if (rows[Math.floor(i / columns)][i % columns]?.length) return
        covered.add(i)
      }
    }
    spans.set(index, { rowSpan, colSpan })
  }
  return { rows, spans, covered }
}

// 某些表格应用仅提供分隔文本 MIME。代码块和强制纯文本也应能取到原始文字。
function clipboardText(source: DataTransfer) {
  return source.getData('text/plain') || source.getData('text/tab-separated-values') || source.getData('text/csv')
}

export function readTableClipboard(document: Document, source: DataTransfer, limit: number,
  newId: () => string, inTable: boolean, axis?: 'row' | 'column' | 'table' | 'rectangle',
  internal = source.getData(clipboardMime), styles?: BrowserTextStyles): ClipboardTable | undefined {
  if (internal) {
    const fragment = decodeFragment(internal, styles)
    if (!fragment?.table || typeof fragment.table !== 'object') return
    const { lines, table } = fragment
    const columns = 'columns' in table ? table.columns : undefined
    if (typeof columns !== 'number' || !Number.isInteger(columns) || columns < 1 || columns > 256 ||
        !lines.length || lines.length % columns || !('spans' in table) || !Array.isArray(table.spans)) return
    if (lines.length > limit) throw new Error('粘贴表格过大，请缩小范围。')
    const widths = 'colWidths' in table ? table.colWidths : undefined
    const colWidths = Array.isArray(widths) && widths.length === columns &&
      widths.every(v => Number.isInteger(v) && columnWidth(v) === v) ? widths : undefined
    const rows: Run[][][] = []
    const renewed = renewAtoms(lines, newId)
    for (let i = 0; i < lines.length; i += columns) rows.push(renewed.slice(i, i + columns))
    const matrix = withSpans(rows, columns, table.spans)
    if (!matrix) return
    if ('children' in table) matrix.children = readChildren(table.children, index => !matrix.covered?.has(index), lines.length, limit, newId)
    const formats = new Map<number, CellFormat>()
    if ('formats' in table && Array.isArray(table.formats) && table.formats.length <= lines.length) {
      for (const entry of table.formats) {
        if (!Array.isArray(entry) || entry.length !== 2) continue
        const [index, value] = entry
        if (!Number.isSafeInteger(index) || index < 0 || index >= lines.length || matrix.covered?.has(index)) continue
        formats.set(index, cellFormat(value))
      }
    }
    return { ...matrix, colWidths, formats,
      headerRow: 'headerRow' in table && table.headerRow === true,
      headerColumn: 'headerColumn' in table && table.headerColumn === true }
  }
  const html = source.getData('text/html')
  // 表格应用可能另附按空格排版的纯文本。优先取明确声明列分隔符的版本，强制纯文本仍走原通道。
  const plain = source.getData('text/tab-separated-values') || source.getData('text/plain') || source.getData('text/csv')
  if (inTable && !plain.includes('\t')) {
    const markdown = clipboardMarkdown(document, plain, html, 'cells')
    const row = markdown?.rows?.[0]
    if (row && row !== 'paragraph' && !isListRow(row) && row.type === 'table') return { rows: row.cells }
  }
  const tabs = plain.includes('\t')
  const rich = html && withinClipboardLimit(html)
  if (rich && /<table[\s>]/i.test(html)) {
    const parsed = clipboardTable(document, html, limit, styles)
    if (!parsed) return
    const matrix = withSpans(parsed.rows, parsed.width, parsed.spans)
    return matrix && { ...matrix, formats: parsed.formats, colWidths: parsed.colWidths }
  }
  // 电子表格可能同时提供普通 HTML 和 TSV。只有显式选格时才允许后者接管。
  if (rich && (!axis || !tabs || source.files?.length)) return
  const columnSelected = axis === 'column' || axis === 'rectangle'
  const csv = !html && !source.files?.length && plain.includes(',') && /[\r\n]/.test(plain)
  if (!tabs && !csv && !(columnSelected && /[\r\n]/.test(plain))) return
  const text = checkedClipboardText(plain).toWellFormed().replace(/\r\n?/g, '\n').replace(/\n$/, '')
  // 围栏中的制表符是代码缩进。只有单独成行的开闭标记才让出表格优先级。
  if (!inTable && hasCodeFence(text)) return
  if (csv && (!tabs || !hasTabSeparator(text))) {
    // 已有的 Markdown 块不能被段落中的逗号误拆为表格。
    if (!inTable && clipboardMarkdown(document, text, '', 'blocks')?.rows) return
    const rows = parseDelimited(text, ',', limit)
    if (rows) return { rows, csv: true }
  }
  // 只有显式选中整列或矩形，才将单列的多行纯文本按行分配。
  if (!tabs && !columnSelected) return
  const rows = parseDelimited(text, '\t', limit)
  return rows && ((!rich && columnSelected) || rows.some(row => row.length > 1)) ? { rows } : undefined
}

function decodeFragment(source: string, styles?: BrowserTextStyles): { lines: Run[][]; table?: unknown; rows?: BlockRow[]; listChildren?: unknown } | undefined {
  const fragment = ClipboardCodec.decodeFragment(source)
  if (!fragment) return
  try {
    const table = 'table' in fragment ? fragment.table : undefined
    const raw = !table && 'numbering' in fragment && fragment.numbering
    const numbering = raw && typeof raw === 'object' && 'start' in raw && typeof raw.start === 'number'
      ? listNumbering({ ordered: true, start: raw.start, numberingStyle:
        'numberingStyle' in raw && typeof raw.numberingStyle === 'string' ? raw.numberingStyle : '' }) : undefined
    const rows = !table && 'blockRows' in fragment ? decodeBlockRows(fragment.blockRows, fragment.lines.length, true, styles)
      : !table && 'listRows' in fragment ? decodeBlockRows(fragment.listRows, fragment.lines.length, false)
      : numbering ? fragment.lines.map((_, i) => ({ depth: 0, list: i ? undefined : numbering })) : undefined
    return { lines: fragment.lines, table, rows,
      listChildren: 'listChildren' in fragment ? fragment.listChildren : undefined }
  } catch {
    return undefined
  }
}

function renewAtoms(lines: Run[][], createId: () => string) {
  return lines.map(line => line.map(run => 'text' in run ? run : { ...run, atomId: createId() }))
}

interface ClipboardContent {
  lines: readonly (readonly Run[])[]
  listChildren?: Map<number, ClipboardChild[]>
  singleUrl?: string
  rows?: PasteRow[]
}

// 句尾标点留在正文里。英文括号可能属于网址路径，只移去未配对的右括号。
function withoutSentenceEnding(token: string): string {
  if (!'.,;:!)'.includes(token[token.length - 1])) return token
  let balance = 0
  for (const char of token) {
    if (char === '(') balance++
    else if (char === ')') balance--
  }
  let end = token.length
  while (end) {
    const char = token[end - 1]
    if (char === ')' && balance < 0) balance++
    else if (!'.,;:!'.includes(char)) break
    end--
  }
  return token.slice(0, end)
}

function linkedText(text: string): ClipboardContent | undefined {
  if (/[\r\n\u2028\u2029]/.test(text)) return
  const runs: Run[] = []
  const trimmed = text.trim()
  let offset = 0
  let links = 0
  let singleUrl: string | undefined
  for (const match of text.matchAll(/(?:https?:\/\/|www\.)[^\s<>"'，。；！？、【】（）《》“”‘’]+/gi)) {
    // 独立粘贴的地址可能以标点结尾，保留原路径，避免将选中文字误替换。
    const label = match[0] === trimmed ? trimmed : withoutSentenceEnding(match[0])
    const href = webAddress(label)
    if (!href) continue
    // 高密度网址仍可按普通文本粘贴，避免把剪贴板放大为大量 DOM 与标记。
    if (++links > maxPastedLinks) return
    if (trimmed === label) singleUrl = href
    if (match.index > offset) runs.push({ text: text.slice(offset, match.index) })
    runs.push({ text: label, marks: [{ type: 'link', attrs: { href } }] })
    offset = match.index + label.length
  }
  if (!offset) return
  if (offset < text.length) runs.push({ text: text.slice(offset) })
  return { lines: [runs], singleUrl }
}

export function readClipboard(document: Document, source: DataTransfer, createId: () => string,
  mode: 'plain' | 'rich' | 'paste', target: 'blocks' | 'items' | 'text', limit = 0, styles?: BrowserTextStyles, internal?: string): ClipboardContent {
  const plainOnly = mode === 'plain'
  if (!plainOnly) {
    const own = decodeFragment(internal ?? source.getData(clipboardMime), styles)
    if (own?.table && typeof own.table === 'object' && 'children' in own.table) {
      throw new Error('此处无法保留单元格子块，请粘贴到独立段落或空白单元格。')
    }
    if (own?.listChildren !== undefined) {
      const rows = own.rows
      if (!rows || target === 'text' || mode !== 'paste') throw new Error('此处无法保留列表子块，请粘贴到独立段落或列表项。')
      const listChildren = readChildren(own.listChildren, index => isListRow(rows[index]), rows.length, limit, createId)
      return { lines: renewAtoms(own.lines, createId), rows, listChildren }
    }
    if (own) return { lines: renewAtoms(own.lines, createId), rows: own.rows }
  }
  const html = plainOnly ? '' : source.getData('text/html')
  const plain = clipboardText(source)
  if (mode === 'paste' && target !== 'text') {
    const markdown = clipboardMarkdown(document, plain, html, target)
    if (markdown) return markdown
  }
  if (html && withinClipboardLimit(html)) {
    try {
      const rich = parseClipboardHtml(document, html, target, styles)
      if (rich.lines.length) return rich
    } catch (error) {
      if (!plain) throw error
    }
  } else if (html && !plain) throw new Error('Clipboard HTML exceeds the editor paste limit')
  if (!plain) return { lines: [] }
  checkedClipboardText(plain)
  if (mode === 'paste' && !html) {
    const linked = linkedText(plain.toWellFormed())
    if (linked) return linked
  }
  return { lines: plainLines(plain) }
}

export function fitClipboard(lines: readonly (readonly Run[])[], slot: TextSlotDefinition | undefined, scope?: string): Run[][] {
  return lines.map(line => fitClipboardLine(line, slot, scope))
}

export function fitClipboardLine(line: readonly Run[], slot: TextSlotDefinition | undefined, scope?: string): Run[] {
  return line.map((run): Run => {
    const atom = !('text' in run) && slot?.atoms?.includes(run.atomType)
    const allowed = atom ? slot?.atomMarks : slot?.marks
    const kept = new Map((run.marks ?? []).filter((mark) =>
      allowed?.includes(mark.type) && (mark.type !== 'link' || isSafeLink(mark.attrs?.href)),
    ).map((mark) => [mark.type, mark]))
    if (scope && kept.has('fontFamily')) {
      const font = fontMark('fontFamily', kept.get('fontFamily')?.attrs?.value, scope)
      if (font) kept.set('fontFamily', font)
      else kept.delete('fontFamily')
    }
    const marks = kept.size ? { marks: [...kept.values()] } : {}
    if (atom && !('text' in run)) {
      return { atomId: run.atomId, atomType: run.atomType, attrs: run.attrs, ...marks }
    }
    return { text: displayText(run), ...marks }
  })
}
