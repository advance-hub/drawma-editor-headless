import type { EditPlan } from '../commands.ts'
import type { Commit, DocumentReader, Operation, Point, Run } from '../core/index.ts'
import type { HistorySelection } from '../history/index.ts'
import type { BrowserEditOptions, BrowserRuntimeOptions, EditorRuntime } from './editor-runtime.ts'
import type { CommandRouter, SelectionCommand } from './command-router.ts'
import {
  duplicateCurrentBlock, replaceRanges, replaceSelection, samePoint,
  type BrowserEdit, type LogicalSelection,
} from './editing.ts'
import type { FormatController } from './format-controller.ts'
import type { SelectionController } from './selection-controller.ts'

type TypingAction = 'insertText' | 'deleteContentBackward' | 'deleteContentForward'
type EditHost = Pick<EditorRuntime, 'engine' | 'host' | 'getSlotElement'>
const typingPauseMs = 750
// 同一会话可能先后挂载不同视图，分组编号不能在重新挂载后复用。
let typingSequence = 0

interface EditPorts {
  readonly router: CommandRouter
  multiple(): boolean
  readonly fallback: BrowserRuntimeOptions['execute']
  options(): BrowserRuntimeOptions
  disposed(): boolean
  paused(): boolean
  composing(): boolean
  selections(): SelectionController
  formatting(): FormatController
  nativeSelection(): LogicalSelection | undefined
  newId(): string
}

/** 负责浏览器本地写入、键入合并和历史定位。操作计划与持久历史由路由和会话分别持有。 */
export class EditController {
  readonly #editor: EditHost
  readonly #ports: EditPorts
  readonly #engine: DocumentReader
  #local = false
  #typing?: { action: TypingAction; group: string; after: Point; revision: number; time: number }

  constructor(editor: EditHost, ports: EditPorts) {
    this.#editor = editor
    this.#engine = editor.engine
    this.#ports = ports
  }

  get local() { return this.#local }

  endTyping = (): void => { this.#typing = undefined }

  execute = (operations: readonly Operation[], options?: BrowserEditOptions): Commit => {
    if (this.#ports.paused()) throw new Error('正文显示未能恢复，已暂停编辑。')
    const settings = this.#ports.options()
    const write = settings.execute ?? this.#ports.fallback
    if (this.#ports.disposed() || settings.readOnly || !write) throw new Error('Drawma editor is read-only')
    this.endTyping()
    const previous = this.#local
    this.#local = true
    try { return write(operations, options) }
    finally { this.#local = previous }
  }

  applyExtension(plan: EditPlan | undefined): boolean {
    const engine = this.#engine
    if (!plan?.ops.length || plan.documentId !== engine.documentId || plan.epoch !== engine.epoch ||
        plan.engineGeneration !== engine.engineGeneration || plan.revision !== engine.revision) return false
    this.execute(plan.ops, { selectionBefore: this.#ports.selections().stored })
    return true
  }

  #canRestore(): boolean {
    return !this.#ports.disposed() && !this.#ports.options().readOnly && !this.#ports.paused() && !this.#ports.composing()
  }

  history(direction: 'undo' | 'redo'): void {
    if (!this.#canRestore()) return
    this.endTyping()
    const result = this.#ports.options()[direction]?.()
    if (result?.kind !== 'applied' || !result.selection) return
    // 宿主执行历史、聚焦正文时都可能同步切换权限、卸载视图或应用下一笔远端修改。
    const current = () => this.#canRestore() && this.#engine.revision === result.commit.localRevision
    if (!current()) return
    this.#editor.host.focus({ preventScroll: true })
    if (!current()) return
    const { anchor, focus, exitMark } = result.selection
    this.#ports.selections().reveal({ anchor, focus })
    if (exitMark && samePoint(anchor, focus) && current()) this.#ports.formatting().exitMark(focus, exitMark)
  }

  apply = (edit: BrowserEdit & { exitMark?: HistorySelection['exitMark'] }, selectionBefore?: LogicalSelection,
    typing?: TypingAction): void => {
    const formatting = this.#ports.formatting()
    const selections = this.#ports.selections()
    const marks = formatting.typingMarks
    const focus = selections.stored?.focus
    const time = performance.now()
    const current = this.#typing
    const selectionAfter = { anchor: edit.cursor, focus: edit.cursor }
    // 只有同一文本槽里连续发生的同类输入合为一次撤销。
    const group = typing && selectionBefore && edit.operations.length === 1 && edit.operations[0]?.kind === 'text.delta'
      ? current?.action === typing && current.revision === this.#engine.revision && time - current.time <= typingPauseMs &&
        samePoint(current.after, selectionBefore.focus) ? current.group : `typing-${++typingSequence}`
      : undefined
    const commit = edit.operations.length && this.execute(edit.operations, { group, selectionBefore,
      selectionAfter: edit.exitMark ? { ...selectionAfter, exitMark: edit.exitMark } : selectionAfter })
    selections.set(selectionAfter)
    if (typing && group && commit) this.#typing = { action: typing, group, after: edit.cursor, revision: commit.localRevision, time }
    if (edit.exitMark) formatting.exitMark(edit.cursor, edit.exitMark, marks)
    else formatting.restoreTyping(marks, focus, edit.cursor)
  }

  replace = (selection: LogicalSelection, lines: readonly (readonly Run[])[], typing?: TypingAction, before = selection): void => {
    this.apply(replaceSelection(this.#engine, selection, lines, this.#ports.newId), before, typing)
  }

  replaceMultiple = (ranges: readonly LogicalSelection[], lines: readonly (readonly Run[])[]): void => {
    if (!ranges.length) return
    const before = this.#ports.nativeSelection() ?? ranges[0]
    this.apply(replaceRanges(this.#engine, ranges, lines, this.#ports.newId), before)
  }

  changeListDepth = (selection: LogicalSelection, direction: -1 | 1) =>
    this.runSelection({ type: 'changeListDepth', direction }, selection)

  runSelection(command: SelectionCommand, explicit?: LogicalSelection): boolean {
    if (!this.#canRestore() || this.#ports.multiple()) return false
    const selections = this.#ports.selections()
    const selection = explicit ?? selections.current()
    if (!selection) return false
    const revision = this.#engine.revision
    const settings = this.#ports.options()
    const current = () => this.#canRestore() && settings === this.#ports.options() && revision === this.#engine.revision
    const edit = this.#ports.router.planSelection(selection, command, current)
    if (!edit || !current()) return false
    if (!edit.operations.length) return true
    const commit = this.execute(edit.operations, { selectionBefore: selection, selectionAfter: edit.selection })
    // 本次事务已经成功。若其间另有提交或撤权，不再按旧坐标覆盖选区。
    const canReveal = () => this.#canRestore() && commit.localRevision === this.#engine.revision
    if (!canReveal() || !selections.set(edit.selection) || !canReveal()) return true
    const { blockId, slot } = edit.selection.focus
    this.#editor.getSlotElement(blockId, slot)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    return true
  }

  duplicate = (selection: LogicalSelection): void => {
    const settings = this.#ports.options()
    const revision = this.#engine.revision
    const edit = duplicateCurrentBlock(this.#engine, selection, this.#ports.newId, settings.adapters?.remapDuplicateAttrs)
    if (!edit || !this.#canRestore() || settings !== this.#ports.options() || revision !== this.#engine.revision) return
    const after = { anchor: edit.cursor, focus: edit.cursor }
    this.execute(edit.operations, { selectionBefore: selection, selectionAfter: after })
    this.#ports.selections().reveal(after)
  }
}
