import { safeFontFamily } from './font-family.ts'
import type { DocumentReader, Mark, RichTextSlice } from '../core/index.ts'

export type FontType = 'fontSize' | 'fontFamily'

export function documentFont(engine: DocumentReader): string | undefined {
  return safeFontFamily(engine.getAttr(engine.rootId, 'documentFontFamily'))
}

export function documentFontScope(engine: DocumentReader): string | undefined {
  const value = engine.getAttr(engine.rootId, 'documentFontScope')
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined
}

export function activeFont(mark: Mark, scope: string | undefined): boolean {
  return mark.type === 'fontFamily' && mark.attrs?.scope === scope
}

export function visibleMarks(marks: readonly Mark[], scope: string | undefined): readonly Mark[] {
  const hidden = marks.find(mark => mark.type === 'fontFamily' && !activeFont(mark, scope))
  return hidden ? marks.filter(mark => mark !== hidden) : marks
}

/** 片段脱离源文档后无法继承根属性，复制与导出时补全实际字体。 */
export function portableRuns(engine: DocumentReader, id: string, slot: string, runs: RichTextSlice, family?: string): RichTextSlice {
  if (!runs.length) return runs
  const scope = documentFontScope(engine)
  // 并发端写入局部样式后，另一端可能撤销首次全文换字，此时根标识已消失。
  if (!family && !scope && !runs.some(run => run.marks?.some(mark =>
    mark.type === 'fontFamily' && mark.attrs?.scope !== undefined))) return runs
  const definition = engine.schema.slot(engine.getBlock(id)!.type, slot)
  if (!definition?.marks?.includes('fontFamily')) return runs
  const font = family && { type: 'fontFamily', attrs: { value: family } }
  return runs.map(run => {
    if (!('text' in run) && !definition.atomMarks?.includes('fontFamily')) return run
    const local = run.marks?.find(mark => mark.type === 'fontFamily')
    const effective = local && activeFont(local, scope) ? fontMark('fontFamily', local.attrs?.value) : font
    if (!local && !effective) return run
    const { marks, ...content } = run
    const next = marks?.filter(mark => mark !== local) ?? []
    if (effective) next.push(effective)
    return next.length ? { ...content, marks: next } : content
  })
}

export function fontMark(type: FontType, raw: unknown, scope?: string): Mark | undefined {
  if (type === 'fontFamily') {
    const value = safeFontFamily(raw)
    if (value) return { type, attrs: scope ? { value, scope } : { value } }
  } else if (type === 'fontSize' && typeof raw === 'number' && raw >= 1 && raw <= 512) {
    return { type, attrs: { value: raw } }
  }
}

/** 仅解析绝对单位，不依赖粘贴目标的字号或页面缩放。 */
export function htmlFonts(size?: string, family?: string | null, verticalAlign?: string): Mark[] {
  const match = size && /^(\d+(?:\.\d+)?|\.\d+)(px|pt)$/i.exec(size.trim())
  const marks: Mark[] = []
  const pixels = match && Number(match[1]) * (match[2].toLowerCase() === 'pt' ? 4 / 3 : 1)
  const sizeMark = fontMark('fontSize', pixels)
  const familyMark = fontMark('fontFamily', family)
  if (sizeMark) marks.push(sizeMark)
  if (familyMark) marks.push(familyMark)
  const align = verticalAlign?.trim().toLowerCase()
  if (align === 'super' || align === 'sub') marks.push({ type: align + 'script' })
  return marks
}

export function fontStyle(mark: Mark): string | undefined {
  const value = mark.attrs?.value
  if (mark.type === 'fontFamily') return safeFontFamily(value)
  if (mark.type === 'fontSize' && fontMark('fontSize', value)) return value + 'px'
}
