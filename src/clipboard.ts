import type { Mark, RichTextSlice, Run } from './core/index.ts'
import { utf8Length } from './derived/diff-history.ts'
import { inlineFormulaAttrs, validInlineLatex } from './inline-formula.ts'

export const clipboardMime = 'application/x-drawma-fragment+json'
export const maxClipboardBytes = 2 * 1024 * 1024

export function displayText(run: Run): string {
  if ('text' in run) return run.text
  if (run.atomType === 'formula' && validInlineLatex(run.attrs.latex)) return inlineFormulaAttrs(run.attrs.latex).label
  return typeof run.attrs.label === 'string' ? run.attrs.label : '\ufffc'
}

export function plainText(runs: readonly Run[]) {
  return runs.map(displayText).join('')
}

export function plainLines(text: string): readonly (readonly Run[])[] {
  return text.toWellFormed().replace(/\r\n?/g, '\n').split('\n').map((line) => line ? [{ text: line }] : [])
}

function isMark(value: unknown): value is Mark {
  return !!value && typeof value === 'object' && 'type' in value && typeof value.type === 'string' &&
    (!('attrs' in value) || (!!value.attrs && typeof value.attrs === 'object' && !Array.isArray(value.attrs)))
}

export function isClipboardRun(value: unknown): value is Run {
  if (!value || typeof value !== 'object' ||
      ('marks' in value && !(Array.isArray(value.marks) && value.marks.every(isMark)))) return false
  if ('text' in value) return typeof value.text === 'string' && value.text.isWellFormed()
  return 'atomId' in value && typeof value.atomId === 'string' && 'atomType' in value && typeof value.atomType === 'string' &&
    'attrs' in value && !!value.attrs && typeof value.attrs === 'object' && !Array.isArray(value.attrs)
}

export function withinClipboardLimit(value: string): boolean {
  return typeof value === 'string' && value.length <= maxClipboardBytes && utf8Length(value) <= maxClipboardBytes
}

export function checkedClipboardText(value: string): string {
  if (!withinClipboardLimit(value)) throw new Error('Clipboard text exceeds the editor paste limit')
  return value
}

/** 只验证 v1 封套和行结构。表格、列表、标记和原子仍需按宿主与目标槽的规则适配。 */
export interface ClipboardFragmentV1 {
  readonly version: 1
  readonly lines: Run[][]
  readonly table?: unknown
  readonly numbering?: unknown
  readonly blockRows?: unknown
  readonly listRows?: unknown
  readonly listChildren?: unknown
}

function isFragment(value: unknown): value is ClipboardFragmentV1 {
  return !!value && typeof value === 'object' && 'version' in value && value.version === 1 &&
    'lines' in value && Array.isArray(value.lines) &&
    value.lines.every((line: unknown) => Array.isArray(line) && line.every(isClipboardRun))
}

function decodeFragment(source: string): ClipboardFragmentV1 | undefined {
  if (!source || !withinClipboardLimit(source)) return
  try {
    const fragment: unknown = JSON.parse(source)
    if (isFragment(fragment)) return fragment
  } catch {
    // 无效或非本包的片段交还宿主，允许浏览器继续尝试 HTML 或纯文本。
  }
}

/** 只编码可见纯文本。富文本输出需由持有选区和隐私策略的浏览器会话处理。 */
export const ClipboardCodec = Object.freeze({
  mime: clipboardMime,
  maxBytes: maxClipboardBytes,
  withinLimit: withinClipboardLimit,
  encodeText(lines: readonly RichTextSlice[]): string {
    return checkedClipboardText(lines.map(plainText).join('\n'))
  },
  decodeText(text: string): readonly RichTextSlice[] {
    return plainLines(checkedClipboardText(text))
  },
  decodeFragment,
})
