import type { JsonObject } from './core/index.ts'
import { styleValue, type BlockStyleAdapter } from './block-style.ts'

export const minColumnWidth = 48
export const defaultColumnWidth = 120

export function columnWidth(value: number): number {
  return Math.max(minColumnWidth, Math.min(32768, Math.round(value)))
}

export function htmlTableWidths(columns: number, values: (string | undefined | null)[]): number[] | undefined {
  if (values.length !== columns || !columns) return
  const widths = values.map(value => value && /^\d{1,5}$/.test(value) ? Number(value) : 0)
  return widths.every(width => width > 0) ? tableWidths({ columns, colWidths: widths }) : undefined
}

/** 列宽数量必须与当前表格一致，避免增删列后错配。 */
export function tableWidths(attrs: JsonObject, styles?: BlockStyleAdapter): number[] | undefined {
  const widths = styleValue(attrs, 'colWidths', styles)
  if (!Array.isArray(widths) || widths.length !== attrs.columns) return
  return widths.map(value => typeof value === 'number' && Number.isFinite(value) && value >= minColumnWidth
    ? columnWidth(value) : defaultColumnWidth)
}
