import type { RuntimeServices } from './runtime-services.ts'
import type { BlockProjection, BlockView } from './block-projection.ts'
import { BoundaryEditing } from './boundary-editing.ts'
import { ClipboardController } from './clipboard-controller.ts'
import type { CommandRouter } from './command-router.ts'
import type { CompositionController } from './composition-controller.ts'
import { DragController } from './drag-controller.ts'
import type { EditController } from './edit-controller.ts'
import type { EditorRuntime } from './editor-runtime.ts'
import type { FormatController } from './format-controller.ts'
import { InputController } from './input-controller.ts'
import { KeyboardController } from './keyboard-controller.ts'
import type { RuntimeConfiguration } from './runtime-configuration.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { SelectionController } from './selection-controller.ts'
import type { TableController } from './table-controller.ts'
import type { TextProjection } from './text-projection.ts'
import type { ViewportController } from './viewport-controller.ts'

type NativeEditor = Pick<EditorRuntime, 'host' | 'engine' | 'setSelection' | 'formatBlocks' | 'toggleMark' |
  'toggleList' | 'applyHistory' | 'clearFormatting' | 'prepareLink' | 'revealPoint' | 'getSlotElement' | 'getMountedElement'>

interface NativeEditingPorts extends Pick<RuntimeServices, 'fill'> {
  readonly config: RuntimeConfiguration
  readonly edits: EditController
  readonly router: CommandRouter
  readonly blocks: Pick<BlockProjection, 'views' | 'viewNodes' | 'patchText'>
  readonly projection: TextProjection
  readonly viewport: Pick<ViewportController<BlockView>, 'active' | 'spacers' | 'schedule'>
  readonly bridge: SelectionBridge
  readonly selections: Pick<SelectionController, 'stored' | 'current' | 'reveal' | 'prepareComposition' | 'restore'>
  readonly table: TableController
  readonly composition: CompositionController
  readonly formatting: FormatController
  blocked(writing: boolean): boolean
  ignores(event: Event): boolean
  font(): string | undefined
  fontScope(): string | undefined
  topLevel(id: string): string | undefined
  repairNativeStructure(): void
  invalidateInlineEdits(): void
}

/** 共享事件判断和原生数据转换。这里只装配控制器，监听器仍由宿主统一绑定、释放。 */
export function nativeEditing(editor: NativeEditor, ports: NativeEditingPorts) {
  const { engine, host } = editor
  const { config, edits, router, blocks, projection, viewport, bridge, selections,
    table, composition, formatting, blocked, ignores, font, fontScope } = ports
  const apple = /Mac|iPhone|iPad|iPod/.test(config.document.defaultView?.navigator.platform ?? '')
  const selection = () => selections.current()
  const scheduleViewport = () => viewport.schedule()
  const showSlot = (id: string, slot?: string) =>
    editor.getSlotElement(id, slot)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  // 复制可以读取只读内容。拖放、剪切和粘贴在当前组合输入结束前不能写入。
  const rejectEvent = (event: Event, writing: boolean) =>
    (writing && !!config.current().readOnly) || ignores(event) || (writing && !!composition.slot)

  // 空文档粘贴和键盘续段都回到输入控制器。事件在控制器全部就绪后才会绑定。
  const clipboard = new ClipboardController(engine, config.document, bridge, {
    fill: ports.fill,
    clipboardBlock: config.current().clipboardBlock,
    textStyles: config.current().adapters?.textStyles,
    transfer: () => config.current().clipboardTransfer,
    writeGuard: () => config.writeGuard(blocked),
    blocked: rejectEvent,
    selection: () => selections.stored,
    tableLine: () => table.line,
    clearTableLine: () => table.clearSelection(false),
    font, fontScope,
    newId: config.newId,
    apply: edits.apply,
    showCell: showSlot,
    exitLink: end => formatting.exitLink(end),
    insertIntoEmpty: lines => input.insertIntoEmpty(lines),
    replace: (range, lines, ranges) => ranges ? edits.replaceMultiple(ranges, lines) : edits.replace(range, lines),
    fail: config.fail,
  })
  const boundary = new BoundaryEditing(engine, {
    canExit: config.current().adapters?.canExit,
    bridge, formatting, selection, showSlot,
    newId: config.newId,
    apply: edits.apply,
    remove: (range, before, typing) => edits.replace(range, [], typing, before),
    replaceMultiple: edits.replaceMultiple,
    changeListDepth: edits.changeListDepth,
    canRetype: config.canRetype,
    revealPoint: point => editor.revealPoint(point),
    focus: () => selections.stored?.focus,
    topLevel: ports.topLevel,
    startParagraph: () => input.insertIntoEmpty([[]]),
  })
  const keyboard = new KeyboardController(editor, {
    apple, bridge, table, clipboard, ignores, selection, scheduleViewport,
    options: config.current,
    composing: () => !!composition.slot,
    extension: (id, event, mod) => edits.applyExtension(router.extensionKey(id, event, mod)),
    shortcutBreak: event => !event && table.line
      ? table.clearSelection(false, formatting.textWithMarks(table.line.first, '\n'))
      : boundary.shortcutBreak(event),
    convertAtStart: range => boundary.convertToParagraphAtStart(range),
    indentCode: (range, direction) => edits.runSelection({ type: 'indentCode', direction }, range),
    changeListDepth: edits.changeListDepth,
    hardLineBoundary: (point, direction) => boundary.hardLineBoundary(point, direction),
    viewport: () => viewport.active,
    duplicate: edits.duplicate,
    canRetypeHeading: () => config.canRetype('heading'),
    reveal: (range, block) => selections.reveal(range, block),
    slot: point => blocks.views.get(point.blockId)?.slots.get(point.slot),
    fail: config.fail,
  })
  const drag = new DragController(engine, host, bridge, apple, {
    blocked: event => rejectEvent(event, true),
    hasFont: () => !!(font() || fontScope()),
    textStyles: config.current().adapters?.textStyles,
    moveScope: () => blocked(true) || table.line ? undefined : config.current(),
    selection,
    execute: edits.execute,
    reveal: range => selections.reveal(range),
    mounted: id => editor.getMountedElement(id),
    newId: config.newId, canMoveText: config.canMoveText,
    linesForRanges: (ranges, portable) => clipboard.linesForRanges(ranges, portable),
    fitTransfer: (lines, point) => clipboard.fitTransfer(lines, point),
    transfer: (event, data, range) => clipboard.transfer(event, data, range),
    applyEdit: edits.apply,
    fail: config.fail,
  })
  const input: InputController = new InputController(editor, {
    bridge, blocks, projection, router, boundary, clipboard, table, formatting, composition,
    ignores, selection, keyboard, scheduleViewport,
    storedSelection: () => selections.stored,
    writeGuard: () => config.writeGuard(blocked),
    repairNativeStructure: ports.repairNativeStructure,
    spacers: () => viewport.spacers,
    options: config.current, newId: config.newId,
    invalidateInlineEdits: ports.invalidateInlineEdits,
    prepareComposition: range => selections.prepareComposition(range),
    endTyping: edits.endTyping,
    apply: edits.apply,
    replace: edits.replace,
    replaceMultiple: edits.replaceMultiple,
    commitNative: (op, after, before = selections.stored) => edits.execute([op], { selectionBefore: before, selectionAfter: after }),
    restore: () => selections.restore(),
    fail: config.fail,
  })
  return { input, keyboard, clipboard, drag }
}
