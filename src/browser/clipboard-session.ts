import { isSafeLink, type BlockStyleAdapter, type JsonObject, type Mark, type Run } from '../core/index.ts'
import { equalJson } from '../core/json.ts'
import { fontMark } from '../codec/font.ts'
import { clipboardColor, dottedColor } from '../codec/html-color.ts'
import { cellFormat } from '../codec/table-format.ts'
import { blockIndent, supportsIndent } from '../block-indent.ts'
import { blockUnderline } from '../block-underline.ts'
import { listNumbering } from '../list-numbering.ts'
import { tableWidths } from '../table-widths.ts'
import { inlineFormulaAttrs, validInlineLatex } from '../inline-formula.ts'
import { blockAlignment } from './block-fragment.ts'
import type { ClipboardChild } from './clipboard.ts'
import { safeLink } from './dom-text.ts'
import type { BrowserTextStyles } from './runtime-configuration.ts'
import { withinClipboardLimit } from '../clipboard.ts'

export { maxClipboardBytes } from '../clipboard.ts'

// 对外片段只带展示字段。记录在剪贴板之外的原文必须同时匹配实例和完整副本，不能按名称猜测。
export class ClipboardSession {
  #last?: { portable: string; original: string }

  remember(portable: string, original: string) {
    if (!withinClipboardLimit(original)) {
      throw new Error('内容超出剪贴板上限，请缩小复制范围。')
    }
    this.#last = { portable, original }
  }

  read(value: string) {
    return this.#last && this.#last.portable === value ? this.#last.original : value
  }

  clear() { this.#last = undefined }
}

// 仅筛键名仍会外发未生效的值、备用字段和未识别的预设。按显示时的优先级重建标记。
function portableMark(mark: Mark, document?: Document, styles?: BrowserTextStyles): Mark | undefined {
  const { type, attrs } = mark
  if (type === 'link') {
    const href = attrs?.href
    if (isSafeLink(href) && (!document || safeLink(document, href))) return { type, attrs: { href } }
    return
  }
  if (type === 'fontSize' || type === 'fontFamily') return fontMark(type, attrs?.value)
  if (type === 'color' || type === 'highlight' || type === 'dottedUnderline') {
    const preset = type === 'color' && styles?.portableColor?.(mark)
    if (preset) return preset
    const color = attrs?.value ?? attrs?.color
    const validColor = type === 'dottedUnderline' ? dottedColor : clipboardColor
    if (!validColor(color, document)) return
    return { type, attrs: attrs?.value == null ? { color } : { value: color } }
  }
  return attrs ? { type } : mark
}

interface BlockDisplay {
  readonly blockStyles?: BlockStyleAdapter
  readonly document?: Document
  readonly quoteContainer?: boolean
  readonly code?: JsonObject
}

// 与 HTML 使用同一套展示规则。未知块和空行没有默认可公开的字段。
function displayAttrs(type: string, attrs: JsonObject, { blockStyles, document, quoteContainer, code }: BlockDisplay): JsonObject {
  if (type === 'code') return code ?? {}
  if (type === 'table-cell') {
    const { colSpan, rowSpan } = attrs
    return {
      ...cellFormat(attrs, undefined, blockStyles, document),
      ...(typeof colSpan === 'number' && { colSpan }),
      ...(typeof rowSpan === 'number' && { rowSpan }),
    }
  }
  const text = supportsIndent(type) || quoteContainer
  const indent = (text || type === 'table' || type === 'list') && blockIndent(attrs, blockStyles)
  if (type === 'table') {
    const colWidths = tableWidths(attrs, blockStyles)
    return {
      ...(typeof attrs.columns === 'number' && { columns: attrs.columns }), ...(colWidths && { colWidths }), ...(indent && { indent }),
      ...(attrs.headerRow === true && { headerRow: true }), ...(attrs.headerColumn === true && { headerColumn: true }),
    }
  }
  if (type === 'list') {
    const numbering = listNumbering(attrs, blockStyles)
    return {
      ...(indent && { indent }), ...(typeof attrs.ordered === 'boolean' && { ordered: attrs.ordered }),
      ...(!numbering && attrs.task === true && { task: true }),
      ...(numbering && (numbering.start !== 1 || attrs.start === 1) && { start: numbering.start }),
      ...(numbering?.numberingStyle && { numberingStyle: numbering.numberingStyle }),
    }
  }
  if (!text && type !== 'list-item') return {}
  const align = blockAlignment(attrs.align)
  return {
    ...(align && { align }), ...(indent && { indent }),
    ...(type === 'heading' && typeof attrs.level === 'number' && { level: attrs.level }),
    ...((type === 'paragraph' || type === 'list-item') && blockUnderline(attrs, blockStyles) && { blockUnderline: true }),
    ...(type === 'list-item' && typeof attrs.taskChecked === 'boolean' && { taskChecked: attrs.taskChecked }),
  }
}

export function portableBlockAttrs(type: string, attrs: JsonObject, display: BlockDisplay = {}) {
  const visible = displayAttrs(type, attrs, display)
  if (!equalJson(visible, attrs)) return visible
}

export const portableContent = Symbol('portableContent')
type Child = ClipboardChild & { [portableContent]?: JsonObject | string }
type Groups = [number, Child[]][]

interface Fragment {
  version: number
  lines: readonly (readonly Run[])[]
  listChildren?: Groups
  table?: { children?: Groups }
}

export function encodeClipboard<T extends Fragment | Child[]>(source: T, session?: ClipboardSession,
  document?: Document, styles?: BrowserTextStyles): string {
  let changed = false
  let count = 0
  const mark = (value: Mark) => {
    const visible = portableMark(value, document, styles)
    if (!equalJson(visible, value)) changed = true
    return visible
  }
  const line = (runs: readonly Run[]) => runs.map(run => {
    const marks = run.marks?.map(mark).filter(value => value !== undefined)
    if ('text' in run) return marks?.length ? { text: run.text, marks } : { text: run.text }
    changed = true
    const { atomType, attrs } = run
    const display = atomType === 'formula' && validInlineLatex(attrs.latex) ? inlineFormulaAttrs(attrs.latex)
      : typeof attrs.label === 'string' ? { label: attrs.label } : {}
    return { atomId: 'copy-' + ++count, atomType, attrs: display, marks }
  })
  const children = (items: Child[]) => items.map(item => {
    const visible = item[portableContent]
    if (visible !== undefined) changed = true
    if (typeof visible === 'string') {
      return { parent: item.parent, type: 'paragraph', attrs: {}, texts: { body: visible ? [{ text: visible }] : [] } }
    }
    const texts = Object.fromEntries(Object.entries(item.texts).map(([slot, runs]) => [slot, line(runs)]))
    return { parent: item.parent, type: item.type, attrs: visible ?? item.attrs, texts }
  })
  const groups = (items: Groups) => items.map(([index, items]) => [index, children(items)])
  const output = Array.isArray(source) ? children(source) : {
    ...source, lines: source.lines.map(line),
    ...(source.listChildren && { listChildren: groups(source.listChildren) }),
    ...(source.table?.children && { table: { ...source.table, children: groups(source.table.children) } }),
  }
  if (!changed || !session) return JSON.stringify(output)
  // 一次复制只签发一个与文档无关的随机值。同名内容和历史副本不能互相恢复身份。
  const local = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  Object.assign(Array.isArray(output) ? output[0] : output, { local })
  const portable = JSON.stringify(output)
  session.remember(portable, JSON.stringify(source))
  return portable
}
