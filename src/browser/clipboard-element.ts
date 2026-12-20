import type { BrowserTextStyles } from './runtime-configuration.ts'
import type { BlockRecord, BlockStyleAdapter } from '../core/index.ts'
import { blockIndent, indentPadding, supportsBlockIndent, supportsIndent } from '../block-indent.ts'
import { blockUnderline } from '../block-underline.ts'
import { cellFormat, cellStyle, type HeaderScope } from '../codec/table-format.ts'
import { tableWidths } from '../table-widths.ts'
import { blockAlignment } from './block-fragment.ts'

// 只生成允许交换的标记。不能克隆编辑视图或将原始属性直接写入 HTML。
export function clipboardElement(document: Document, block: BlockRecord, scope?: HeaderScope, styles?: BrowserTextStyles,
  blockStyles?: BlockStyleAdapter, quoteContainer = false) {
  const { type, attrs } = block
  const level = attrs.level
  const cell = type === 'table-cell' && cellFormat(attrs, scope, blockStyles, document)
  const tag = quoteContainer || type === 'quote' ? 'blockquote' : type === 'paragraph' ? 'p' :
    type === 'heading' && typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6 ? 'h' + level :
    type === 'table' ? 'table' : type === 'table-row' ? 'tr' : cell ? (cell.header ? 'th' : 'td') :
    type === 'list' ? (attrs.ordered ? 'ol' : 'ul') :
    type === 'list-item' ? 'li' : type === 'code' ? 'pre' : 'div'
  const element = document.createElement(tag)
  if (tag === 'table') {
    const widths = tableWidths(attrs, blockStyles)
    if (widths) {
      const group = element.appendChild(document.createElement('colgroup'))
      for (const width of widths) group.appendChild(document.createElement('col')).setAttribute('width', String(width))
    }
  }
  if (cell) {
    element.style.cssText = cellStyle(cell)
    if (cell.header) element.setAttribute('scope', cell.headerScope ?? 'col')
    if (typeof attrs.colSpan === 'number') element.setAttribute('colspan', String(attrs.colSpan))
    if (typeof attrs.rowSpan === 'number') element.setAttribute('rowspan', String(attrs.rowSpan))
  }
  const align = (supportsIndent(type) || quoteContainer || type === 'list-item') && blockAlignment(attrs.align)
  if (align) element.style.textAlign = align
  clipboardIndent(element, block, quoteContainer ? () => true : supportsBlockIndent, blockStyles)
  if ((tag === 'p' || tag === 'li') && blockUnderline(attrs, blockStyles)) {
    element.dataset.blockUnderline = 'true'
    if (styles?.underlineBorder) element.style.borderBottom = styles.underlineBorder
  }
  return element
}

export function clipboardIndent(element: HTMLElement, { type, attrs }: BlockRecord, supports = supportsBlockIndent,
  styles?: BlockStyleAdapter) {
  const indent = supports(type) && blockIndent(attrs, styles)
  if (!indent) return
  element.dataset.drawmaIndent = String(indent)
  element.dir = 'auto'
  element.style.paddingInlineStart = indentPadding(indent)
}
