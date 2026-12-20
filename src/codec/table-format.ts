import { clipboardColor, safeColor } from './html-color.ts'
import { styleValue, type BlockStyleAdapter } from '../block-style.ts'
import type { BlockRecord, DocumentReader, JsonObject } from '../core/index.ts'

export type HeaderScope = 'row' | 'col'

/** 第一列被跨行格覆盖时，下一行实际存储的第一格不在首列。 */
export function tableHeaders(engine: DocumentReader, table: BlockRecord, windowRows?: readonly { id: string; rank: number }[]): ReadonlyMap<string, HeaderScope> | undefined {
  const { headerRow, headerColumn } = table.attrs
  if (headerRow !== true && headerColumn !== true) return
  const headers = new Map<string, HeaderScope>()
  // 虚拟表格不含跨行格，只需读取当前窗口及固定选区里的行。
  if (headerColumn === true && windowRows) {
    for (const row of windowRows) {
      const first = engine.getChildAt(row.id, 0)
      if (first) headers.set(first, 'row')
    }
  } else if (headerColumn === true) {
    const count = engine.getChildCount(table.id)
    for (let y = 0; y < count;) {
      const row = engine.getChildAt(table.id, y)!
      const first = engine.getChildAt(row, 0)
      if (!first) { y++; continue }
      headers.set(first, 'row')
      const span = engine.getBlock(first)?.attrs.rowSpan
      y += typeof span === 'number' && span > 1 ? span : 1
    }
  }
  const firstRow = windowRows ? windowRows.find(row => row.rank === 0)?.id : engine.getChildAt(table.id, 0)
  if (headerRow === true && firstRow) {
    for (const id of engine.iterateChildren(firstRow)) headers.set(id, 'col')
  }
  return headers
}

/** 文件、剪贴板和迁移只接受相同的单元格属性，不转发外部样式或块标识。 */
export function cellFormat(value: unknown, scope?: HeaderScope, styles?: BlockStyleAdapter, document?: Document) {
  const attrs = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const align = 'align' in attrs && attrs.align
  const verticalAlign = 'verticalAlign' in attrs && attrs.verticalAlign
  const background = 'background' in attrs && attrs.background
  const header = !!scope || styleValue(attrs as JsonObject, 'header', styles) === true
  const rowHeader = scope ? scope === 'row' : header && 'headerScope' in attrs && attrs.headerScope === 'row'
  const validColor = document ? clipboardColor : safeColor
  return {
    ...(header && { header: true, ...(rowHeader && { headerScope: 'row' }) }),
    ...(typeof align === 'string' && ['left', 'center', 'right', 'justify'].includes(align) && { align }),
    ...(typeof verticalAlign === 'string' && ['top', 'middle', 'bottom'].includes(verticalAlign) && { verticalAlign }),
    ...(validColor(background, document) && { background }),
  }
}

export type CellFormat = ReturnType<typeof cellFormat>

/** 填入已有网格只交换外观。来源的表头归属不能改变目标的表格结构。 */
export function cellAppearance({ align, verticalAlign, background }: CellFormat) {
  if (align || verticalAlign || background) {
    return { ...(align && { align }), ...(verticalAlign && { verticalAlign }), ...(background && { background }) }
  }
}

export function htmlCellFormat(header: boolean, attr: (name: string) => string | null | undefined) {
  let align = attr('align')?.trim().toLowerCase()
  let verticalAlign = attr('valign')?.trim().toLowerCase()
  let background = attr('bgcolor')?.trim()
  for (const declaration of attr('style')?.split(';') ?? []) {
    const split = declaration.indexOf(':')
    if (split < 0) continue
    const key = declaration.slice(0, split).trim().toLowerCase()
    const value = declaration.slice(split + 1).trim()
    if (key === 'text-align') align = value.toLowerCase()
    if (key === 'vertical-align') verticalAlign = value.toLowerCase()
    if (key === 'background-color') background = value
  }
  return cellFormat({ header, headerScope: attr('scope')?.trim().toLowerCase(), align, verticalAlign, background })
}

export function cellStyle(format: CellFormat): string {
  return [
    format.align && 'text-align: ' + format.align,
    format.verticalAlign && 'vertical-align: ' + format.verticalAlign,
    format.background && 'background-color: ' + format.background,
  ].filter(Boolean).join('; ')
}
