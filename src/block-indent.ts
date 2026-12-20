import type { BlockRecord, JsonObject } from './core/index.ts'
import { styleValue, type BlockStyleAdapter } from './block-style.ts'

export const maxBlockIndent = 10
export const indentStep = 24

export function supportsIndent(type: string): boolean {
  return type === 'paragraph' || type === 'heading' || type === 'quote'
}

// 子项的层级由父容器控制。只为预览已知的正文类型启用块级位置。
const layoutBlocks = new Set([
  'code', 'list', 'table',
])

export function supportsBlockIndent(type: string): boolean {
  return supportsIndent(type) || layoutBlocks.has(type)
}

export function withoutBlockIndent(block: BlockRecord): BlockRecord {
  if (!Object.hasOwn(block.attrs, 'indent')) return block
  const { indent, ...attrs } = block.attrs
  return { ...block, attrs }
}

export function indentLevel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(maxBlockIndent, Math.floor(value))) : 0
}

export function blockIndent(attrs: JsonObject, styles?: BlockStyleAdapter): number {
  return indentLevel(styleValue(attrs, 'indent', styles))
}

export function indentPadding(level: number): string {
  return level ? `min(${level * indentStep}px, 50%)` : ''
}

/** 仅还原整数级逻辑缩进，不将任意 CSS 表达式带入文档。 */
export function htmlIndent(value: string | null | undefined, style: string | null | undefined): number {
  if (value && /^(?:[1-9]|10)$/.test(value)) return Number(value)
  let level = 0
  for (const declaration of style?.split(';') ?? []) {
    const match = /^\s*padding-inline-start\s*:\s*(?:(\d{1,3})px|min\(\s*(\d{1,3})px\s*,\s*50%\s*\))\s*$/i.exec(declaration)
    if (!match) continue
    const n = Number(match[1] ?? match[2]) / indentStep
    level = Number.isInteger(n) && n <= maxBlockIndent ? n : 0
  }
  return level
}
