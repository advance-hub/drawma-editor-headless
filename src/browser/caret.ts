import type { Point } from '../core/index.ts'
import { pointToDom, type SlotView } from './dom-slot.ts'

export function caretRect(slot: SlotView, point: Point): DOMRect | undefined {
  const range = slot.element.ownerDocument.createRange()
  for (const assoc of [point.assoc, point.assoc === 1 ? -1 : 1] as const) {
    const location = pointToDom(slot, { ...point, assoc })
    if (!location) continue
    range.setStart(location[0], location[1])
    range.collapse(true)
    const rect = Array.from(range.getClientRects?.() ?? []).find((candidate) => candidate.height > 0)
    if (rect) return rect
  }
}

export function caretReadsRightToLeft(slot: SlotView, point: Point, before?: Element, after?: Element): boolean {
  if (before && after) {
    // 两个原子之间没有可测量的文本光标，使用原子自身的视觉顺序。
    const previous = before.getBoundingClientRect()
    const next = after.getBoundingClientRect()
    if (Math.min(previous.bottom, next.bottom) > Math.max(previous.top, next.top) && previous.left !== next.left) {
      return next.left < previous.left
    }
  }
  const caret = caretRect(slot, point)
  if (caret) {
    // 混合双向文本的局部方向可能与段落相反。沿用 ProseMirror，优先比较同一视觉行的光标位置。
    for (const step of [-1, 1] as const) {
      if (point.offset + step < 0) continue
      const adjacent = caretRect(slot, { ...point, offset: point.offset + step })
      if (!adjacent || Math.min(caret.bottom, adjacent.bottom) <= Math.max(caret.top, adjacent.top)) continue
      const dx = adjacent.left - caret.left
      if (Math.abs(dx) > 1) return dx * step < 0
    }
  }
  return slot.element.ownerDocument.defaultView?.getComputedStyle(slot.element).direction === 'rtl'
}

export function editorShadowRoots(host: HTMLElement): ShadowRoot[] {
  const roots: ShadowRoot[] = []
  let root = host.getRootNode() as Node & { host?: Element }
  while (root.nodeType === 11 && root.host) {
    roots.push(root as ShadowRoot)
    root = root.host.getRootNode()
  }
  return roots
}

export function caretPosition(host: HTMLElement, x: number, y: number): readonly [Node, number] | undefined {
  const document = host.ownerDocument
  const shadowRoots = editorShadowRoots(host)
  const position = document.caretPositionFromPoint?.(x, y, shadowRoots.length ? { shadowRoots } : undefined)
  if (position && host.contains(position.offsetNode)) return [position.offsetNode, position.offset]
  const root = shadowRoots[0] as (ShadowRoot & Partial<Pick<Document, 'caretRangeFromPoint'>>) | undefined
  const range = root?.caretRangeFromPoint?.(x, y) ?? document.caretRangeFromPoint?.(x, y)
  if (range && host.contains(range.startContainer)) return [range.startContainer, range.startOffset]
}
