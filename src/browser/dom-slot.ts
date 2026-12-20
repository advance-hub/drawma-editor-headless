import type { Point, TextBuffer } from '../core/index.ts'

const textNode = 3
const elementNode = 1
export const objectReplacement = '\ufffc'

export interface DomRun {
  readonly element: Node
  readonly textNode?: Text
  readonly length: number
  readonly key: string
}

export interface SlotView {
  readonly blockId: string
  readonly name: string
  readonly element: HTMLElement
  parts: DomRun[]
  fontScope?: string
  projected?: TextBuffer
}

interface PartIndex {
  revise(rank: number, part: DomRun): void
  replace(rank: number, deleted: number, inserted: readonly DomRun[]): void
  before(rank: number): number
  startOf(node: Node): number | undefined
  locate(offset: number, forward: boolean): { index: number; local: number }
}

export interface PartIndexing {
  readonly minimum: number
  create(parts: readonly DomRun[]): PartIndex
}

const slotOffsets = new WeakMap<SlotView, PartIndex>()

/** 槽内片段和位置索引在同一处更新，跨过阈值时按新片段数建立或移除索引。 */
export function setParts(view: SlotView, parts: DomRun[], indexing?: PartIndexing): void {
  view.parts = parts
  if (indexing && parts.length >= indexing.minimum) slotOffsets.set(view, indexing.create(parts))
  else slotOffsets.delete(view)
}

export function revisePart(view: SlotView, index: number, part: DomRun): void {
  view.parts[index] = part
  slotOffsets.get(view)?.revise(index, part)
}

export function replaceParts(view: SlotView, first: number, removed: number, next: DomRun[], indexing: PartIndexing): void {
  const { parts } = view
  parts.splice(first, removed, ...next)
  const offsets = slotOffsets.get(view)
  if (offsets && parts.length >= indexing.minimum) offsets.replace(first, removed, next)
  else setParts(view, parts, indexing)
}

export function hasPartIndex(view: SlotView): boolean {
  return slotOffsets.has(view)
}

export function locatePart(view: SlotView, offset: number, forward: boolean): { index: number; local: number } {
  const offsets = slotOffsets.get(view)
  if (offsets) return offsets.locate(offset, forward)
  let index = 0
  for (; index < view.parts.length; index++) {
    const { length } = view.parts[index]
    if (offset < length || (offset === length && !forward)) break
    offset -= length
  }
  return { index, local: offset }
}

export function inlineAtomAt(view: SlotView, offset: number): Element | undefined {
  if (offset < 0) return
  const { index } = locatePart(view, offset, true)
  const part = view.parts[index]
  if (part && !part.textNode) return part.element as Element
}

function atom(node: Node): boolean {
  return node.nodeType === elementNode && (node as Element).hasAttribute('data-drawma-atom')
}

export function placeholder(node: Node): boolean {
  return node.nodeType === elementNode && (node as Element).hasAttribute('data-drawma-placeholder')
}

function logicalLength(node: Node): number {
  if (node.nodeType === textNode) return (node as Text).length
  if (atom(node)) return 1
  if (placeholder(node)) return 0
  if (node.nodeName === 'BR') return 1
  let length = 0
  for (const child of node.childNodes) length += logicalLength(child)
  return length
}

export function nativeText(node: Node): string {
  if (node.nodeType === textNode) return (node as Text).data
  if (atom(node)) return objectReplacement
  if (placeholder(node) || ['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'TEMPLATE'].includes(node.nodeName)) return ''
  if (node.nodeName === 'BR') return '\n'
  let text = ''
  for (const child of node.childNodes) {
    if (text && !text.endsWith('\n') && ['DIV', 'P', 'LI'].includes(child.nodeName)) text += '\n'
    text += nativeText(child)
  }
  return text
}

export function pointFromDom(slot: SlotView, node: Node, offset: number, assoc: -1 | 1,
  canReadOffsets?: (view: SlotView) => boolean): Point | undefined {
  if (!slot.element.contains(node)) return undefined
  const index = slotOffsets.get(slot)
  // 原生输入可能已修改未投影的兄弟节点。只有观察器确认槽仍干净时才能读模型前缀。
  const offsets = index && canReadOffsets?.(slot) ? index : undefined
  let current = node
  let local = 0
  if (node.nodeType === textNode) local = Math.max(0, Math.min((node as Text).length, offset))
  else {
    const count = Math.min(node.childNodes.length, Math.max(0, offset))
    if (offsets && node === slot.element) local = offsets.before(count)
    else for (let i = 0; i < count; i++) local += logicalLength(node.childNodes[i])
  }
  if (atom(current)) local = Number(local > 0)
  while (current !== slot.element) {
    const parent = current.parentNode!
    const prefix = parent === slot.element ? offsets?.startOf(current) : undefined
    if (prefix !== undefined) {
      local += prefix
      break
    }
    for (let sibling = current.previousSibling; sibling; sibling = sibling.previousSibling) local += logicalLength(sibling)
    if (atom(parent)) local = Number(local > 0)
    current = parent
  }
  return { blockId: slot.blockId, slot: slot.name, offset: local, assoc }
}

export function pointToDom(slot: SlotView, point: Point): readonly [Node, number] | undefined {
  const { index, local } = locatePart(slot, point.offset, point.assoc === 1)
  const part = slot.parts[index]
  if (!part) return local === 0 ? [slot.element, slot.parts.length] : undefined
  if (part.textNode) return [part.textNode, local]
  const domIndex = slot.element.childNodes[index] === part.element ? index : Array.from(slot.element.childNodes).indexOf(part.element as ChildNode)
  if (domIndex >= 0) return [slot.element, domIndex + local]
}
