import { supportsIndent } from '../block-indent.ts'
import type { Point } from '../core/index.ts'
import { caretPosition, caretReadsRightToLeft, caretRect } from './caret.ts'
import type { ClipboardController } from './clipboard-controller.ts'
import { inlineAtomAt, type SlotView } from './dom-slot.ts'
import { adjacentPoint, documentBoundary, samePoint, type LogicalSelection } from './editing.ts'
import { localSelectAll } from './text-traversal.ts'
import { listItemRange } from './list-editing.ts'
import type { BrowserRuntimeOptions, EditorRuntime } from './editor-runtime.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { TableController } from './table-controller.ts'
import { owningCell } from './table-editing.ts'

const candidateConfirmationWindowMs = 500
const shortcutMarks = new Map([['b', 'bold'], ['i', 'italic'], ['u', 'underline'], ['e', 'code']])
const shiftedShortcutMarks = new Map([['s', 'strike'], ['h', 'highlight']])
const headingLevels = [1, 2, 3, 4, 5, 6] as const
const macControlNavigation = new Map([['b', 'backward'], ['f', 'forward'], ['p', 'ArrowUp'], ['n', 'ArrowDown']])

type KeyboardEditor = Pick<EditorRuntime, 'host' | 'engine' | 'setSelection' | 'formatBlocks' | 'toggleMark' |
  'toggleList' | 'applyHistory' | 'clearFormatting' | 'prepareLink'>

interface KeyboardPorts {
  readonly apple: boolean
  readonly bridge: SelectionBridge
  readonly table: TableController
  readonly clipboard: ClipboardController
  options(): BrowserRuntimeOptions
  composing(): boolean
  ignores(event: KeyboardEvent): boolean
  extension(id: string, event: KeyboardEvent, mod: boolean): boolean
  shortcutBreak(event?: KeyboardEvent): boolean
  convertAtStart(selection?: LogicalSelection): boolean
  indentCode(selection: LogicalSelection, direction: -1 | 1): boolean
  changeListDepth(selection: LogicalSelection, direction: -1 | 1): boolean
  selection(): LogicalSelection | undefined
  hardLineBoundary(point: Point, direction: -1 | 1): Point
  viewport(): boolean
  duplicate(selection: LogicalSelection): void
  canRetypeHeading(): boolean
  reveal(selection: LogicalSelection, block: ScrollLogicalPosition): boolean
  slot(point: Point): SlotView | undefined
  scheduleViewport(): void
  fail(error: unknown): void
}

/** 组合确认、快捷键和焦点放行共享按键顺序，命令提交仍由运行时负责。 */
export class KeyboardController {
  readonly #editor: KeyboardEditor
  readonly #ports: KeyboardPorts
  readonly #safari: boolean
  #compositionEndedAt = -Infinity
  #compositionSawEnter = false
  #skipNextTab = false

  constructor(editor: KeyboardEditor, ports: KeyboardPorts) {
    this.#editor = editor
    this.#ports = ports
    this.#safari = /Apple Computer/.test(editor.host.ownerDocument.defaultView?.navigator.vendor ?? '')
  }

  get #options() { return this.#ports.options() }

  beginComposition(): void {
    this.#compositionEndedAt = -Infinity
    this.#compositionSawEnter = false
  }

  endComposition(timeStamp: number): void {
    if (this.#safari && !this.#compositionSawEnter) this.#compositionEndedAt = timeStamp
  }

  reset = (): void => {
    this.#ports.clipboard.clearPlainPaste()
    this.#skipNextTab = false
  }

  keyDown = (event: KeyboardEvent): void => {
    this.#ports.clipboard.clearPlainPaste()
    const key = event.key.toLowerCase()
    const skipTab = this.#skipNextTab && key === 'tab'
    if (key !== 'shift') this.#skipNextTab = false
    if (this.#ports.ignores(event)) return
    if (this.#ports.composing()) {
      if (event.key === 'Enter') this.#compositionSawEnter = true
      return
    }
    // 沿用 ProseMirror 的 Safari 事件时间比较。软键盘回车的时间戳可能为 0，此时让 beforeinput 决定是否拆段。
    const confirming = event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
      event.timeStamp > 0 && this.#compositionEndedAt > 0 &&
      Math.abs(event.timeStamp - this.#compositionEndedAt) < candidateConfirmationWindowMs
    this.#compositionEndedAt = -Infinity
    if (confirming && !this.#options.readOnly) {
      event.preventDefault()
      return
    }
    // 某些浏览器用 229 或 Process 标记 IME 处理键，即使 isComposing 为 false。
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.altKey || event.getModifierState('AltGraph')) return
    const mod = this.#ports.apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    // iOS Safari 的屏幕回车在自动大写时可能带 Shift。让随后发出的 beforeinput 指明换行类型。
    const shiftEnter = event.shiftKey && !event.metaKey && !event.ctrlKey && !(this.#safari && event.timeStamp === 0)
    try {
      const input = this.#options.input
      if ((input || this.#options.extensions) && !this.#options.readOnly && !this.#ports.table.line && (mod || key.startsWith('f'))) {
        const selection = this.#ports.bridge.nativeSelection()
        if (selection && samePoint(selection.anchor, selection.focus) && !this.#ports.bridge.nativeRanges()) {
          if (input?.key(event, mod, selection, action => this.#editor.applyHistory(action))) return
          if (this.#options.extensions && this.#ports.extension(selection.focus.blockId, event, mod)) {
            event.preventDefault()
            return
          }
        }
      }
      const tableRange = this.#ports.table.line
      if (tableRange) {
        if (!this.#options.readOnly && (key === 'backspace' || key === 'delete')) {
          event.preventDefault()
          this.#ports.table.clearSelection(true)
          return
        }
        if (key === 'escape') {
          event.preventDefault()
          const focus = tableRange.native.focus
          this.#editor.setSelection({ anchor: focus, focus })
          return
        }
        if (key.startsWith('arrow') || ['home', 'end', 'pageup', 'pagedown', 'tab'].includes(key)) this.#ports.table.showLine(undefined)
      }
      if (!this.#options.readOnly && key === 'enter' && (mod || shiftEnter)) {
        if (this.#ports.shortcutBreak(mod && !event.shiftKey ? event : undefined)) event.preventDefault()
        return
      }
      if (!event.metaKey && !event.ctrlKey) this.#navigation(event, key, skipTab, !!tableRange)
      else if (mod) this.#shortcut(event, key)
      else this.#macControl(event, key)
    } catch (error) { this.#ports.fail(error) }
  }

  #firstListItem(selection: LogicalSelection): boolean {
    if (selection.anchor.slot !== 'body' || selection.focus.slot !== 'body') return false
    const { engine } = this.#editor
    const range = listItemRange(engine, selection, 'depth')
    return range?.from === 0 && !owningCell(engine, range.parent)
  }

  #navigation(event: KeyboardEvent, key: string, skipTab: boolean, hadTableRange: boolean): void {
    // Safari 在文档起点的 Backspace 可能只派发 keydown。这里复用块转换命令。
    if (this.#safari && !this.#options.readOnly && key === 'backspace' &&
        this.#ports.convertAtStart(this.#ports.bridge.nativeSelection())) {
      event.preventDefault()
      return
    }
    if (!this.#options.readOnly && key === 'tab') {
      if (skipTab) return
      const direction = event.shiftKey ? -1 : 1
      const selection = this.#ports.bridge.nativeSelection()
      if (!selection || this.#ports.bridge.nativeRanges()) return
      const type = this.#editor.engine.getBlock(selection.focus.blockId)?.type
      if ((type === 'code' && this.#ports.indentCode(selection, direction)) ||
          (type === 'list-item' && this.#ports.changeListDepth(selection, direction)) ||
          this.#ports.table.tabThroughTable(selection, direction, hadTableRange)) {
        event.preventDefault()
        return
      }
      // 首项没有可承接缩进的前项。保留选区，仍可通过 Escape 后按 Tab 离开正文。
      if (this.#options.tabIndentsBlocks && ((direction === 1 && this.#firstListItem(selection)) ||
          this.#editor.formatBlocks({ type: 'indent', step: direction }))) event.preventDefault()
    } else if (!this.#options.readOnly && key === 'escape') {
      const selection = this.#ports.bridge.nativeSelection()
      if (!selection) return
      const type = this.#editor.engine.getBlock(selection.focus.blockId)?.type
      if (type === 'code' || (this.#options.tableTabAddsRow && owningCell(this.#editor.engine, selection.focus.blockId)) ||
          (type && this.#options.tabIndentsBlocks && (supportsIndent(type) ||
            (type === 'list-item' && !this.#ports.bridge.nativeRanges() && this.#firstListItem(selection))))) {
        this.#skipNextTab = true
        event.preventDefault()
      }
    } else if (this.#moveAcrossEditingBoundary(event.key, event.shiftKey)) event.preventDefault()
  }

  #macControl(event: KeyboardEvent, key: string): void {
    if (!this.#ports.apple || !event.ctrlKey || event.metaKey || event.shiftKey) return
    if (key === 'a' || key === 'e') {
      const focus = this.#ports.selection()?.focus
      if (!focus) return
      // macOS 按显式换行移动，自动折行不改变这组快捷键的边界。
      const point = this.#ports.hardLineBoundary(focus, key === 'a' ? -1 : 1)
      if (this.#editor.setSelection({ anchor: point, focus: point })) event.preventDefault()
    } else {
      const movement = macControlNavigation.get(key)
      if (movement && this.#moveAcrossEditingBoundary(movement, false)) event.preventDefault()
    }
  }

  #shortcut(event: KeyboardEvent, key: string): void {
    if (this.#ports.viewport()) {
      const start = key === (this.#ports.apple ? 'arrowup' : 'home')
      const end = key === (this.#ports.apple ? 'arrowdown' : 'end')
      if ((start || end) && this.#moveToDocumentBoundary(start ? 1 : -1, event.shiftKey)) {
        event.preventDefault()
        return
      }
    }
    if (!event.shiftKey && key === 'd' && !this.#options.readOnly) {
      const selection = this.#ports.selection()
      if (!selection) return
      // 失败时也不让浏览器打开收藏夹，交给现有编辑错误提示。
      event.preventDefault()
      this.#ports.duplicate(selection)
      return
    }
    if (!event.shiftKey && key === 'k' && this.#options.onRequestLink) {
      const edit = this.#editor.prepareLink()
      if (edit) {
        event.preventDefault()
        this.#options.onRequestLink(edit)
      }
      return
    }
    if (!this.#options.readOnly && event.shiftKey && (['Digit7', 'Digit8'].includes(event.code) || key === '7' || key === '8')) {
      if (this.#editor.toggleList(event.code === 'Digit7' || key === '7')) event.preventDefault()
      return
    }
    if (!this.#options.readOnly && event.shiftKey && this.#ports.canRetypeHeading()) {
      // Shift 后的 key 可能为标点，优先读取数字键的物理位置。
      const level = headingLevels.find(value => event.code === 'Digit' + value || key === String(value))
      if (level) {
        const focus = this.#ports.selection()?.focus
        const block = focus && this.#editor.engine.getBlock(focus.blockId)
        const active = block?.type === 'heading' && (block.attrs.level ?? 2) === level
        if (this.#editor.formatBlocks(active ? { type: 'paragraph' } : { type: 'heading', level })) event.preventDefault()
        return
      }
    }
    if (!this.#options.readOnly && event.shiftKey && key === 'v') this.#ports.clipboard.requestPlainPaste()
    const mark = (event.shiftKey ? shiftedShortcutMarks : shortcutMarks).get(key)
    if (!event.shiftKey && key === '\\' && this.#editor.clearFormatting()) {
      event.preventDefault()
    } else if (mark && this.#editor.toggleMark(mark)) {
      event.preventDefault()
    } else if (!this.#options.readOnly && key === 'z' && this.#options.undo && !event.shiftKey) {
      event.preventDefault()
      this.#editor.applyHistory('undo')
    } else if (!this.#options.readOnly && (key === 'y' || (key === 'z' && event.shiftKey)) && this.#options.redo) {
      event.preventDefault()
      this.#editor.applyHistory('redo')
    } else if (key === 'a') this.#selectAll(event)
  }

  #selectAll(event: KeyboardEvent): void {
    // 宿主临时关闭编辑（例如打开弹层）时，不接管浏览器选择。
    if (!this.#options.readOnly && this.#editor.host.getAttribute('contenteditable') === 'false') return
    const { engine } = this.#editor
    const { bridge, table } = this.#ports
    const selection = !event.shiftKey && !table.line && !bridge.nativeRanges() ? bridge.nativeSelection() : undefined
    const local = localSelectAll(engine, selection)
    if (local) {
      event.preventDefault()
      this.#editor.setSelection(local)
      return
    }
    // 完整 DOM 可交给浏览器包含首尾附件。虚拟视口须按模型挂载两端，并保持已有的反向全文选区。
    if (!this.#ports.viewport()) return
    const first = documentBoundary(engine, 1)
    const last = documentBoundary(engine, -1)
    if (!first || !last) return
    event.preventDefault()
    if (selection && samePoint(selection.anchor, last) && samePoint(selection.focus, first)) return
    this.#editor.setSelection({ anchor: first, focus: last })
  }

  #moveToDocumentBoundary(direction: 1 | -1, extend: boolean): boolean {
    const current = this.#ports.bridge.nativeSelection()
    if (!current) return false
    // 按模型定位首尾，视口之外的正文仍可作为原生选区端点。
    const focus = documentBoundary(this.#editor.engine, direction)
    if (!focus) return false
    return this.#ports.reveal({ anchor: extend ? current.anchor : focus, focus }, direction === 1 ? 'start' : 'end')
  }

  #moveAcrossEditingBoundary(key: string, extend: boolean): boolean {
    // 与 ProseMirror 一样，Control+B/F 用正文顺序，实体左右键用视觉顺序。
    const logicalDirection = key === 'backward' ? -1 : key === 'forward' ? 1 : undefined
    return this.#moveAcrossInlineAtom(key, extend, logicalDirection) ||
      (this.#ports.viewport() && this.#moveAcrossVirtualGap(key, extend, logicalDirection))
  }

  #moveAcrossInlineAtom(key: string, extend: boolean, logicalDirection?: -1 | 1): boolean {
    if (!logicalDirection && key !== 'ArrowLeft' && key !== 'ArrowRight') return false
    const selection = this.#ports.bridge.nativeSelection()
    if (!selection || (!extend && !samePoint(selection.anchor, selection.focus))) return false
    const { focus } = selection
    const slot = this.#ports.slot(focus)
    if (!slot) return false
    const before = inlineAtomAt(slot, focus.offset - 1)
    const after = inlineAtomAt(slot, focus.offset)
    if ((!before && !after) || this.#ports.bridge.nativeRanges()) return false

    // 相邻的不可编辑节点在 Firefox 可能被一次跳过。每个行内原子只占一个选区偏移。
    const direction = logicalDirection ?? ((key === 'ArrowLeft') === caretReadsRightToLeft(slot, focus, before, after) ? 1 : -1)
    if (!(direction === 1 ? after : before)) return false
    const target: Point = { ...focus, offset: focus.offset + direction, assoc: direction }
    return this.#editor.setSelection({ anchor: extend ? selection.anchor : target, focus: target })
  }

  #moveAcrossVirtualGap(key: string, extend: boolean, logicalDirection?: -1 | 1): boolean {
    const vertical = key === 'ArrowUp' || key === 'ArrowDown'
    if (!logicalDirection && !vertical && key !== 'ArrowLeft' && key !== 'ArrowRight') return false
    const selection = this.#ports.selection()
    if (!selection || (!extend && !samePoint(selection.anchor, selection.focus))) return false
    const { focus } = selection
    const view = this.#ports.slot(focus)
    if (!view) return false
    const rtl = !vertical && !logicalDirection && this.#editor.host.ownerDocument.defaultView?.getComputedStyle(view.element).direction === 'rtl'
    const movesBackward = key === 'ArrowUp' || key === (rtl ? 'ArrowRight' : 'ArrowLeft')
    const direction = logicalDirection ?? (movesBackward ? -1 : 1)
    const length = this.#editor.engine.getText(focus.blockId, focus.slot)!.length
    const edge = { ...focus, offset: direction === -1 ? 0 : length, assoc: direction } as const
    const neighbor = (vertical ? this.#ports.table.nextVirtualTableCell(focus, direction) : undefined) ?? adjacentPoint(this.#editor.engine, focus, direction)
    // 可见区域的按键交给浏览器，维持换行及双向文字的原生视觉顺序。
    if (!neighbor || this.#ports.slot(neighbor)) return false
    const rect = vertical ? caretRect(view, focus) : undefined
    if (focus.offset !== edge.offset) {
      if (!vertical) return false
      const boundary = caretRect(view, edge)
      if (!rect || !boundary || Math.min(rect.bottom, boundary.bottom) <= Math.max(rect.top, boundary.top)) return false
    }

    const select = (target: Point) => this.#editor.setSelection({ anchor: extend ? selection.anchor : target, focus: target })
    if (!select(neighbor)) return false
    const target = this.#ports.slot(neighbor)
    target?.element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    if (rect && target) {
      const bounds = target.element.getBoundingClientRect()
      const line = caretRect(target, neighbor)
      if (line && bounds.width > 1) {
        const x = Math.min(bounds.right - .5, Math.max(bounds.left + .5, rect.left))
        const hit = caretPosition(this.#editor.host, x, line.top + line.height / 2)
        const point = hit && this.#ports.bridge.pointFrom(hit[0], hit[1], direction)
        if (point && point.blockId === neighbor.blockId && point.slot === neighbor.slot && this.#ports.bridge.validPoint(point)) select(point)
      }
    }
    this.#ports.scheduleViewport()
    return true
  }
}
