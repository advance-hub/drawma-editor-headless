import type { Operation, Point, Run } from '../core/index.ts'
import type { HistorySelection } from '../history/index.ts'
import type { BlockProjection } from './block-projection.ts'
import type { BoundaryEditing } from './boundary-editing.ts'
import type { ClipboardController } from './clipboard-controller.ts'
import { checkedClipboardText } from './clipboard.ts'
import { formatIntent, type CommandRouter } from './command-router.ts'
import type { CompositionController } from './composition-controller.ts'
import { nativeText, type SlotView } from './dom-slot.ts'
import { samePoint, type BrowserEdit, type LogicalSelection } from './editing.ts'
import type { BrowserRuntimeOptions, EditorRuntime } from './editor-runtime.ts'
import type { KeyboardController } from './keyboard-controller.ts'
import type { FormatController } from './format-controller.ts'
import { captureNativeRange, reconcileNativeRange, reconcileNativeSlot, type NativeRange } from './native-input.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { TableController } from './table-controller.ts'
import type { TextProjection } from './text-projection.ts'

const lineDeletionTypes = new Set([
  'deleteHardLineBackward', 'deleteHardLineForward', 'deleteSoftLineBackward', 'deleteSoftLineForward', 'deleteEntireSoftLine',
])

type InputEditor = Pick<EditorRuntime, 'host' | 'engine' | 'setSelection' | 'formatBlocks' | 'toggleMark' |
  'toggleList' | 'applyHistory' | 'clearFormatting'>

interface InputPorts {
  readonly bridge: SelectionBridge
  readonly blocks: Pick<BlockProjection, 'views' | 'viewNodes' | 'patchText'>
  readonly projection: TextProjection
  readonly router: CommandRouter
  readonly boundary: BoundaryEditing
  readonly clipboard: ClipboardController
  readonly table: TableController
  readonly formatting: FormatController
  readonly composition: CompositionController
  spacers(): readonly HTMLElement[]
  options(): BrowserRuntimeOptions
  newId(): string
  ignores(event: Event): boolean
  selection(): LogicalSelection | undefined
  readonly keyboard: Pick<KeyboardController, 'beginComposition' | 'endComposition'>
  invalidateInlineEdits(): void
  prepareComposition(selection: LogicalSelection): void
  scheduleViewport(): void
  endTyping(): void
  apply(edit: BrowserEdit & { exitMark?: HistorySelection['exitMark'] }, before?: LogicalSelection): void
  replace(selection: LogicalSelection, lines: readonly (readonly Run[])[], typing?: 'insertText', before?: LogicalSelection): void
  replaceMultiple(selections: readonly LogicalSelection[], lines: readonly (readonly Run[])[]): void
  commitNative(op: Operation, after?: LogicalSelection, before?: LogicalSelection): void
  storedSelection(): LogicalSelection | undefined
  writeGuard(): () => boolean
  repairNativeStructure(): void
  restore(): void
  fail(error: unknown): void
}

/** 不可取消的 beforeinput 和后续 input 可能指向不同的 DOM 节点，目标槽只供这一次回写使用。 */
export class InputController {
  readonly #editor: InputEditor
  readonly #ports: InputPorts
  #nativeTarget?: SlotView
  #nativeRange?: NativeRange
  #rejected?: NativeRange['input']
  #confirming?: SlotView
  #nativeHistory?: { type: string; revision: number; options: BrowserRuntimeOptions; slot?: SlotView }

  constructor(editor: InputEditor, ports: InputPorts) {
    this.#editor = editor
    this.#ports = ports
  }

  get confirming(): SlotView | undefined { return this.#confirming }
  get nativeTarget(): SlotView | undefined { return this.#nativeTarget }
  clearNativeTarget(revoked = false): void {
    // 撤权后只留一次性事件标识，不再持有旧视图或写入端。
    this.#rejected = revoked ? this.#nativeRange?.input : undefined
    this.#nativeTarget = undefined
    this.#nativeRange = undefined
  }

  readonly compositionStart = (event: CompositionEvent): void => {
    if (this.#ports.options().readOnly || this.#ports.ignores(event) || this.#ports.composition.slot) return
    this.#beginComposition(this.#activeSelection())
  }

  #beginComposition(selection: LogicalSelection | undefined): void {
    this.#ports.invalidateInlineEdits()
    const cells = selection && this.#ports.table.prepareCellComposition()
    if (!cells) this.#ports.table.showLine(undefined)
    this.#ports.endTyping()
    this.#ports.keyboard.beginComposition()
    if (!selection) {
      // 空文档没有文本槽。浏览器暂时管理根内的候选，确认时才创建第一个段落。
      if (!this.#editor.engine.getChildCount(this.#editor.engine.rootId)) {
        this.clearNativeTarget()
        this.#ports.composition.startEmpty(this.#editor.host)
      }
      return
    }
    const focus = selection.focus
    const slot = this.#ports.blocks.views.get(focus.blockId)?.slots.get(focus.slot)
    const before = this.#editor.engine.getText(focus.blockId, focus.slot)?.plainText()
    if (!slot || before === undefined) return
    this.#ports.prepareComposition(selection)
    this.clearNativeTarget()
    this.#ports.composition.start(slot, selection, before, { cells })
    this.#ports.scheduleViewport()
  }

  readonly compositionUpdate = (event: CompositionEvent): void => {
    if (this.#ports.options().readOnly || this.#ports.ignores(event)) return
    // 部分输入法省略开始事件。中断后迟到的候选不能在新位置重新开始。
    if (!this.#ports.composition.slot && !this.#ports.composition.interrupted) this.#beginComposition(this.#ports.bridge.nativeSelection())
    this.#ports.composition.update(event.data)
  }

  readonly compositionEnd = (event: CompositionEvent): void => {
    if (this.#ports.ignores(event)) return
    if (this.#ports.composition.finish(event.data, {
      patch: slot => {
        if (slot.element === this.#editor.host) this.#editor.host.replaceChildren()
        else if (this.#ports.projection.canKeepComposition(slot, this.#editor.engine.getText(slot.blockId, slot.name))) this.#confirming = slot
        else this.#ports.projection.repairAfterComposition(slot, this.#editor.engine.getText(slot.blockId, slot.name))
      },
      replace: (selection, run, before) => this.#ports.replace(selection, [[run]], undefined, before),
      insertFirst: text => {
        if (!this.insertIntoEmpty([[{ text }]])) throw new Error('Drawma editor has no empty document to receive composition')
      },
      textWithMarks: (selection, text) => this.#ports.formatting.textWithMarks(selection, text),
      restoreSelection: () => {
        // 提交拒绝、冲突或无实际修改时不会投影，恢复光标前仍需清理原生候选。
        const pending = this.#confirming
        this.#confirming = undefined
        if (pending && !this.#ports.projection.canReadOffsets(pending)) {
          this.#ports.projection.repairAfterComposition(pending, this.#editor.engine.getText(pending.blockId, pending.name))
        }
        this.#ports.restore()
      },
    })) {
      this.#ports.keyboard.endComposition(event.timeStamp)
      this.#ports.scheduleViewport()
    }
  }

  #activeSelection(): LogicalSelection | undefined {
    // 触屏键盘可能临时收起选区。只有不存在原生范围时才可使用缓存，跨宿主的范围不能回退。
    const { bridge } = this.#ports
    return bridge.hasNativeRange() ? bridge.nativeSelection() : this.#ports.selection()
  }

  #selectionFor(event: InputEvent, fallback: LogicalSelection | undefined): LogicalSelection | undefined {
    const range = event.getTargetRanges?.()[0]
    if (range) {
      const anchor = this.#ports.bridge.pointFrom(range.startContainer, range.startOffset, 1)
      const focus = this.#ports.bridge.pointFrom(range.endContainer, range.endOffset, -1)
      if (anchor && focus && this.#ports.bridge.validPoint(anchor) && this.#ports.bridge.validPoint(focus)) return { anchor, focus }
      if (event.inputType === 'insertReplacementText') return
    }
    return fallback
  }

  #startEmpty(inputType: string, text: string, native = false): boolean {
    if (!['insertText', 'insertReplacementText', 'insertParagraph', 'insertLineBreak'].includes(inputType) ||
      this.#editor.engine.getChildCount(this.#editor.engine.rootId)) return false
    if (native) this.#editor.host.replaceChildren()
    return this.insertIntoEmpty([text ? [{ text }] : []])
  }

  insertIntoEmpty(lines: readonly (readonly Run[])[]): boolean {
    if (!lines.length || this.#editor.engine.getChildCount(this.#editor.engine.rootId)) return false
    const operations: Operation[] = []
    let cursor: Point
    for (const line of lines) {
      const id = this.#ports.newId()
      operations.push({
        kind: 'block.insert', record: { id, type: 'paragraph', attrs: {} }, parent: this.#editor.engine.rootId, before: null,
        initialText: line,
      })
      cursor = { blockId: id, slot: 'body', offset: line.reduce((length, item) => length + ('text' in item ? item.text.length : 1), 0), assoc: 1 }
    }
    this.#ports.apply({ operations, cursor: cursor! })
    return true
  }

  beforeInput = (event: InputEvent): void => {
    if (this.#ports.options().readOnly) return
    if (this.#ports.ignores(event)) return
    this.clearNativeTarget()
    const type = event.inputType
    this.#nativeHistory = undefined
    // 显式选格的剪切只能由已确认写入剪贴板的 cut 事件提交。
    if (type === 'deleteByCut' && this.#ports.table.line) {
      event.preventDefault()
      return
    }
    if (this.#ports.composition.slot) {
      this.#ports.composition.observeNativeInput(type)
      if (type === 'insertCompositionText') this.#ports.composition.observeCandidate(event.data)
      return
    }
    if (type === 'insertCompositionText' || event.isComposing) {
      if (this.#ports.composition.interrupted) event.preventDefault()
      else if (type === 'insertCompositionText' && event.isComposing) {
        this.#beginComposition(this.#ports.bridge.nativeSelection())
        this.#ports.composition.observeCandidate(event.data)
      }
      return
    }
    if (type === 'historyUndo' || type === 'historyRedo') {
      this.#ports.endTyping()
      if (event.cancelable) {
        event.preventDefault()
        try { this.#editor.applyHistory(type === 'historyUndo' ? 'undo' : 'redo') }
        catch (error) { this.#ports.fail(error) }
      } else {
        this.#nativeHistory = { type, revision: this.#editor.engine.revision, options: this.#ports.options(),
          slot: this.#ports.bridge.nativeFocusSlot() }
      }
      return
    }
    const deleting = type.startsWith('delete')
    const characterDelete = type === 'deleteContentBackward' || type === 'deleteContentForward' || type === 'deleteContent'
    const wordDelete = type === 'deleteWordBackward' || type === 'deleteWordForward'
    if (!characterDelete && type !== 'insertText') this.#ports.endTyping()
    // Firefox 的删除目标范围可能只覆盖 ZWJ 字素的一部分。WebKit 在文本节点原位增长后也可能报告旧的键入范围。
    // 普通键入和字素删除优先使用当前选区，自动更正及其它替换继续用浏览器指定的目标范围。
    const current = this.#activeSelection()
    // 沿用 Slate 的删除语义。用户展开的选区优先，折叠时词和行删除可以采用浏览器报告的范围。
    const selectedDelete = current && !samePoint(current.anchor, current.focus)
    // WebKit 在末尾换行的占位符旁可能报告上一行的目标位置。回车和键入都按当前原生光标执行。
    const insertionAt = type === 'insertText' || type === 'insertParagraph' || type === 'insertLineBreak'
      ? current : undefined
    const multiple = type === 'insertFromDrop' ? undefined : this.#ports.table.line?.ranges() ?? this.#ports.bridge.nativeRanges()
    const selection = multiple ? multiple[0] : (deleting && (characterDelete || selectedDelete) ? current : insertionAt) ??
      this.#selectionFor(event, current)
    if (!multiple && ((!current && this.#ports.bridge.hasNativeRange()) || (!selection && type === 'insertReplacementText')) &&
        this.#editor.engine.getChildCount(this.#editor.engine.rootId)) {
      event.preventDefault()
      if (!event.cancelable) this.#rejected = { inputType: type, data: event.data }
      return
    }
    if (!event.cancelable) {
      const focus = selection?.focus
      this.#nativeTarget = focus && this.#ports.blocks.views.get(focus.blockId)?.slots.get(focus.slot)
      if (selection && !multiple) {
        this.#nativeRange = captureNativeRange(this.#editor, this.#ports, selection, current ?? selection, event)
      }
      return
    }
    try {
      // 一些原生编辑入口只提供 InputEvent 的传输数据。取消了 paste/drop 的浏览器不会再触发这里。
      if (this.#ports.clipboard.beforeInput(event, selection, multiple)) return
      if (multiple && deleting) {
        event.preventDefault()
        if (!this.#ports.table.clearSelection(characterDelete)) this.#ports.replaceMultiple(multiple, [])
        return
      }
      if (multiple && !selection) {
        event.preventDefault()
        return
      }
      let data = event.data
      if (type === 'insertReplacementText' && event.dataTransfer) {
        // 自动更正可以只通过 DataTransfer 提供替换词。纯文本替换继承目标范围的格式。
        const plain = event.dataTransfer.getData('text/plain')
        if (plain || event.dataTransfer.types.includes('text/plain')) {
          event.preventDefault()
          data = checkedClipboardText(plain).toWellFormed()
        } else if (data === null) {
          this.#ports.clipboard.transfer(event, event.dataTransfer, selection, false, multiple)
          return
        }
      }
      if (!selection) {
        if (this.#startEmpty(type, data ?? '')) event.preventDefault()
        return
      }
      const intent = formatIntent(type)
      if (intent) {
        event.preventDefault()
        switch (intent.kind) {
          case 'list': this.#editor.toggleList(intent.ordered); break
          case 'align': this.#editor.formatBlocks({ type: 'align', align: intent.align }); break
          case 'clear': this.#editor.clearFormatting(); break
          case 'mark': this.#editor.toggleMark(intent.mark); break
        }
        return
      }
      if (event.inputType === 'insertText' || event.inputType === 'insertReplacementText' || event.inputType === 'insertFromYank') {
        if (data === null) return
        event.preventDefault()
        const typing = event.inputType === 'insertText' && samePoint(selection.anchor, selection.focus) ? 'insertText' : undefined
        if (typing && !multiple) {
          const options = this.#ports.options()
          const revision = this.#editor.engine.revision
          if (options.input?.text(selection, data)) {
            this.#ports.endTyping()
            return
          }
          if (options !== this.#ports.options() || revision !== this.#editor.engine.revision) return
          const shortcut = this.#ports.router.shortcut(selection, data, this.#ports.formatting.typingMarks)
          // 宿主在签发转换权限或生成编号时可能替换写入端，旧光标不能再次消费标记。
          if (options !== this.#ports.options() || revision !== this.#editor.engine.revision) return
          if (shortcut) {
            this.#ports.apply(shortcut, selection)
            return
          }
        }
        const run = this.#ports.formatting.textWithMarks(selection, data)
        if (this.#ports.table.line) this.#ports.table.clearSelection(false, run)
        else if (multiple) this.#ports.replaceMultiple(multiple, [[run]])
        // 自动更正的目标范围没有方向，也可能不在用户光标处。历史记录使用更正前的真实选区。
        else this.#ports.replace(selection, [[run]], typing, type === 'insertReplacementText' ? current : selection)
      } else if (type === 'insertParagraph' || type === 'insertLineBreak') {
        event.preventDefault()
        if (this.#ports.table.line) {
          const run = type === 'insertParagraph' ? { text: '\n' } : this.#ports.formatting.textWithMarks(selection, '\n')
          this.#ports.table.clearSelection(false, run)
        } else this.#ports.boundary.insertBreak(selection, type === 'insertParagraph', multiple)
      } else if (characterDelete || wordDelete) {
        event.preventDefault()
        this.#ports.boundary.delete(selection, type.endsWith('Backward') ? -1 : 1, wordDelete ? 'word' : 'character', current ?? selection)
      } else if (lineDeletionTypes.has(type)) {
        const range = this.#ports.boundary.lineDeletion(current ?? selection, type, selection)
        if (range) {
          event.preventDefault()
          this.#ports.replace(range, [], undefined, current ?? selection)
        } else {
          const { blockId, slot } = selection.focus
          this.#nativeTarget = this.#ports.blocks.views.get(blockId)?.slots.get(slot)
        }
      } else if (deleting && !samePoint(selection.anchor, selection.focus)) {
        event.preventDefault()
        this.#ports.replace(selection, [], undefined, current ?? selection)
      } else if (type === 'insertLink') {
        event.preventDefault()
        const edit = this.#ports.formatting.prepareLink(selection)
        if (edit && data) edit.apply(data)
        else if (edit) this.#ports.options().onRequestLink?.(edit)
      } else if (event.inputType.startsWith('format') || type === 'insertHorizontalRule') {
        event.preventDefault()
      }
    } catch (error) { this.#ports.fail(error) }
  }

  #resumeCandidate(data: string | null): void {
    if (!this.#editor.engine.getChildCount(this.#editor.engine.rootId)) {
      this.#beginComposition(undefined)
    } else {
      // 缺少开始事件时 DOM 已经变化。仅当原选区能精确还原当前槽里的新增候选时才接管。
      let selection = this.#ports.storedSelection()
      const slot = this.#ports.bridge.nativeFocusSlot()
      if (!slot || !data || this.#ports.table.line) return
      const before = this.#editor.engine.getText(slot.blockId, slot.name)?.plainText()
      const native = nativeText(slot.element)
      if (before === undefined || before === native) return
      const matches = (from: number, to: number) => from >= 0 && from <= to && to <= before.length &&
        native === before.slice(0, from) + data + before.slice(to)
      const inSlot = (point: Point) => point.blockId === slot.blockId && point.slot === slot.name
      if (!selection || !inSlot(selection.anchor) || !inSlot(selection.focus) ||
          !matches(Math.min(selection.anchor.offset, selection.focus.offset), Math.max(selection.anchor.offset, selection.focus.offset))) {
        // selectionchange 可能尚未送达。由候选末尾反推同槽范围，不能用上一次选区覆盖别的块。
        const caret = this.#ports.bridge.nativeSelection(false)
        if (!caret || !samePoint(caret.anchor, caret.focus) || !inSlot(caret.focus)) return
        const from = caret.focus.offset - data.length
        const to = before.length - (native.length - caret.focus.offset)
        if (!matches(from, to)) return
        const anchor = { ...caret.focus, offset: from }
        const focus = { ...caret.focus, offset: to }
        if (!this.#ports.bridge.validPoint(anchor) || !this.#ports.bridge.validPoint(focus)) return
        selection = { anchor, focus }
      }
      this.#beginComposition(selection)
    }
    this.#ports.composition.observeCandidate(data)
  }

  input = (event: InputEvent): void => {
    if (this.#ports.ignores(event)) return
    if (this.#ports.composition.slot) {
      if (event.isComposing && event.inputType === 'insertCompositionText') this.#ports.composition.observeCandidate(event.data)
      return
    }
    const history = this.#nativeHistory
    this.#nativeHistory = undefined
    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      // 系统撤销可能只有 input。先抹掉浏览器的临时回写，再移动会话历史，避免制造一笔相反的新编辑。
      this.clearNativeTarget()
      try {
        const slot = this.#ports.bridge.slotFrom(event.target as Node) ?? this.#ports.bridge.nativeFocusSlot()
        if (history?.slot && history.slot !== slot) reconcileNativeSlot(this.#editor, this.#ports, history.slot, true)
        if (slot) reconcileNativeSlot(this.#editor, this.#ports, slot, true)
        if (this.#ports.options().readOnly || (history && (history.type !== event.inputType ||
            history.revision !== this.#editor.engine.revision || history.options !== this.#ports.options()))) return
        this.#editor.applyHistory(event.inputType === 'historyUndo' ? 'undo' : 'redo')
      } catch (error) { this.#ports.fail(error) }
      return
    }
    if (event.isComposing && !this.#ports.composition.interrupted && !this.#ports.options().readOnly) {
      if (event.inputType === 'insertCompositionText') this.#resumeCandidate(event.data)
      return
    }
    const slot = this.#nativeTarget ?? this.#ports.bridge.slotFrom(event.target as Node) ?? this.#ports.bridge.nativeFocusSlot()
    const range = this.#nativeRange
    const rejected = !!this.#rejected && this.#rejected.inputType === event.inputType &&
      (this.#rejected.data === null || event.data === null || this.#rejected.data === event.data)
    this.clearNativeTarget()
    const compositionInput = event.isComposing || event.inputType === 'insertCompositionText' || event.inputType === 'insertFromComposition'
    try {
      if (rejected && this.#ports.bridge.hasNativeRange() && !this.#ports.bridge.hasNativeSelection()) {
        // 跨宿主时只恢复编辑器内的端点，不能用缓存选区夺回外部焦点。
        const native = this.#editor.host.ownerDocument.getSelection()
        const local = this.#ports.bridge.slotFrom(native?.anchorNode ?? null) ?? this.#ports.bridge.slotFrom(native?.focusNode ?? null)
        if (local) this.#ports.projection.repairAfterComposition(local, this.#editor.engine.getText(local.blockId, local.name))
        return
      }
      const repairOnly = !!this.#ports.options().readOnly || compositionInput || rejected || (!!range && !range.current())
      if (reconcileNativeRange(this.#editor, this.#ports, event, range, repairOnly)) return
      if (!slot) {
        if (compositionInput) {
          const spacers = new Set<Node>(this.#ports.spacers())
          for (const child of [...this.#editor.host.childNodes]) if (!this.#ports.blocks.viewNodes.has(child) && !spacers.has(child)) child.remove()
        } else if (!this.#ports.options().readOnly && !this.#editor.engine.getChildCount(this.#editor.engine.rootId)) {
          const breaking = event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak'
          this.#startEmpty(event.inputType, breaking ? '' : event.data ?? nativeText(this.#editor.host), true)
        }
        return
      }
      reconcileNativeSlot(this.#editor, this.#ports, slot, repairOnly, event.inputType, range)
    } catch (error) {
      if (slot && this.#editor.host.contains(slot.element)) this.#ports.blocks.patchText(slot, true)
      this.#ports.restore()
      this.#ports.fail(error)
    }
  }
}
