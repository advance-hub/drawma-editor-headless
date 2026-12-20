import type { DocumentReader, Point } from '../core/index.ts'
import { editorShadowRoots } from './caret.ts'
import { pointFromDom, pointToDom, type SlotView } from './dom-slot.ts'
import { orderedSelection, samePoint, type LogicalSelection } from './text-traversal.ts'

interface SelectionEndpoints {
  readonly anchorNode: Node
  readonly anchorOffset: number
  readonly focusNode: Node
  readonly focusOffset: number
}

/** 负责浏览器 Selection 与逻辑位置的双向映射，嵌入 DOM 保持独立。 */
export class SelectionBridge {
  readonly #host: HTMLElement
  readonly #reader: DocumentReader
  readonly #lookup: (id: string, slot: string) => SlotView | undefined
  readonly #canReadOffsets: (view: SlotView) => boolean
  readonly #slots = new WeakMap<Node, SlotView>()
  #restoring = false
  #lastAnchor?: Point

  constructor(host: HTMLElement, reader: DocumentReader, lookup: (id: string, slot: string) => SlotView | undefined,
    canReadOffsets: (view: SlotView) => boolean) {
    this.#host = host
    this.#reader = reader
    this.#lookup = lookup
    this.#canReadOffsets = canReadOffsets
  }

  get restoring(): boolean { return this.#restoring }

  register(view: SlotView): void {
    this.#slots.set(view.element, view)
  }

  validPoint(point: Point): boolean {
    const buffer = this.#reader.getText(point.blockId, point.slot)
    if (!buffer || (point.assoc !== -1 && point.assoc !== 1) ||
        !Number.isSafeInteger(point.offset) || point.offset < 0 || point.offset > buffer.length) return false
    try {
      buffer.assertBoundary(point.offset)
      return true
    } catch {
      return false
    }
  }

  slotFrom(node: Node | null): SlotView | undefined {
    while (node && node !== this.#host) {
      const slot = this.#slots.get(node)
      if (slot && this.#host.contains(node)) return slot
      if (node.nodeType === 1 && (node as Element).hasAttribute('data-drawma-embed')) return undefined
      node = node.parentNode
    }
  }

  pointFrom(node: Node, offset: number, assoc: -1 | 1): Point | undefined {
    const slot = this.slotFrom(node)
    if (slot) return pointFromDom(slot, node, offset, assoc, this.#canReadOffsets)
    if (!this.#host.contains(node) || node.nodeType !== 1) return undefined
    const container = node as Element
    if (container.closest('[data-drawma-embed], [data-drawma-atom]')) return undefined
    const inChild = (child: Node, atStart: boolean): Point | undefined => {
      if (child.nodeType !== 1) return undefined
      const element = child as Element
      const targets = element.hasAttribute('data-drawma-slot') ? [element] : [...element.querySelectorAll('[data-drawma-slot]')]
      if (!atStart) targets.reverse()
      for (const target of targets) {
        const candidate = this.#slots.get(target)
        if (candidate) return pointFromDom(candidate, target, atStart ? 0 : target.childNodes.length, assoc, this.#canReadOffsets)
      }
    }
    for (let i = offset; i < container.childNodes.length; i++) {
      const point = inChild(container.childNodes[i], true)
      if (point) return point
    }
    for (let i = offset - 1; i >= 0; i--) {
      const point = inChild(container.childNodes[i], false)
      if (point) return point
    }
  }

  hasNativeSelection(): boolean {
    return this.#endpoints(this.#domSelection()) !== undefined
  }

  /** 跨宿主或暂时无法映射的范围仍是浏览器当前的选择。 */
  hasNativeRange(): boolean {
    return (this.#domSelection()?.rangeCount ?? 0) > 0
  }

  /** 原生选区若覆盖了列表项容器的尾部，也包含最后一个文本槽之后的图片等无文本块。 */
  includesListTail(id: string): boolean {
    const selection = this.#domSelection()
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return false
    const range = selection.getRangeAt(0)
    if (this.slotFrom(range.endContainer)) return false
    const item = this.#lookup(id, 'body')?.element.closest('[data-drawma-type="list-item"]')
    return !!item && range.comparePoint(item, item.childNodes.length) === 0
  }

  nativeFocusSlot(): SlotView | undefined {
    return this.slotFrom(this.#endpoints(this.#domSelection())?.focusNode ?? null)
  }

  visualLineBoundary(direction: 'backward' | 'forward'): Point | undefined {
    const native = this.#domSelection()
    const position = this.#endpoints(native)
    if (!native?.modify || !position || position.anchorNode !== position.focusNode || position.anchorOffset !== position.focusOffset) return
    // 沿用浏览器的行布局，包含自动折行及双向文本。选区只为读取边界而临时扩展。
    this.#restoring = true
    try {
      native.modify('extend', direction, 'lineboundary')
      return this.nativeSelection()?.focus
    } finally {
      try { native.setBaseAndExtent(position.anchorNode, position.anchorOffset, position.focusNode, position.focusOffset) }
      finally { this.#restoring = false }
    }
  }

  nativeSelection(validate = true): LogicalSelection | undefined {
    const native = this.#endpoints(this.#domSelection())
    if (!native) return undefined
    const anchor = this.pointFrom(native.anchorNode, native.anchorOffset, 1)
    const collapsed = native.anchorNode === native.focusNode && native.anchorOffset === native.focusOffset
    const focus = collapsed ? anchor : this.pointFrom(native.focusNode, native.focusOffset, 1)
    if (anchor && focus && (!validate || (this.validPoint(anchor) && this.validPoint(focus)))) {
      if (validate) this.#lastAnchor = anchor
      return { anchor, focus }
    }
  }

  nativeRanges(validate = true): readonly LogicalSelection[] | undefined {
    const native = this.#domSelection()
    if (!native || !(native.rangeCount > 1)) return
    const selections: LogicalSelection[] = []
    for (let index = 0; index < native.rangeCount; index++) {
      const range = native.getRangeAt(index)
      const anchor = this.pointFrom(range.startContainer, range.startOffset, 1)
      // Firefox 表格选区的末端可落在行容器。此时向前一格找末端，避免误包含下一格。
      const endChild = !this.slotFrom(range.endContainer) && range.endContainer.childNodes[range.endOffset - 1]
      const focus = endChild ? this.pointFrom(endChild, endChild.childNodes.length, -1)
        : this.pointFrom(range.endContainer, range.endOffset, -1)
      if (!anchor || !focus || (validate && (!this.validPoint(anchor) || !this.validPoint(focus)))) return []
      if (samePoint(anchor, focus)) continue
      const previous = selections.at(-1)
      if (validate && (orderedSelection(this.#reader, { anchor, focus })[0] !== anchor ||
          (previous && orderedSelection(this.#reader, { anchor: previous.focus, focus: anchor })[0] !== previous.focus))) return []
      selections.push({ anchor, focus })
    }
    return selections
  }

  restoreRanges(selections: readonly LogicalSelection[]): boolean {
    const native = this.#domSelection()
    if (!native || !selections.length) return false
    const current = this.nativeRanges()
    if (current?.length === selections.length && current.every(({ anchor, focus }, index) =>
      samePoint(anchor, selections[index].anchor) && samePoint(focus, selections[index].focus))) return true
    const ranges: Range[] = []
    for (const { anchor, focus } of selections) {
      const [start, end] = orderedSelection(this.#reader, { anchor, focus })
      const a = this.#domPoint(start)
      const f = this.#domPoint(end)
      if (!a || !f) return false
      const range = this.#host.ownerDocument.createRange()
      range.setStart(...a)
      range.setEnd(...f)
      ranges.push(range)
    }
    this.#restoring = true
    try {
      native.removeAllRanges()
      for (const range of ranges) native.addRange(range)
    } finally { this.#restoring = false }
    return true
  }

  restore({ anchor, focus }: LogicalSelection): boolean {
    const native = this.#domSelection()
    const a = this.#domPoint(anchor)
    const f = this.#domPoint(focus)
    if (!native || !a || !f) return false
    const current = this.#endpoints(native)
    this.#lastAnchor = anchor
    if (native.rangeCount <= 1 && current?.anchorNode === a[0] && current.anchorOffset === a[1] &&
        current.focusNode === f[0] && current.focusOffset === f[1]) return true
    this.#restoring = true
    try { native.setBaseAndExtent(a[0], a[1], f[0], f[1]) }
    finally { this.#restoring = false }
    return true
  }

  #domPoint(point: Point): readonly [Node, number] | undefined {
    const view = this.#lookup(point.blockId, point.slot)
    return view && pointToDom(view, point)
  }

  #domSelection(): Selection | null {
    const root = this.#host.getRootNode() as Node & { getSelection?: () => Selection | null }
    return root.getSelection?.() ?? this.#host.ownerDocument.getSelection()
  }

  #endpoints(native: Selection | null): SelectionEndpoints | undefined {
    if (!native) return
    const { anchorNode, anchorOffset, focusNode, focusOffset } = native
    if (anchorNode && focusNode && this.#host.contains(anchorNode) && this.#host.contains(focusNode)) {
      return { anchorNode, anchorOffset, focusNode, focusOffset }
    }
    // Safari 等浏览器会把文档选区端点重定向到 Shadow Host。组合范围保留内部端点。
    const shadowRoots = editorShadowRoots(this.#host)
    if (!shadowRoots.length || !native.getComposedRanges) return
    let range: StaticRange | undefined
    try {
      range = native.getComposedRanges({ shadowRoots })[0]
    } catch {
      // 早期 Safari 的参数是逐个传入的 ShadowRoot。
      const legacy = native.getComposedRanges as unknown as (...roots: ShadowRoot[]) => StaticRange[]
      range = legacy.call(native, ...shadowRoots)[0]
    }
    if (!range || !this.#host.contains(range.startContainer) || !this.#host.contains(range.endContainer)) return
    const end = native.direction === undefined ? this.pointFrom(range.endContainer, range.endOffset, 1) : undefined
    // 旧接口只给出按文档顺序排列的端点，沿用最近一次已知锚点推断扩展方向。
    if (native.direction === 'backward' || (end && this.#lastAnchor && samePoint(this.#lastAnchor, end))) {
      return { anchorNode: range.endContainer, anchorOffset: range.endOffset, focusNode: range.startContainer, focusOffset: range.startOffset }
    }
    return { anchorNode: range.startContainer, anchorOffset: range.startOffset, focusNode: range.endContainer, focusOffset: range.endOffset }
  }
}
