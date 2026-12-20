import type { BrowserTextStyles } from './runtime-configuration.ts'
import type { DocumentReader, Run } from '../core/index.ts'
import { codeFields, codeSettings, type CodeFieldAdapter, type CodeSettings } from '../codec/code-settings.ts'
import { documentFont, portableRuns } from '../codec/font.ts'
import { blockUnderline } from '../block-underline.ts'
import { blockIndent, indentLevel, indentPadding } from '../block-indent.ts'
import { listMarker, listNumbering, resolvedNumbering, type Numbering } from '../list-numbering.ts'
import { renderRun } from './dom-text.ts'
import { selectedRanges, type LogicalSelection } from './editing.ts'

function applyUnderline(element: HTMLElement, styles?: BrowserTextStyles): void {
  element.dataset.blockUnderline = 'true'
  if (styles?.underlineBorder) element.style.borderBottom = styles.underlineBorder
}

type ListKind = Numbering | 'bullet' | 'task'

/** 与片段 lines 一一对应。仅新列表的第一项带 list，同一父项下可有多个列表。 */
export interface ListRow {
  depth: number
  list?: ListKind
  checked?: boolean
  blockUnderline?: boolean
  align?: string
}

export type BlockRow = ListRow | 'paragraph' | { type: 'heading'; level: number; align?: string; indent?: number } |
  { type: 'quote' | 'paragraph'; blockUnderline?: boolean; align?: string; indent?: number } | ({ type: 'code' } & CodeSettings)

// 外部粘贴可混排整表，内部 v1 的块行仍只描述文本块。
export type PasteRow = BlockRow | { type: 'table'; cells: Run[][][]; align: (string | null)[] }

export function isListRow(row: PasteRow): row is ListRow {
  return row !== 'paragraph' && 'depth' in row
}

export function blockAlignment(value: unknown): string | undefined {
  return typeof value === 'string' && ['left', 'center', 'right', 'justify'].includes(value) ? value : undefined
}

export interface ClipboardList {
  numbering?: Numbering
  rank: number
}

// 只写当前列表显式指定的方案。子列表的可见编号按复制范围内已输出的父项推算。
export function clipboardNumbering(element: HTMLElement, list: Numbering, parent?: ClipboardList): Numbering {
  element.setAttribute('start', String(list.start))
  if (list.numberingStyle) element.dataset.drawmaNumbering = element.dataset.numberingStyle = list.numberingStyle
  const outer = parent?.numbering
  return parent && outer ? { start: list.start, numberingStyle: list.numberingStyle ?? outer.numberingStyle,
    ancestors: [...(outer.ancestors ?? []), outer.start + parent.rank - 1] } : list
}

export function clipboardMarker(item: HTMLElement, level?: ClipboardList) {
  if (!level) return
  const { numbering, rank } = level
  if (numbering && (numbering.numberingStyle || numbering.ancestors)) item.style.listStyleType = '"' + listMarker(numbering, rank) + '"'
  level.rank++
}

export function selectedBlockLines(engine: DocumentReader, selection: LogicalSelection,
  include?: (id: string, index: number) => boolean, styles?: BrowserTextStyles) {
  const family = documentFont(engine)
  const lines: Array<readonly Run[]> = []
  const rows: BlockRow[] = []
  const stack: Array<{ id: string; item: string; task: boolean }> = []
  const acrossItems = !include && selection.anchor.blockId !== selection.focus.blockId &&
    [selection.anchor, selection.focus].every(point => point.slot === 'body' && engine.getBlock(point.blockId)?.type === 'list-item')
  let valid = true
  for (const range of selectedRanges(engine, selection)) {
    if (include && !include(range.id, lines.length)) continue
    // 非空首末项若只碰到边界，不为它们附带编号和勾选。原本为空的列表项仍可完整复制。
    if (acrossItems && range.from === range.to && engine.getText(range.id, range.slot)?.length) continue
    lines.push(portableRuns(engine, range.id, range.slot, range.runs, family))
    if (!valid) continue
    const item = engine.getBlock(range.id)
    if (!item || range.slot !== 'body') {
      valid = false
      continue
    }
    const indent = blockIndent(item.attrs, engine.blockStyles) || undefined
    const underline = blockUnderline(item.attrs, engine.blockStyles)
    if (item.type === 'paragraph' && !item.attrs.align && !indent && !underline) {
      stack.length = 0
      rows.push('paragraph')
      continue
    }
    const full = range.from === 0 && range.to === engine.getText(range.id, range.slot)?.length
    if (item.type !== 'list-item') {
      stack.length = 0
      const align = blockAlignment(item.attrs.align)
      if (engine.getParent(item.id) !== engine.rootId) valid = false
      else if (!full) rows.push('paragraph')
      else if (item.type === 'paragraph') rows.push({ type: 'paragraph', align, indent, ...(underline && { blockUnderline: true }) })
      else if (item.type === 'heading') rows.push({ type: 'heading', level: Number(item.attrs.level ?? 2), align, indent })
      else if (item.type === 'quote') rows.push({ type: 'quote', align, indent })
      else if (item.type === 'code') rows.push({ type: 'code',
        ...codeSettings(item.attrs, styles?.readCodeTheme, styles?.codeFields, engine.blockStyles) })
      else valid = false
      continue
    }
    // 单项内的局部复制仍为行内文字。跨项时正文已按范围裁切，应保留层级和中间项。
    if (!full && !include && !acrossItems) {
      valid = false
      continue
    }
    const id = engine.getParent(item.id)!
    let list: ListKind | undefined
    if (stack.at(-1)?.id !== id) {
      const owner = engine.getParent(id)
      // 选区从子项开始时，不捎带未选中的祖先正文。
      while (stack.length && stack.at(-1)?.id !== id && stack.at(-1)?.item !== owner) stack.pop()
      if (stack.at(-1)?.id !== id) {
        const block = engine.getBlock(id)!
        const task = block.attrs.task === true
        const numbering = stack.length ? listNumbering(block.attrs, engine.blockStyles) : resolvedNumbering(engine, block)
        list = task ? 'task' : numbering ? {
          start: numbering.start + engine.getChildRank(id, item.id)!, numberingStyle: numbering.numberingStyle,
        } : 'bullet'
        stack.push({ id, item: item.id, task })
      }
    }
    const level = stack.at(-1)!
    level.item = item.id
    const align = blockAlignment(item.attrs.align)
    rows.push({ depth: stack.length - 1, list, ...(align && { align }), ...(underline && { blockUnderline: true }),
      checked: level.task ? item.attrs.taskChecked === true : undefined })
  }
  // 只选到两个非空项之间的换行时，保持普通换行的复制行为。
  if (acrossItems && !lines.length) return { lines: [[], []], rows: undefined }
  return { lines, rows: valid && rows.some(row => row !== 'paragraph') ? rows : undefined }
}

/** 片段可来自外部程序。只接收能从前往后完整还原的层级和白名单字段。 */
export function decodeBlockRows(raw: unknown, length: number, mixed: boolean, styles?: BrowserTextStyles): BlockRow[] | undefined {
  if (!Array.isArray(raw) || raw.length !== length || !length) return
  const stack: ListKind[] = []
  const rows: BlockRow[] = []
  for (const row of raw) {
    if (mixed && row === 'paragraph') {
      stack.length = 0
      rows.push('paragraph')
      continue
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return
    const underline = row.blockUnderline === true ? { blockUnderline: true } : {}
    if ('type' in row) {
      if (!mixed || 'depth' in row) return
      stack.length = 0
      const align = blockAlignment(row.align)
      const indent = indentLevel(row.indent) || undefined
      if (row.type === 'heading' && Number.isInteger(row.level) && row.level >= 1 && row.level <= 6) {
        rows.push({ type: 'heading', level: row.level, align, indent })
      } else if (row.type === 'quote') rows.push({ type: 'quote', align, indent })
      else if (row.type === 'code') rows.push({ type: 'code', ...codeFields(row, styles?.readCodeTheme, styles?.codeFields) })
      else if (row.type === 'paragraph' && (align || indent || row.blockUnderline === true)) rows.push({ type: 'paragraph', align, indent, ...underline })
      else return
      continue
    }
    const { depth, list, checked } = row
    if (!Number.isInteger(depth) || depth < 0 || depth > stack.length) return
    if (list === 'task' || list === 'bullet') stack[depth] = list
    else if (list && typeof list === 'object' && Number.isInteger(list.start)) {
      const value = listNumbering({ ordered: true, start: list.start, numberingStyle: list.numberingStyle })!
      if (value.start !== list.start || value.numberingStyle !== list.numberingStyle) return
      stack[depth] = value
    } else if (list !== undefined || depth === stack.length) return
    stack.length = depth + 1
    if (stack[depth] === 'task' ? typeof checked !== 'boolean' : checked !== undefined) return
    const align = blockAlignment(row.align)
    rows.push({ depth, list: list === undefined ? undefined : stack[depth], checked, ...(align && { align }), ...underline })
  }
  return rows.some(row => row !== 'paragraph') ? rows : undefined
}

/** 引用以无标记换行分段。HTML 中显式写出段落，以便还原引用的子块。 */
function renderQuote(document: Document, block: HTMLElement, line: readonly Run[], styles?: BrowserTextStyles): void {
  let paragraph = document.createElement('p')
  block.append(paragraph)
  for (const run of line) {
    if (!('text' in run) || run.marks?.length) {
      paragraph.append(renderRun(document, run, styles))
      continue
    }
    for (const [i, text] of run.text.split('\n').entries()) {
      if (i) {
        paragraph = document.createElement('p')
        block.append(paragraph)
      }
      if (text) paragraph.append(text)
    }
  }
}

export function writeCodeSettings(pre: HTMLElement, settings: CodeSettings, extra?: CodeFieldAdapter) {
  const { caption, codeTheme, collapsed } = settings
  if (caption) pre.dataset.drawmaCodeCaption = caption
  if (codeTheme) pre.dataset.drawmaCodeTheme = codeTheme
  if (collapsed) pre.dataset.drawmaCodeCollapsed = 'true'
  extra?.toHtml(settings, (name, value) => pre.setAttribute(name, value))
}

export function renderBlockRows(document: Document, container: HTMLElement, lines: readonly (readonly Run[])[], rows?: BlockRow[],
  appendChildren?: (index: number, item: HTMLElement) => void, styles?: BrowserTextStyles): void {
  const stack: Array<ClipboardList & { element: HTMLElement }> = []
  for (const [index, line] of lines.entries()) {
    const row = rows?.[index] ?? 'paragraph'
    if (!isListRow(row)) {
      stack.length = 0
      const tag = row === 'paragraph' || row.type === 'paragraph' ? 'p' :
        row.type === 'heading' ? 'h' + row.level : row.type === 'quote' ? 'blockquote' : 'pre'
      const block = document.createElement(tag)
      if (row !== 'paragraph' && row.type === 'code') {
        writeCodeSettings(block, row, styles?.codeFields)
        // code 包裹使 HTML 解析器不会吞掉 pre 后的首个换行。
        const code = document.createElement('code')
        if (row.language) code.className = 'language-' + row.language
        code.textContent = line.map(run => 'text' in run ? run.text : '\ufffc').join('')
        block.append(code)
      } else {
        block.style.whiteSpace = 'pre-wrap'
        if (row !== 'paragraph' && row.type === 'paragraph' && row.blockUnderline) applyUnderline(block, styles)
        if (row !== 'paragraph' && row.align) block.style.textAlign = row.align
        if (tag === 'blockquote') renderQuote(document, block, line, styles)
        else for (const run of line) block.append('text' in run && !run.marks?.length ? run.text : renderRun(document, run, styles))
      }
      if (row !== 'paragraph' && row.indent) {
        block.dataset.drawmaIndent = String(row.indent)
        block.dir = 'auto'
        block.style.paddingInlineStart = indentPadding(row.indent)
      }
      container.append(block)
      continue
    }
    const { depth, list, checked } = row
    stack.length = depth + 1
    if (list) {
      const parent = stack[depth - 1]
      const owner = parent ? parent.element.lastElementChild! : container
      let numbering: Numbering | undefined
      const element = document.createElement(typeof list === 'object' ? 'ol' : 'ul')
      if (typeof list === 'object') {
        numbering = clipboardNumbering(element, list, parent)
      } else if (list === 'task') element.dataset.listType = 'task'
      owner.append(element)
      stack[depth] = { element, numbering, rank: 0 }
    }
    const level = stack[depth]
    const item = document.createElement('li')
    item.style.whiteSpace = 'pre-wrap'
    if (row.blockUnderline) applyUnderline(item, styles)
    if (row.align) item.style.textAlign = row.align
    clipboardMarker(item, level)
    if (checked !== undefined) {
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.disabled = true
      box.defaultChecked = checked
      item.append(box)
    }
    // 普通正文可由 append 直接生成文本节点，无需为临时片段计算渲染缓存键。
    for (const run of line) item.append('text' in run && !run.marks?.length ? run.text : renderRun(document, run, styles))
    appendChildren?.(index, item)
    level.element.append(item)
  }
}
