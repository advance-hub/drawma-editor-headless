import type { DeltaAttributes, DocumentReader, Mark, Operation, Run, TextBuffer, TextDelta } from '../core/index.ts'
import { equalJson } from '../core/json.ts'
import { fontFamiliesEqual, safeFontFamily } from '../codec/font-family.ts'
import { activeFont, documentFont, documentFontScope, visibleMarks } from '../codec/font.ts'
import { blockUnderline, underlinePatch } from '../block-underline.ts'
import { blockIndent, maxBlockIndent, supportsBlockIndent, supportsIndent } from '../block-indent.ts'
import { resetStyles } from '../block-style.ts'
import { documentTextSlots, orderedSelection, samePoint, selectedBlockIds, selectedRanges, selectedTextSpans, type LogicalSelection } from './text-traversal.ts'
import { tableFormatOperations, type TableCellFormat } from './table-editing.ts'

export type BlockFormat =
  | { readonly type: 'blockUnderline' }
  | { readonly type: 'indent'; readonly step: -1 | 1 }
  | TableCellFormat
  | { readonly type: 'paragraph' | 'quote' }
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6 }
  | { readonly type: 'align'; readonly align: 'left' | 'center' | 'right' | 'justify' }

function rootRank(engine: DocumentReader, id: string): number | undefined {
  let parent = engine.getParent(id)
  while (parent && parent !== engine.rootId) {
    id = parent
    parent = engine.getParent(id)
  }
  return parent === undefined ? undefined : engine.getChildRank(parent, id)
}

function toggleBlockUnderline(engine: DocumentReader, selections: readonly LogicalSelection[]): Operation[] | undefined {
  const targets = new Set<string>()
  let enable = false
  for (const selection of selections) {
    const [start, end] = orderedSelection(engine, selection)
    for (const id of selectedBlockIds(engine, start, end)) {
      const block = engine.getBlock(id)
      if (block?.type !== 'paragraph' && block?.type !== 'list-item') continue
      targets.add(id)
      if (!blockUnderline(block.attrs, engine.blockStyles)) enable = true
    }
  }
  if (!targets.size) return
  const operations: Operation[] = []
  for (const id of targets) {
    const attrs = engine.getBlock(id)!.attrs
    if (blockUnderline(attrs, engine.blockStyles) === enable) continue
    if (operations.length >= engine.limits.maxOperations) throw new Error('段落过多，请缩小选区。')
    operations.push({ kind: 'block.setAttrs', id, patch: underlinePatch(attrs, enable, engine.blockStyles) })
  }
  return operations
}

/** 段落底线可单独选中嵌套列表项，缩进与块类型仍按顶层顺序处理。 */
export function blockFormatOperations(engine: DocumentReader, selections: readonly LogicalSelection[],
  format: BlockFormat, canRetype: (type: 'heading' | 'quote') => boolean): Operation[] | undefined {
  if (format.type === 'blockUnderline') return toggleBlockUnderline(engine, selections)
  if (format.type === 'table-cell') return tableFormatOperations(engine, selections, format)
  if (format.type === 'indent' && format.step !== 1 && format.step !== -1) return
  if (format.type === 'align' && selections.every(({ anchor, focus }) =>
    engine.getBlock(anchor.blockId)?.type === 'table-cell' && engine.getBlock(focus.blockId)?.type === 'table-cell')) {
    return tableFormatOperations(engine, selections, { type: 'table-cell', align: format.align })
  }
  const ids = new Set<string>()
  for (const selection of selections) {
    const [start, end] = orderedSelection(engine, selection)
    if (format.type === 'indent' && (engine.getParent(start.blockId) !== engine.rootId ||
        engine.getParent(end.blockId) !== engine.rootId)) return
    const first = rootRank(engine, start.blockId)
    const last = rootRank(engine, end.blockId)
    if (first === undefined || last === undefined) return
    const count = last - first + (first !== last && !end.offset ? 0 : 1)
    for (const id of engine.iterateChildren(engine.rootId, first, count)) ids.add(id)
  }
  return formatTargetBlocks(engine, ids, format, canRetype)
}

export function indentOperation(engine: DocumentReader, id: string, step: -1 | 1, canIndent = supportsBlockIndent): Operation | undefined {
  const block = engine.getBlock(id)
  if (!block || (!canIndent(block.type) && !engine.schema.get(block.type)?.quoteContainer)) return
  const indent = blockIndent(block.attrs, engine.blockStyles) + step
  if (indent < 0 || indent > maxBlockIndent) return
  const patch = indent ? { set: { indent } } : resetStyles(block.attrs, ['indent'], engine.blockStyles)
  return { kind: 'block.setAttrs', id, patch }
}

/** 工具栏按选区定位顶层块，手柄直接指定所在容器的块。两者共用格式规则。 */
export function formatTargetBlocks(engine: DocumentReader, ids: Iterable<string>,
  format: Exclude<BlockFormat, TableCellFormat | { type: 'blockUnderline' }>,
  canRetype: (type: 'heading' | 'quote') => boolean): Operation[] | undefined {
  const ops: Operation[] = []
  let applicable = false
  for (const id of ids) {
    const block = engine.getBlock(id)!
    const type = block.type
    if (format.type === 'indent') {
      if (!supportsIndent(type)) return
      const operation = indentOperation(engine, id, format.step)
      if (!operation) continue
      ops.push(operation)
      if (ops.length > engine.limits.maxOperations) throw new Error('缩进段落过多，请缩小选区。')
      applicable = true
      continue
    }
    if (type !== 'paragraph' && type !== 'heading' && type !== 'quote') continue
    applicable = true
    if (format.type === 'align') {
      if (block.attrs.align !== format.align) ops.push({ kind: 'block.setAttrs', id, patch: { set: { align: format.align } } })
      continue
    }
    const change = retypeTextBlock(engine, id, format, canRetype)
    if (!change) return
    ops.push(...change)
  }
  return applicable ? ops : undefined
}

// 单块命令以真实容器为准，避免操作嵌套段落时改写整个顶层块。
export function retypeTextBlock(engine: DocumentReader, id: string,
  format: Extract<BlockFormat, { type: 'paragraph' | 'quote' | 'heading' }>,
  canRetype: (type: 'heading' | 'quote') => boolean): Operation[] | undefined {
  return textBlockChange(engine, id, format, kind => kind !== 'code' && canRetype(kind))
}

export type TextBlockTarget = Extract<BlockFormat, { type: 'paragraph' | 'quote' | 'heading' }> | { type: 'code' }

/** 手柄可显式处理代码块，普通文字选区依然只处理正文、标题和引用。 */
export function textBlockChange(engine: DocumentReader, id: string, format: TextBlockTarget,
  canRetype: (type: 'heading' | 'quote' | 'code') => boolean): Operation[] | undefined {
  const block = engine.getBlock(id)
  const parent = engine.getParent(id)
  if (!block || !parent) return
  const type = block.type
  if (type !== 'paragraph' && type !== 'heading' && type !== 'quote' && type !== 'code') return
  const allowed = engine.schema.require(engine.getBlock(parent)!.type).children?.allowed
  if (allowed && !allowed.includes(format.type)) return
  const ops: Operation[] = []
  if (type === format.type) {
    if (format.type === 'heading' && block.attrs.level !== format.level) {
      ops.push({ kind: 'block.setAttrs', id, patch: { set: { level: format.level } } })
    }
    return ops
  }
  // 标题与引用没有直接转换协议。先回到正文，再在同一事务中应用目标类型。
  const attrs = { ...block.attrs }
  if (type !== 'paragraph') {
    if (!canRetype(type) || !engine.schema.canRetype(type, 'paragraph')) return
    if (type === 'heading') delete attrs.level
    ops.push({ kind: 'block.retype', id, expectedType: type, type: 'paragraph', attrs })
  }
  if (format.type !== 'paragraph') {
    if (!canRetype(format.type) || !engine.schema.canRetype('paragraph', format.type)) return
    ops.push({ kind: 'block.retype', id, expectedType: 'paragraph', type: format.type,
      attrs: format.type === 'heading' ? { ...attrs, level: format.level } : attrs })
  }
  return ops
}

/** 汇总可设置字体的正文，忽略空槽和内联原子。不同字体的首个分歧即可确定混合状态。 */
export function readDocumentFontFamily(engine: DocumentReader, defaultFamily = 'sans-serif'): string | undefined {
  const base = documentFont(engine) ?? defaultFamily
  const scope = documentFontScope(engine)
  let family: string | undefined
  const accept = (marks?: readonly Mark[]) => {
    const value = marks?.find(mark => activeFont(mark, scope))?.attrs?.value
    const next = typeof value === 'string' && value === family ? family : safeFontFamily(value) ?? base
    family ??= next
    return family === next || fontFamiliesEqual(family, next)
  }
  const visit = (block: string, slot: string, buffer: TextBuffer) => {
    if (!buffer.length || !engine.schema.slot(engine.getBlock(block)!.type, slot)?.marks?.includes('fontFamily')) return true
    if (buffer.uniformMarks) return accept(buffer.uniformMarks)
    for (const run of buffer.iterateRuns()) {
      if ('text' in run && run.text && !accept(run.marks)) return false
    }
    return true
  }
  if (engine.visitTextBuffers) {
    if (!engine.visitTextBuffers(visit)) return undefined
  } else for (const { blockId, slot } of documentTextSlots(engine)) {
    if (!visit(blockId, slot, engine.getText(blockId, slot)!)) return undefined
  }
  return family ?? base
}

export function documentFontOperations(engine: DocumentReader, value: string | null, budget = engine.limits.maxOperations): Operation[] | undefined {
  const family = safeFontFamily(value)
  if (value !== null && !family) return []
  const id = engine.rootId
  if (engine.getBlock(id)?.type !== 'page') return []
  const operations: Operation[] = []
  if (engine.getAttr(id, 'documentFontFamily') !== family) {
    const patch = family ? { set: { documentFontFamily: family } } : { unset: ['documentFontFamily'] }
    operations.push({ kind: 'block.setAttrs', id, patch })
  }
  const scope = documentFontScope(engine)
  const limit = Math.min(engine.limits.maxOperations, budget)
  // 按槽清除显式字体。超出限制则放弃整次操作，不能只更新部分段落。
  if (operations.length > limit) return
  for (const { blockId, slot } of documentTextSlots(engine)) {
    if (!engine.schema.slot(engine.getBlock(blockId)!.type, slot)?.marks?.includes('fontFamily')) continue
    const buffer = engine.getText(blockId, slot)!
    for (const run of buffer.iterateRuns()) {
      if (!run.marks?.some(mark => activeFont(mark, scope))) continue
      if (operations.length >= limit) return
      operations.push({ kind: 'text.delta', id: blockId, slot, delta: [{ retain: buffer.length, attributes: { fontFamily: null } }] })
      break
    }
  }
  return operations
}

// 清除外观时保留链接目标和扩展标记。
const styles = new Set(['bold', 'italic', 'underline', 'dottedUnderline', 'strike', 'code', 'color', 'highlight', 'defaultHighlight', 'fontSize', 'fontFamily', 'superscript', 'subscript'])

export function brushStyles(engine: DocumentReader, selection: LogicalSelection, caretMarks: readonly Mark[]) {
  if (samePoint(selection.anchor, selection.focus)) return caretMarks.filter(mark => styles.has(mark.type))
  for (const { runs } of selectedRanges(engine, selection)) {
    const source = runs.find(run => 'text' in run && run.text.length)
    if (source) return visibleMarks(source.marks ?? [], documentFontScope(engine)).filter(mark => styles.has(mark.type))
  }
}

function matches(marks: readonly Mark[], mark: Mark): boolean {
  return marks.some(item => item.type === mark.type && (!mark.attrs || equalJson(item.attrs, mark.attrs)))
}

function oppositeScript(type: string): string | undefined {
  return type === 'superscript' ? 'subscript' : type === 'subscript' ? 'superscript' : undefined
}

export function typingFormat(current: readonly Mark[], mark?: Mark, action: 'toggle' | 'set' | 'remove' = 'toggle'): readonly Mark[] {
  if (!mark) return current.filter(item => !styles.has(item.type))
  const opposite = action !== 'remove' && oppositeScript(mark.type)
  if (action === 'set' && matches(current, mark) && !current.some(item => item.type === opposite)) return current
  const others = current.filter(item => item.type !== mark.type && item.type !== opposite)
  if (action === 'remove') return others.length === current.length ? current : others
  return action === 'toggle' && matches(current, mark) ? others : [...others, mark]
}

/** 只写实际改变的标记。相邻片段即使底色或链接不同，也可以共用一次相同的格式操作。 */
export function formatSelection(engine: DocumentReader, selections: readonly LogicalSelection[], mark?: Mark,
  action: 'toggle' | 'set' | 'remove' = 'toggle', paint: readonly Mark[] = []): Operation[] {
  const scope = !mark || mark.type === 'fontFamily' ? documentFontScope(engine) : undefined
  const current = (run: Run) => scope && run.marks ? visibleMarks(run.marks, scope) : run.marks ?? []
  const ranges = selections.flatMap(selection => [...selectedRanges(engine, selection)]).map(range => {
    const definition = engine.schema.slot(engine.getBlock(range.id)!.type, range.slot)
    const allowed = (run: Run, item = mark) => !item || ('text' in run ? definition?.marks : definition?.atomMarks)?.includes(item.type)
    return { ...range, allowed }
  })
  const remove = action === 'remove' || (action === 'toggle' && mark && ranges.every(({ runs, allowed }) =>
    runs.every(run => !allowed(run) || matches(current(run), mark))))
  const change: DeltaAttributes | undefined = mark && { [mark.type]: remove ? null : mark.attrs ?? true }
  const opposite = mark && action !== 'remove' && oppositeScript(mark.type)
  const operations: Operation[] = []
  for (const { id, slot, from, runs, allowed } of ranges) {
    const delta: Array<TextDelta[number]> = []
    let skip = from
    for (const run of runs) {
      const length = 'text' in run ? run.text.length : 1
      if (!length) continue
      let attributes: DeltaAttributes | undefined
      if (mark) {
        if (allowed(run)) {
          if (matches(current(run), mark) === remove) attributes = change
          // 上下标切换合并为同一次保留操作，撤销直接恢复原样式。
          if (opposite && run.marks?.some(item => item.type === opposite)) attributes = { ...attributes, [opposite]: null }
        }
      } else {
        const keys = run.marks && current(run).filter(item => styles.has(item.type) && !paint.some(style => style.type === item.type))
        if (keys?.length) attributes = Object.fromEntries(keys.map(item => [item.type, null]))
        for (const style of paint) {
          if (allowed(run, style) && !matches(run.marks ?? [], style)) {
            attributes = { ...attributes, [style.type]: style.attrs ?? true }
          }
        }
      }
      if (!attributes) {
        skip += length
        continue
      }
      if (skip) delta.push({ retain: skip })
      skip = 0
      const last = delta.at(-1)
      if (last && 'retain' in last && equalJson(last.attributes, attributes)) {
        delta[delta.length - 1] = { retain: last.retain + length, attributes }
      } else delta.push({ retain: length, attributes })
    }
    if (delta.length) operations.push({ kind: 'text.delta', id, slot, delta })
  }
  return operations
}

function linkHref(marks?: readonly Mark[]): string | undefined {
  const href = marks?.find(mark => mark.type === 'link')?.attrs?.href
  return typeof href === 'string' ? href : undefined
}

/** 相同地址可被加粗、颜色、长文本分片拆开。在两个不同链接之间优先右侧。 */
export function linkTarget(engine: DocumentReader, selection: LogicalSelection) {
  const point = selection.focus
  if (!samePoint(selection.anchor, point)) {
    const urls = new Set<string | undefined>()
    for (const { text, from, to } of selectedTextSpans(engine, selection)) {
      if (from === to) continue
      const summary = text.uniformMarks ? undefined : text.readMarkSummary()
      // 摘要可能因标记种类过多而缺失，只有确定文字和原子都不含链接时才能跳过。
      const unlinked = summary?.textMarkTypes?.includes('link') === false &&
        (!summary.containsAtom || summary.atomMarkTypes?.includes('link') === false)
      if (text.uniformMarks || unlinked) {
        urls.add(linkHref(text.uniformMarks))
      } else {
        for (const run of text.iterateRuns(from, to)) {
          urls.add(linkHref(run.marks))
          if (urls.size > 1) break
        }
      }
      if (urls.size > 1) break
    }
    const href = urls.size === 1 ? urls.values().next().value : undefined
    urls.delete(undefined)
    return { selection, href, hasLink: urls.size > 0, insert: false }
  }
  const slot = engine.schema.slot(engine.getBlock(point.blockId)!.type, point.slot)
  if (!slot?.marks?.includes('link')) return
  const text = engine.getText(point.blockId, point.slot)!
  if (text.uniformMarks) {
    const href = linkHref(text.uniformMarks)
    if (!href) return { selection, href, hasLink: false, insert: true }
    return { selection: { anchor: { ...point, offset: 0 }, focus: { ...point, offset: text.length } }, href, hasLink: true, insert: false }
  }
  let start = point.offset
  let offset = point.offset
  let href: string | undefined
  for (const run of text.iterateRuns(point.offset)) {
    const next = linkHref(run.marks)
    if (!next || href && next !== href) break
    href = next
    offset += 'text' in run ? run.text.length : 1
  }
  for (const run of text.iterateRunsBefore(point.offset)) {
    const next = linkHref(run.marks)
    if (!next || href && next !== href) break
    href = next
    start -= 'text' in run ? run.text.length : 1
  }
  if (!href) return { selection, href, hasLink: false, insert: true }
  return { selection: { anchor: { ...point, offset: start }, focus: { ...point, offset } }, href, hasLink: true, insert: false }
}
