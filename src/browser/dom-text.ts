import { activeFont, fontStyle } from '../codec/font.ts'
import { dottedColor, safeColor } from '../codec/html-color.ts'
import type { ProjectionStyles } from './runtime-configuration.ts'
import { isSafeLink, type Mark, type Run, type TextBuffer, type TextDelta } from '../core/index.ts'
import { validInlineLatex } from '../inline-formula.ts'
import {
  hasPartIndex, objectReplacement, placeholder, revisePart, setParts,
  type DomRun, type PartIndexing, type SlotView,
} from './dom-slot.ts'

// 保留宿主和密集投影测试使用的模块入口。
export { inlineAtomAt, nativeText, objectReplacement, pointFromDom, pointToDom, type SlotView } from './dom-slot.ts'

export function safeLink(document: Document, value: unknown): string | undefined {
  if (!isSafeLink(value)) return undefined
  try {
    const url = new URL(value, document.baseURI)
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) return
    // 相对引用只借宿主地址校验协议。不能把当前路径、凭据或查询串补入可交换的链接。
    if (value.startsWith('/')) return new URL(value, url.origin).href
    return /^(?:https?:\/\/|mailto:|tel:)/i.test(value) ? url.href : value
  } catch {
    return undefined
  }
}

const fontElements = new WeakMap<HTMLElement, Mark>()

/** 原位切换全文字体，保留原生组合、文本节点和选区端点。 */
export function updateFontScope(slot: SlotView, scope: string | undefined): void {
  if (slot.fontScope === scope) return
  slot.fontScope = scope
  for (const element of slot.element.querySelectorAll<HTMLElement>('[data-drawma-mark="fontFamily"]')) {
    const mark = fontElements.get(element)
    if (mark) element.style.fontFamily = activeFont(mark, scope) ? fontStyle(mark) ?? '' : ''
  }
}

function wrapText(document: Document, run: Run, initial: Node, scope: string | undefined, clipboard: boolean, styles?: ProjectionStyles): Node {
  let node = initial
  const marks = run.marks ?? []
  for (const mark of marks) {
    const tag = mark.type === 'bold' ? 'strong'
      : mark.type === 'italic' ? 'em'
      : mark.type === 'underline' ? 'u'
      : mark.type === 'strike' ? 's'
      : mark.type === 'superscript' ? 'sup'
      : mark.type === 'subscript' ? 'sub'
      : mark.type === 'code' ? 'code'
      : mark.type === 'link' ? 'a' : 'span'
    const element = document.createElement(tag)
    element.dataset.drawmaMark = mark.type
    if (tag === 'a') {
      const href = safeLink(document, mark.attrs?.href)
      if (href) element.setAttribute('href', href)
    }
    if (mark.type === 'fontFamily') fontElements.set(element, mark)
    if (mark.type === 'fontSize' || mark.type === 'fontFamily' && activeFont(mark, scope)) {
      const value = fontStyle(mark)
      if (value) element.style[mark.type] = value
    }
    const color = mark.attrs?.value ?? mark.attrs?.color
    if (mark.type === 'dottedUnderline' && dottedColor(color)) element.dataset.dottedUnderline = color
    if (!styles?.apply?.(element, mark, marks, clipboard) && typeof color === 'string' && (!clipboard || safeColor(color))) {
      if (mark.type === 'color') element.style.color = color
      if (mark.type === 'highlight') element.style.backgroundColor = color
    }
    element.append(node)
    node = element
  }
  return node
}

export function renderRun(document: Document, run: Run, styles?: ProjectionStyles): Node {
  // 剪贴板 HTML 只保留源码，避免外部应用把 MathML 和 annotation 拼成两份文本。
  return createPart(document, run, undefined, styles, true).element
}

export function runKey(run: Run): string {
  return 'text' in run ? JSON.stringify(run.marks ?? []) : JSON.stringify(run)
}

function createPart(document: Document, run: Run, scope?: string, styles?: ProjectionStyles, clipboard = false): DomRun {
  const key = runKey(run)
  if ('text' in run) {
    const node = document.createTextNode(run.text)
    return { element: wrapText(document, run, node, scope, clipboard, styles), textNode: node, length: run.text.length, key }
  }
  const element = document.createElement('span')
  element.setAttribute('contenteditable', 'false')
  if (!clipboard) element.dataset.drawmaAtom = run.atomId
  element.dataset.drawmaAtomType = run.atomType
  element.setAttribute('aria-label', run.atomType)
  element.textContent = typeof run.attrs.label === 'string' ? run.attrs.label : objectReplacement
  if (run.atomType === 'formula') {
    const latex = validInlineLatex(run.attrs.latex) ? run.attrs.latex : undefined
    const label = latex ? '$' + latex + '$' : element.textContent
    element.textContent = label
    element.setAttribute('aria-label', '行内公式：' + (latex ?? label))
    if (!clipboard) {
      element.tabIndex = 0
      element.setAttribute('role', 'button')
      if (latex) {
        try { styles?.renderInlineFormula?.(element, latex) }
        catch { element.textContent = label }
      }
    }
  }
  if (!clipboard) styles?.decorateAtom?.(element, run)
  return { element: wrapText(document, run, element, scope, clipboard, styles), length: 1, key }
}

function sameRun(part: DomRun, run: Run): boolean {
  return part.key === runKey(run) && part.textNode?.data === ('text' in run ? run.text : undefined)
}

function updatePart(part: DomRun | undefined, document: Document, run: Run, scope?: string, styles?: ProjectionStyles): DomRun {
  if (!part || part.key !== runKey(run)) return createPart(document, run, scope, styles)
  if (!('text' in run) || !part.textNode) return part

  const previous = part.textNode.data
  if (previous === run.text) return part
  let prefix = 0
  while (prefix < previous.length && prefix < run.text.length && previous[prefix] === run.text[prefix]) prefix++
  let suffix = 0
  while (
    suffix < previous.length - prefix && suffix < run.text.length - prefix &&
    previous[previous.length - suffix - 1] === run.text[run.text.length - suffix - 1]
  ) suffix++
  part.textNode.replaceData(prefix, previous.length - prefix - suffix, run.text.slice(prefix, run.text.length - suffix))
  return { ...part, length: run.text.length }
}

export function reconcileParts(document: Document, old: readonly DomRun[], runs: readonly Run[], scope?: string, styles?: ProjectionStyles): DomRun[] {
  let prefix = 0
  while (prefix < old.length && prefix < runs.length && sameRun(old[prefix], runs[prefix])) prefix++
  let suffix = 0
  while (
    suffix < old.length - prefix && suffix < runs.length - prefix &&
    sameRun(old[old.length - 1 - suffix], runs[runs.length - 1 - suffix])
  ) suffix++
  const parts = old.slice(0, prefix)
  for (let i = prefix; i < runs.length - suffix; i++) {
    const previous = i < old.length - suffix ? old[i] : undefined
    parts.push(updatePart(previous, document, runs[i], scope, styles))
  }
  for (let index = old.length - suffix; index < old.length; index++) parts.push(old[index])
  return parts
}

export function syncTrailingPlaceholder(view: SlotView): void {
  const { element, parts } = view
  const tail = element.lastChild
  const lastText = parts.at(-1)?.textNode
  // 末尾换行或原子后需要可放置光标的空行。占位符不计入模型文本偏移。
  if (!lastText || (lastText.length > 0 && lastText.substringData(lastText.length - 1, 1) === '\n')) {
    if (!tail || !placeholder(tail)) {
      const line = element.ownerDocument.createElement('br')
      line.dataset.drawmaPlaceholder = ''
      element.append(line)
    } else if (parts.length) (tail as HTMLElement).removeAttribute('data-drawma-empty')
  } else if (tail && placeholder(tail)) tail.remove()
}

export interface TextUpdates {
  readonly indexing: PartIndexing
  patchRuns(view: SlotView, before: readonly Run[], after: readonly Run[]): boolean
  patchDelta(view: SlotView, before: TextBuffer | undefined, after: TextBuffer | undefined,
    delta: TextDelta, styles?: ProjectionStyles): 'single-part' | 'part-window' | undefined
}

export function patchSlot(view: SlotView, runs: readonly Run[], rebuild = false, cleanProjection?: TextBuffer,
  styles?: ProjectionStyles, updates?: TextUpdates): void {
  const { element } = view
  const document = element.ownerDocument
  if (!runs.length) {
    if (view.parts.length || !element.firstChild || rebuild) {
      const placeholder = document.createElement('br')
      placeholder.dataset.drawmaPlaceholder = ''
      placeholder.dataset.drawmaEmpty = ''
      element.replaceChildren(placeholder)
    }
    setParts(view, [])
    return
  }
  if (runs.length > 1 && !view.parts.length && !element.firstChild) {
    // 首次构建时槽中没有原生节点，可以先在片段内组装，再一次挂载。
    const fragment = document.createDocumentFragment()
    const parts: DomRun[] = []
    for (const run of runs) {
      const part = createPart(document, run, view.fontScope, styles)
      parts.push(part)
      fragment.append(part.element)
    }
    element.replaceChildren(fragment)
    setParts(view, parts, updates?.indexing)
    syncTrailingPlaceholder(view)
    return
  }
  if (!rebuild && cleanProjection && view.projected === cleanProjection && hasPartIndex(view) &&
      updates?.patchRuns(view, cleanProjection.toRuns(), runs)) {
    syncTrailingPlaceholder(view)
    return
  }
  const parts = reconcileParts(document, rebuild ? [] : view.parts, runs, view.fontScope, styles)
  const keep = new Set(parts.map((part) => part.element))
  if (element.lastChild && placeholder(element.lastChild)) keep.add(element.lastChild)
  // 未改变的首尾节点留在原位，浏览器可继续使用现有的 Range 和 IME 节点。
  for (const child of [...element.childNodes]) if (!keep.has(child)) child.remove()
  let target = element.firstChild
  for (const part of parts) {
    if (part.element !== target) element.insertBefore(part.element, target)
    target = part.element.nextSibling
  }
  setParts(view, parts, updates?.indexing)
  syncTrailingPlaceholder(view)
}

/** 原生组词已经写入最终文字。只有整槽内容、样式和既有节点都一致才可跳过回写。 */
export function adoptComposedText(view: SlotView, after: TextBuffer): boolean {
  const [part] = view.parts
  if (view.parts.length !== 1 || !part.textNode || part.element.parentNode !== view.element ||
      !part.element.contains(part.textNode) || part.textNode.length !== after.length || !after.length) return false
  const run = after.iterateRuns().next().value
  if (!run || !('text' in run) || run.text !== part.textNode.data || runKey(run) !== part.key) return false
  revisePart(view, 0, { ...part, length: after.length })
  view.projected = after
  syncTrailingPlaceholder(view)
  return true
}
