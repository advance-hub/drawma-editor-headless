import type { JsonObject } from '../core/index.ts'
import { blockIndent, indentLevel } from '../block-indent.ts'
import { styleValue, type BlockStyleAdapter } from '../block-style.ts'
import { blockLanguage, codeLanguage } from './code-language.ts'

export type CodeThemeReader = (value: unknown) => string | undefined

/** 宿主须校验外部数据，仅返回代码块可公开交换的展示字段。 */
export interface CodeFieldAdapter {
  readonly fields: (source: Record<string, unknown>) => JsonObject
  readonly fromHtml: (attr: (name: string) => string | null | undefined) => JsonObject
  readonly toHtml: (source: Record<string, unknown>, set: (name: string, value: string) => void) => void
}

function commonFields(source: Record<string, unknown>, readTheme?: CodeThemeReader) {
  const language = codeLanguage(source.language)
  const indent = indentLevel(source.indent)
  const codeTheme = readTheme?.(source.codeTheme)
  const { caption } = source
  return {
    ...(language && { language }),
    ...(indent && { indent }),
    ...(codeTheme && { codeTheme }),
    ...(typeof caption === 'string' && caption && caption.isWellFormed() && !caption.includes('\0') && { caption }),
    ...(source.collapsed === true && { collapsed: true }),
  }
}

export type CodeSettings = ReturnType<typeof commonFields>

/** 片段只读取直接交换字段，不从外部输入推导文档属性。 */
export function codeFields(source: Record<string, unknown>, readTheme?: CodeThemeReader, extra?: CodeFieldAdapter) {
  return { ...extra?.fields(source), ...commonFields(source, readTheme) }
}

export function codeSettings(attrs: JsonObject, readTheme?: CodeThemeReader, extra?: CodeFieldAdapter,
  styles?: BlockStyleAdapter) {
  const fields = commonFields({
    language: blockLanguage(attrs, styles), indent: blockIndent(attrs, styles),
    caption: styleValue(attrs, 'caption', styles), codeTheme: styleValue(attrs, 'codeTheme', styles),
    collapsed: styleValue(attrs, 'collapsed', styles),
  }, readTheme)
  return { ...extra?.fields(attrs), ...fields }
}

export function htmlCodeSettings(attr: (name: string) => string | null | undefined, readTheme?: CodeThemeReader,
  extra?: CodeFieldAdapter) {
  const fields = commonFields({
    caption: attr('data-drawma-code-caption'), codeTheme: readTheme && attr('data-drawma-code-theme'),
    collapsed: attr('data-drawma-code-collapsed') === 'true',
  }, readTheme)
  return { ...extra?.fromHtml(attr), ...fields }
}
