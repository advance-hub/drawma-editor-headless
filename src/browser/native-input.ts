import type { Operation, Run } from '../core/index.ts'
import type { BlockProjection, BlockView } from './block-projection.ts'
import type { CompositionController } from './composition-controller.ts'
import { nativeText, objectReplacement, type SlotView } from './dom-slot.ts'
import { adjacentPoint, deltaForRange, orderedSelection, samePoint, selectedBlockIds, textDifference, type LogicalSelection } from './editing.ts'
import type { EditorRuntime } from './editor-runtime.ts'
import type { FormatController } from './format-controller.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { TextProjection } from './text-projection.ts'

export interface NativeRange {
  readonly selection: LogicalSelection
  readonly before: LogicalSelection
  readonly input: Pick<InputEvent, 'inputType' | 'data'>
  current(): boolean
}

interface NativeInputPorts {
  readonly blocks: Pick<BlockProjection, 'views' | 'patchText'>
  readonly bridge: Pick<SelectionBridge, 'nativeSelection'>
  readonly projection: Pick<TextProjection, 'readNativeEdit' | 'restoreNativeEdit' | 'repairAfterComposition' | 'canReadOffsets'>
  readonly composition: Pick<CompositionController, 'retainNativeDraft'>
  readonly formatting: Pick<FormatController, 'textWithMarks'>
  commitNative(op: Operation, after?: LogicalSelection, before?: LogicalSelection): void
  replace(selection: LogicalSelection, lines: readonly (readonly Run[])[], typing?: 'insertText', before?: LogicalSelection): void
  storedSelection(): LogicalSelection | undefined
  writeGuard(): () => boolean
  repairNativeStructure(): void
  restore(): void
}

export function captureNativeRange(editor: Pick<EditorRuntime, 'engine'>, ports: NativeInputPorts,
  selection: LogicalSelection, before: LogicalSelection, { inputType, data }: InputEvent): NativeRange {
  const { anchor, focus } = selection
  const writable = ports.writeGuard()
  const revision = editor.engine.revision
  // 单槽更正仍允许别处的远端更新。跨段则还需要保证中间块、合并关系和两个端点都没有变化。
  const buffer = anchor.blockId === focus.blockId && anchor.slot === focus.slot
    ? editor.engine.getText(focus.blockId, focus.slot) : undefined
  return { selection, before, input: { inputType, data }, current: () => writable() && (buffer
    ? editor.engine.getText(focus.blockId, focus.slot) === buffer : editor.engine.revision === revision) }
}

function readSlot(slot: SlotView, deleting: boolean): string {
  const { element } = slot
  // 删除最后一个字符时浏览器可能留下裸 br。显式换行输入仍按原生换行读取。
  if (deleting && element.childNodes.length === 1 && element.firstChild?.nodeName === 'BR') return ''
  return nativeText(element)
}

/** 跨槽原生编辑可能把末段的尾文搬进首段。先核对两侧未选文字，再按原逻辑范围提交。 */
export function reconcileNativeRange(editor: Pick<EditorRuntime, 'engine' | 'host'>, ports: NativeInputPorts,
  event: InputEvent, range: NativeRange | undefined, repairOnly: boolean): boolean {
  const before = range?.selection ?? ports.storedSelection()
  if (!before) return false
  const deleting = event.inputType?.startsWith('delete')
  if (!deleting && event.inputType !== 'insertText' && event.inputType !== 'insertReplacementText') return false
  const { anchor, focus } = before
  let selection = before
  if (anchor.blockId === focus.blockId && anchor.slot === focus.slot) {
    // 折叠光标只在段首退格或段尾删除时可能跨块。不能越过中间没有文字槽的图片等节点。
    if (!deleting || !samePoint(anchor, focus)) return false
    const back = event.inputType === 'deleteContentBackward'
    if (!back && event.inputType !== 'deleteContentForward') return false
    const boundary = back ? 0 : editor.engine.getText(focus.blockId, focus.slot)?.length
    if (focus.offset !== boundary) return false
    const other = adjacentPoint(editor.engine, focus, back ? -1 : 1)
    const parent = editor.engine.getParent(focus.blockId)
    if (!other || !parent || parent !== editor.engine.getParent(other.blockId) ||
        editor.engine.getChildRank(parent, focus.blockId)! + (back ? -1 : 1) !== editor.engine.getChildRank(parent, other.blockId)) return false
    selection = { anchor: focus, focus: other }
  }
  const [start, end] = orderedSelection(editor.engine, selection)
  const first = ports.blocks.views.get(start.blockId)?.slots.get(start.slot)
  const last = ports.blocks.views.get(end.blockId)?.slots.get(end.slot)
  if (!first || !last) return false
  const left = editor.host.contains(first.element)
  const right = editor.host.contains(last.element)
  if (selection !== before && left && right) return false
  const a = editor.engine.getText(start.blockId, start.slot)!.plainText()
  const b = editor.engine.getText(end.blockId, end.slot)!.plainText()
  const head = left ? readSlot(first, deleting) : ''
  const tail = right ? readSlot(last, deleting) : ''
  // 没有 beforeinput 时需要段落确被合并或两端同时变化，不能凭旧选区吞掉下一次单槽输入。
  if (!range && !repairOnly && left && right && (head === a || tail === b)) return false
  // 只检查当前选区。浏览器有时仅移除了中间块，两端的文字仍与原文相同。
  const detached: BlockView[] = []
  const missing = (view: BlockView) => !editor.host.contains(view.element) ||
    [...view.slots.values()].some(slot => !view.element.contains(slot.element))
  let changed = head !== a || tail !== b
  for (const id of selectedBlockIds(editor.engine, start, end)) {
    const view = ports.blocks.views.get(id)
    if (!view) continue
    if (missing(view)) detached.push(view)
    for (const slot of view.slots.values()) {
      if (slot === first || slot === last || ports.projection.canReadOffsets(slot)) continue
      const buffer = editor.engine.getText(id, slot.name)
      if (buffer && readSlot(slot, deleting) !== buffer.plainText()) changed = true
      ports.projection.repairAfterComposition(slot, buffer)
    }
  }
  if (!changed && !detached.length) return false
  const native = head + tail
  const prefix = a.slice(0, start.offset)
  const suffix = b.slice(end.offset)
  const text = native.slice(prefix.length, native.length - suffix.length)
  const matches = native === prefix + text + suffix && (deleting ? !text : event.data === null || event.data === text)
  ports.blocks.patchText(first, true)
  ports.blocks.patchText(last, true)
  try {
    if (!repairOnly && matches && !text.includes(objectReplacement) && (!range || range.current())) {
      const lines = text ? [[ports.formatting.textWithMarks(selection, text)]] : []
      ports.replace(selection, lines, undefined, range?.before ?? before)
    } else ports.restore()
  } finally {
    // 合并成功时正常投影已经移除退役视图。拒绝提交或禁止合并时不能遗失仍属于文档的节点。
    if (detached.some(view => ports.blocks.views.get(view.id) === view && missing(view))) ports.repairNativeStructure()
  }
  return true
}

/** 浏览器已先行修改 DOM。读取差异后先还原投影，让提交仍从模型对应的节点开始。 */
export function reconcileNativeSlot(editor: Pick<EditorRuntime, 'engine' | 'setSelection'>, ports: NativeInputPorts,
  slot: SlotView, repairOnly: boolean, type = '', range?: NativeRange): void {
  const { blockId, name } = slot
  // 远端换块可保留 ID 和槽名。旧节点的内容不能参与新槽的差异计算。
  if (ports.blocks.views.get(blockId)?.slots.get(name) !== slot) return
  const buffer = editor.engine.getText(blockId, name)
  if (repairOnly) {
    // 只读或已结束的组合输入只恢复投影，迟到的 DOM 写入不能进入正文。
    ports.projection.repairAfterComposition(slot, buffer)
    ports.restore()
    return
  }
  if (!buffer) return
  const active = ports.bridge.nativeSelection(false)
  const elsewhere = active && (active.anchor.blockId !== blockId || active.anchor.slot !== name) &&
    (active.focus.blockId !== blockId || active.focus.slot !== name)
  const prior = elsewhere ? active : range?.before ?? ports.storedSelection()
  const exact = ports.projection.readNativeEdit(slot, buffer)
  if (exact) {
    ports.projection.restoreNativeEdit(slot, exact.original)
    if (exact.delta.length) ports.commitNative({ kind: 'text.delta', id: blockId, slot: name, delta: exact.delta }, active, prior)
    if (!active || !editor.setSelection(active)) ports.restore()
    return
  }

  const before = buffer.plainText()
  const native = readSlot(slot, type.startsWith('delete'))
  const change = textDifference(before, native)
  ports.blocks.patchText(slot, true)
  if (!change || (range && !range.current())) return ports.restore()
  const anchor = { blockId, slot: name, offset: change.from, assoc: 1 } as const
  if (change.text.includes(objectReplacement)) {
    // 结构已改变，单靠占位符无法还原原子的身份。
    ports.composition.retainNativeDraft(anchor, before, native)
    return ports.restore()
  }
  const selection = { anchor, focus: { ...anchor, offset: change.to } }
  const run = ports.formatting.textWithMarks(selection, change.text)
  // 自动更正可能重建非活动槽，不能把用户的光标和撤销位置一起移到替换词处。
  if (elsewhere) {
    const delta = deltaForRange(change.from, change.to, [run])
    ports.commitNative({ kind: 'text.delta', id: blockId, slot: name, delta }, active, active)
    if (!editor.setSelection(active)) ports.restore()
  } else ports.replace(selection, [[run]], undefined, prior)
}
