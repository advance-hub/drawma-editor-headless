import type { DocumentReader, Operation, Point, Run } from '../core/index.ts'
import { autoLinkBefore } from './auto-link.ts'
import { planUnquote } from './blockquote-editing.ts'
import {
  adjacentPoint, blockTextBoundary, graphemeDeletionRange, orderedSelection, replaceSelection, samePoint,
  slotNames, wordDeletionBoundary, type BrowserEdit, type LogicalSelection,
} from './editing.ts'
import type { FormatController } from './format-controller.ts'
import { splitListItem } from './list-editing.ts'
import type { SelectionBridge } from './selection-bridge.ts'

const exitContainers = new Set(['code', 'quote', 'table'])

interface BoundaryPorts {
  readonly canExit?: (type: string) => boolean
  readonly bridge: SelectionBridge
  readonly formatting: Pick<FormatController, 'textWithMarks'>
  newId(): string
  apply(edit: BrowserEdit, before?: LogicalSelection): void
  remove(range: LogicalSelection, before: LogicalSelection, typing?: 'deleteContentBackward' | 'deleteContentForward'): void
  replaceMultiple(ranges: readonly LogicalSelection[], lines: readonly (readonly Run[])[]): void
  changeListDepth(selection: LogicalSelection, direction: -1 | 1): boolean
  canRetype(type: 'heading' | 'quote' | 'code'): boolean
  revealPoint(point: Point): void
  showSlot(id: string, slot?: string): void
  selection(): LogicalSelection | undefined
  focus(): Point | undefined
  topLevel(id: string): string | undefined
  startParagraph(): boolean
}

/** 键盘与原生输入共用段落边界规则，撤销使用扩展删除范围之前的选区。 */
export class BoundaryEditing {
  readonly engine: DocumentReader
  readonly #ports: BoundaryPorts

  constructor(engine: DocumentReader, ports: BoundaryPorts) {
    this.engine = engine
    this.#ports = ports
  }

  #text(point: Point): string {
    return this.engine.getText(point.blockId, point.slot)!.plainText()
  }

  // 词界、行界和原生光标都可能落在组合字素中间。只扩展折叠光标推导出的范围。
  #wholeGraphemes(point: Point, from: number, to: number, text = this.#text(point)): LogicalSelection {
    if (from === to) return { anchor: point, focus: point }
    const [start] = graphemeDeletionRange(text, Math.min(from, to), 1)
    const [, end] = graphemeDeletionRange(text, Math.max(from, to), -1)
    return { anchor: { ...point, offset: start }, focus: { ...point, offset: end } }
  }

  // 移动键盘报告的范围可能仍指向上一处光标，或越过相邻的结构边界。显式选区仍可跨段。
  #deletionTarget(before: LogicalSelection, target: LogicalSelection, direction: -1 | 0 | 1): LogicalSelection | undefined {
    const point = before.focus
    if (!samePoint(before.anchor, point)) return before
    const { anchor, focus } = target
    if (anchor.blockId !== point.blockId || focus.blockId !== point.blockId ||
        anchor.slot !== point.slot || focus.slot !== point.slot || anchor.offset >= focus.offset ||
        point.offset < anchor.offset || point.offset > focus.offset ||
        (direction === -1 && point.offset !== focus.offset) || (direction === 1 && point.offset !== anchor.offset)) return
    return this.#wholeGraphemes(point, anchor.offset, focus.offset)
  }

  delete(selection: LogicalSelection, direction: -1 | 1, unit: 'character' | 'word', before = selection): void {
    if (unit === 'word') selection = this.#deletionTarget(before, selection, direction) ?? before
    if (!samePoint(selection.anchor, selection.focus)) {
      this.#ports.remove(selection, before)
      return
    }
    const { focus } = selection
    if (!focus.offset && this.engine.getBlock(focus.blockId)?.type === 'list-item') {
      // 多槽列表项的空正文后还可能有附注，不能按单正文项删除或提升。
      if (focus.slot !== 'body' || slotNames(this.engine, focus.blockId).length !== 1) {
        if (direction === -1) return
      } else if (unit === 'character' && this.#deleteEmptyItem(selection, direction)) return
    }
    if (direction === -1 && !focus.offset) {
      if (this.convertToParagraphAtStart(selection, before)) return
      if (this.#ports.changeListDepth(selection, -1)) return
    }
    const text = this.#text(focus)
    if ((direction === -1 && focus.offset > 0) || (direction === 1 && focus.offset < text.length)) {
      if (unit === 'word') {
        const end = wordDeletionBoundary(text, focus.offset, direction)
        this.#ports.remove(this.#wholeGraphemes(focus, focus.offset, end, text), before)
        return
      }
      const [from, to] = graphemeDeletionRange(text, focus.offset, direction)
      const typing = direction === -1 ? 'deleteContentBackward' : 'deleteContentForward'
      this.#ports.remove({ anchor: { ...focus, offset: from }, focus: { ...focus, offset: to } }, before, typing)
      return
    }
    if (this.#deleteAtStructuredBoundary(selection, direction)) return
    const neighbor = adjacentPoint(this.engine, focus, direction)
    if (!neighbor || this.#sibling(focus.blockId, direction) !== neighbor.blockId) return
    this.#ports.remove({ anchor: focus, focus: neighbor }, before)
  }

  #deleteEmptyItem(selection: LogicalSelection, direction: -1 | 1): boolean {
    const { focus } = selection
    const id = focus.blockId
    const list = this.engine.getParent(id)
    if (!list || this.engine.getBlock(list)?.type !== 'list') return false
    // 混排项可以只含一张图片或一棵子列表，首行空白不能代表整项为空。
    const empty = (item: string) => !this.engine.getChildCount(item) && this.engine.getText(item, 'body')?.length === 0
    const previous = this.#sibling(id, -1)
    if (!empty(id)) {
      if (direction === 1 || !previous || !empty(previous)) return false
      this.#ports.apply({ operations: [{ kind: 'block.delete', id: previous }], cursor: focus }, selection)
      return true
    }
    const owner = this.engine.getParent(list)
    // 子列表退格仍逐级提升。唯一的空项用现有退出命令处理，避免留下空列表。
    if (this.engine.getChildCount(list) === 1 || (direction === -1 && owner && this.engine.getBlock(owner)?.type === 'list-item')) {
      return this.#ports.changeListDepth(selection, -1)
    }
    const next = this.#sibling(id, 1)
    const target = direction === 1 ? next ?? previous : previous ?? next
    const cursor = target && blockTextBoundary(this.engine, target, target === next ? 1 : -1)
    if (!cursor) return false
    this.#ports.apply({ operations: [{ kind: 'block.delete', id }], cursor }, selection)
    return true
  }

  #sibling(id: string, direction: -1 | 1): string | undefined {
    const parent = this.engine.getParent(id)
    if (parent === undefined) return
    const rank = this.engine.getChildRank(parent, id)
    if (rank !== undefined) return this.engine.getChildAt(parent, rank + direction)
  }

  #isEmptyParagraph(id: string): boolean {
    if (this.engine.getBlock(id)?.type !== 'paragraph' || this.engine.getChildCount(id)) return false
    const slots = slotNames(this.engine, id)
    return slots.length === 1 && this.engine.getText(id, slots[0])?.length === 0
  }

  #quoteContainer(type: string | undefined): boolean {
    return type !== undefined && this.engine.schema.get(type)?.quoteContainer === true
  }

  #quoteParent(id: string): string | undefined {
    const owner = this.engine.getParent(id)
    if (owner && this.#quoteContainer(this.engine.getBlock(owner)?.type)) return owner
  }

  #unquoteEdge(selection: LogicalSelection, direction: -1 | 1, before = selection): boolean {
    const { focus } = selection
    const id = focus.blockId
    const owner = this.#quoteParent(id)
    if (!owner || !this.#ports.canRetype('quote') || this.engine.getBlock(id)?.type !== 'paragraph') return false
    const rank = direction === -1 ? 0 : this.engine.getChildCount(owner) - 1
    if (this.engine.getChildAt(owner, rank) !== id) return false
    const operations = planUnquote(this.engine, owner, [id], rank)?.()
    if (!operations) return false
    this.#ports.apply({ operations, cursor: focus }, before)
    return true
  }

  #deleteAtStructuredBoundary(selection: LogicalSelection, direction: -1 | 1): boolean {
    const { blockId, slot } = selection.focus
    const type = this.engine.getBlock(blockId)?.type
    // 单元格边界拦截跨格删除。用户可以用方向键或 Tab 移动到相邻格。
    if (type === 'table-cell') return true
    let sibling = this.#sibling(blockId, direction)
    const owner = !sibling && direction === 1 ? this.#quoteParent(blockId) : undefined
    if (owner) {
      // 空末段先在引用内清理。只剩空段时保留该段和光标，一次解除引用。
      if (this.#isEmptyParagraph(blockId)) {
        const previous = this.#sibling(blockId, -1)
        if (!previous) return this.#unquoteEdge(selection, 1)
        const cursor = blockTextBoundary(this.engine, previous, -1)
        if (cursor) this.#ports.apply({ operations: [{ kind: 'block.delete', id: blockId }], cursor }, selection)
        return true
      }
      sibling = this.#sibling(owner, 1)
    }
    if (!sibling) return false
    const siblingType = this.engine.getBlock(sibling)?.type
    if (!owner && !this.#quoteContainer(siblingType) && siblingType !== 'table' && siblingType !== 'quote' &&
        type !== 'quote' && siblingType !== 'code' && type !== 'code') return false
    const slots = slotNames(this.engine, blockId)
    if (slot !== (direction === -1 ? slots[0] : slots.at(-1))) return false
    const target = blockTextBoundary(this.engine, sibling, direction)
    if (!target) return false
    // 格式边界只做导航。退格保留文末空段作为继续输入的位置，引用末尾可用 Delete 清理后方空段。
    const removeCurrent = direction === -1 && this.#isEmptyParagraph(blockId) && this.#sibling(blockId, 1) !== undefined
    const removeNext = direction === 1 && (owner || type === 'quote') && this.#isEmptyParagraph(sibling)
    if (removeCurrent || removeNext) {
      const id = removeCurrent ? blockId : sibling
      const cursor = removeCurrent ? target : selection.focus
      this.#ports.apply({ operations: [{ kind: 'block.delete', id }], cursor }, selection)
      this.#ports.showSlot(cursor.blockId, cursor.slot)
    } else this.#ports.revealPoint(target)
    return true
  }

  hardLineBoundary(point: Point, direction: -1 | 1, text = this.#text(point)): Point {
    if (direction === -1) {
      const offset = point.offset ? text.lastIndexOf('\n', point.offset - 1) + 1 : 0
      return { ...point, offset }
    }
    const offset = text.indexOf('\n', point.offset)
    return { ...point, offset: offset < 0 ? text.length : offset }
  }

  lineDeletion(before: LogicalSelection, type: string, target: LogicalSelection): LogicalSelection | undefined {
    const direction = type === 'deleteEntireSoftLine' ? 0 : type.endsWith('Backward') ? -1 : 1
    const range = this.#deletionTarget(before, target, direction)
    if (range) return range
    const point = before.focus
    if (type === 'deleteHardLineBackward' || type === 'deleteHardLineForward') {
      const text = this.#text(point)
      const end = this.hardLineBoundary(point, type === 'deleteHardLineBackward' ? -1 : 1, text)
      return this.#wholeGraphemes(point, point.offset, end.offset, text)
    }
    const start = type === 'deleteSoftLineForward' ? point : this.#ports.bridge.visualLineBoundary('backward')
    const end = type === 'deleteSoftLineBackward' ? point : this.#ports.bridge.visualLineBoundary('forward')
    if (start?.blockId === point.blockId && end?.blockId === point.blockId && start.slot === point.slot && end.slot === point.slot) {
      return this.#wholeGraphemes(point, start.offset, end.offset)
    }
    // 找不到视觉行边界时，只在没有失效目标的情况下交还原生处理。
    if (!samePoint(point, target.anchor) || !samePoint(point, target.focus)) return before
  }

  insertBreak(selection: LogicalSelection, paragraph: boolean, multiple?: readonly LogicalSelection[]): void {
    if (multiple) {
      const { anchor, focus } = selection
      const blockType = this.engine.getBlock(anchor.blockId)?.type
      const insideQuote = blockType === 'quote' && anchor.blockId === focus.blockId && anchor.slot === focus.slot
      const split = paragraph && blockType !== 'code' && !insideQuote
      this.#ports.replaceMultiple(multiple, split ? [[], []] : [[this.#ports.formatting.textWithMarks(selection, '\n')]])
      return
    }
    const [start, end] = orderedSelection(this.engine, selection)
    const block = this.engine.getBlock(start.blockId)
    const collapsed = samePoint(start, end)
    const insideQuote = block?.type === 'quote' && start.blockId === end.blockId && start.slot === end.slot
    if (paragraph && insideQuote && collapsed && this.#leaveQuote(selection)) return
    const link = paragraph && collapsed ? autoLinkBefore(this.engine, start) : undefined
    const apply = (edit: BrowserEdit) => this.#ports.apply(link ? { ...edit, operations: [link, ...edit.operations] } : edit, selection)
    if (!paragraph || block?.type === 'code' || insideQuote) {
      apply(replaceSelection(this.engine, selection, [[this.#ports.formatting.textWithMarks(selection, '\n')]], this.#ports.newId))
      return
    }
    const length = this.engine.getText(start.blockId, start.slot)?.length
    if (collapsed && length === 0 && this.#unquoteEdge(selection, 1)) return
    if (collapsed && block?.type === 'heading') {
      if (start.offset === length) {
        if (this.#insertParagraphAfter(selection, link ? [link] : [])) return
      } else {
        const retype = this.#paragraphRetype(start.blockId)
        if (retype) {
          const edit = replaceSelection(this.engine, selection, [[], []], this.#ports.newId)
          const operations = edit.cursor.blockId === start.blockId ? edit.operations :
            [...edit.operations, { ...retype, id: edit.cursor.blockId }]
          apply({ ...edit, operations })
          return
        }
      }
    }
    if (block?.type === 'list-item' && start.slot === 'body' && slotNames(this.engine, start.blockId).length === 1) {
      if (collapsed && !length && !this.engine.getChildCount(start.blockId) && this.#ports.changeListDepth(selection, -1)) return
      const listSplit = splitListItem(this.engine, selection, this.#ports.newId)
      if (listSplit) return apply(listSplit)
    }
    apply(replaceSelection(this.engine, selection, [[], []], this.#ports.newId))
  }

  #leaveQuote(selection: LogicalSelection): boolean {
    const { focus } = selection
    const text = this.engine.getText(focus.blockId, focus.slot)!
    if (!text.length) return this.convertToParagraphAtStart(selection) || this.#insertParagraphAfter(selection)
    if (focus.offset !== text.length || !text.plainText().endsWith('\n')) return false
    // 引用的多行正文共享一个槽。退出时移除末尾空行并在同一事务创建正文。
    const emptyLine = { anchor: { ...focus, offset: focus.offset - 1 }, focus }
    const { operations } = replaceSelection(this.engine, emptyLine, [], this.#ports.newId)
    return this.#insertParagraphAfter(selection, operations)
  }

  #paragraphParent(id: string): string | undefined {
    const parentId = this.engine.getParent(id)
    const parent = parentId && this.engine.getBlock(parentId)
    const children = parent && this.engine.schema.get(parent.type)?.children
    if (children && (!children.allowed || children.allowed.includes('paragraph')) && this.engine.schema.slot('paragraph', 'body')) return parent.id
  }

  #insertParagraphAfter(selection: LogicalSelection, beforeInsert: readonly Operation[] = [], blockId = selection.focus.blockId): boolean {
    const parent = this.#paragraphParent(blockId)
    if (!parent) return false
    const rank = this.engine.getChildRank(parent, blockId)!
    const id = this.#ports.newId()
    this.#ports.apply({ operations: [...beforeInsert, { kind: 'block.insert', record: { id, type: 'paragraph', attrs: {} }, parent,
      before: this.engine.getChildAt(parent, rank + 1) ?? null }], cursor: { blockId: id, slot: 'body', offset: 0, assoc: 1 } }, selection)
    return true
  }

  #paragraphRetype(id: string): Extract<Operation, { kind: 'block.retype' }> | undefined {
    const block = this.engine.getBlock(id)
    if (block?.type !== 'heading' && block?.type !== 'quote' && block?.type !== 'code') return
    if (block.type === 'code' && (this.engine.getText(id, 'body')?.length !== 0 ||
        this.engine.getParent(id) !== this.engine.rootId || this.engine.getChildCount(id))) return
    if (!this.#ports.canRetype(block.type) || !this.engine.schema.canRetype(block.type, 'paragraph') ||
        !this.#paragraphParent(id)) return
    const attrs = { ...block.attrs }
    if (block.type === 'heading') delete attrs.level
    return { kind: 'block.retype', id, expectedType: block.type, type: 'paragraph', attrs }
  }

  convertToParagraphAtStart(selection: LogicalSelection | undefined, before = selection): boolean {
    if (!selection || selection.focus.offset !== 0 || !samePoint(selection.anchor, selection.focus)) return false
    if (this.#unquoteEdge(selection, -1, before)) return true
    const { focus } = selection
    const retype = this.#paragraphRetype(focus.blockId)
    if (!retype) return false
    const operations: Operation[] = []
    if (retype.expectedType === 'quote') {
      const text = this.engine.getText(focus.blockId, focus.slot)!
      const firstBreak = text.plainText().indexOf('\n')
      if (firstBreak !== -1) {
        // 行首退格只解除首段引用。拆块的位置映射保留其余引文的锚点。
        const newline = { anchor: { ...focus, offset: firstBreak }, focus: { ...focus, offset: firstBreak + 1 } }
        const split = replaceSelection(this.engine, newline, [[], []], this.#ports.newId)
        if (split.cursor.blockId !== focus.blockId) operations.push(...split.operations)
      }
    }
    operations.push(retype)
    this.#ports.apply({ operations, cursor: focus }, before)
    return true
  }

  #exitTarget(id: string): string | undefined {
    // 沿光标父链定位，嵌套表格或代码块也从最外层退出，不扫描容器内容。
    for (let current: string | undefined = id; current && current !== this.engine.rootId; current = this.engine.getParent(current)) {
      const block = this.engine.getBlock(current)
      if (block && (exitContainers.has(block.type) || this.#quoteContainer(block.type) || this.#ports.canExit?.(block.type))) return this.#ports.topLevel(current)
    }
  }

  shortcutBreak(exit?: KeyboardEvent): boolean {
    const ranges = this.#ports.bridge.nativeRanges()
    const selection = ranges ? ranges[0] : this.#ports.selection()
    if (exit && selection) {
      const target = this.#exitTarget(selection.focus.blockId) ?? this.#exitTarget(selection.anchor.blockId)
      if (target) {
        exit.preventDefault()
        // 退出只插入新段。跨越多个顶层块时保留原选区，避免退化为换行替换整段内容。
        if (!(ranges ?? [selection]).every(range => this.#ports.topLevel(range.anchor.blockId) === target &&
            this.#ports.topLevel(range.focus.blockId) === target)) return true
        if (!this.#insertParagraphAfter(selection, [], target)) return true
        const focus = this.#ports.focus()
        if (focus) this.#ports.showSlot(focus.blockId)
        return true
      }
    }
    if (ranges) {
      if (ranges.length) this.#ports.replaceMultiple(ranges, [[this.#ports.formatting.textWithMarks(ranges[0], '\n')]])
      return true
    }
    if (!selection) return this.#ports.startParagraph()
    this.insertBreak(selection, false)
    return true
  }
}
