import { ClipboardSession } from './clipboard-session.ts'
import { portableRuns } from '../codec/font.ts'
import type { DocumentReader, Point, Run } from '../core/index.ts'
import { selectedBlockLines } from './block-fragment.ts'
import { insertChildren, type ClipboardRenderOptions } from './clipboard-children.ts'
import { copyMixedList, crossesListChildren } from './list-clipboard.ts'
import { clipboardFor, clipboardMime, fitClipboard, readClipboard, writeClipboard, type EditorClipboard } from './clipboard.ts'
import { orderedSelection, samePoint, selectedRanges, type BrowserEdit, type LogicalSelection } from './editing.ts'
import { formatSelection } from './formatting.ts'
import { blockPasteTarget, pasteBlocks } from './block-paste.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import { copyTable, crossesCellChildren, type selectTableLine } from './table-copy.ts'
import { owningCell } from './table-grid.ts'
import { pasteTable } from './table-paste.ts'

type Lines = readonly (readonly Run[])[]
/** 宿主只在原生事件内读取 DataTransfer。异步准备好附件后由运行时复核落点。 */
export interface ClipboardTransfer {
  copy(data: DataTransfer, contents: EditorClipboard): void
  /** 仅在已有表格中，将外部独立表格转换为本编辑器的 v1 表格片段。返回空值保留原路由。 */
  tableFragment?(data: DataTransfer): string | undefined
  block(data: DataTransfer, selection?: LogicalSelection): BrowserEdit | undefined
  prepare(data: DataTransfer, edit: BrowserEdit, commit: (edit: BrowserEdit) => void): void | Promise<void>
}

interface ClipboardPorts extends ClipboardRenderOptions {
  fill?: typeof import('./table-fill.ts').fillTable
  transfer(): ClipboardTransfer | undefined
  writeGuard(): () => boolean
  blocked(event: Event, writing: boolean): boolean
  selection(): LogicalSelection | undefined
  tableLine(): ReturnType<typeof selectTableLine>
  clearTableLine(): boolean
  font(): string | undefined
  fontScope(): string | undefined
  newId(): string
  apply(edit: BrowserEdit, before?: LogicalSelection): void
  showCell(blockId: string): void
  exitLink(end: Point): void
  insertIntoEmpty(lines: Lines): void
  replace(selection: LogicalSelection, lines: Lines, ranges?: readonly LogicalSelection[]): void
  fail(error: unknown): void
}

/** 协调原生剪贴板和传输事件，所有正文修改仍通过宿主会话提交。 */
export class ClipboardController {
  readonly #engine: DocumentReader
  readonly #document: Document
  readonly #selectionBridge: SelectionBridge
  readonly #ports: ClipboardPorts
  readonly session = new ClipboardSession()
  #plainPaste = false

  constructor(engine: DocumentReader, document: Document, bridge: SelectionBridge, ports: ClipboardPorts) {
    this.#engine = engine
    this.#document = document
    this.#selectionBridge = bridge
    this.#ports = { ...ports, session: this.session }
  }

  requestPlainPaste(): void { this.#plainPaste = true }
  clearPlainPaste = (): void => { this.#plainPaste = false }

  #consumePlainPaste(): boolean {
    const plain = this.#plainPaste
    this.clearPlainPaste()
    return plain
  }

  beforeInput(event: InputEvent, selection?: LogicalSelection, ranges?: readonly LogicalSelection[]): boolean {
    const { inputType, dataTransfer } = event
    if (!dataTransfer || !['insertFromPaste', 'insertFromPasteAsQuotation', 'insertFromDrop', 'insertFromYank'].includes(inputType)) return false
    const plain = inputType.startsWith('insertFromPaste') && this.#consumePlainPaste()
    this.transfer(event, dataTransfer, selection, plain, this.#ports.tableLine() ? undefined : ranges)
    return true
  }

  #pasteSelection() {
    return this.#selectionBridge.nativeSelection() ?? this.#ports.selection()
  }

  #copySelection() {
    // 仅在原生选区已清空时沿用逻辑选区，避免把跨宿主范围误认成旧的文字或整行。
    return this.#selectionBridge.hasNativeRange() ? this.#selectionBridge.nativeSelection() : this.#ports.selection()
  }

  #matchesLine(line: NonNullable<ReturnType<typeof selectTableLine>>, active?: LogicalSelection) {
    return active && samePoint(active.anchor, line.native.anchor) && samePoint(active.focus, line.native.focus)
  }

  #currentLine(line: NonNullable<ReturnType<typeof selectTableLine>>) {
    return this.#ports.tableLine() === line && !this.#selectionBridge.nativeRanges() &&
      this.#matchesLine(line, this.#copySelection())
  }

  clipboard(selection?: LogicalSelection): EditorClipboard | undefined {
    if (selection) return this.#single(selection, false)
    const ranges = this.#selectionBridge.nativeRanges()
    if (ranges) return this.#clipboardRanges(ranges)
    // selectionchange 异步到达，原生范围可能已经离开先前选中的整行。
    const active = this.#copySelection()
    const line = this.#ports.tableLine()
    if (line && this.#matchesLine(line, active)) return line.copy(this.#document, 'copy', this.#ports)
    return this.#single(active, true)
  }

  #single(single: LogicalSelection | undefined, native: boolean): EditorClipboard | undefined {
    if (!single ||
        !this.#selectionBridge.validPoint(single.anchor) || !this.#selectionBridge.validPoint(single.focus)) return undefined
    const table = copyTable(this.#document, this.#engine, [single], this.#ports)
    if (table) return table
    const mixed = copyMixedList(this.#document, this.#engine, single,
      native ? id => this.#selectionBridge.includesListTail(id) : undefined, this.#ports)
    if (mixed) return mixed
    if (samePoint(single.anchor, single.focus)) return
    const { lines, rows } = selectedBlockLines(this.#engine, single, undefined, this.#ports.textStyles)
    return clipboardFor(this.#document, lines, rows, undefined, this.#ports.textStyles, this.session)
  }

  #clipboardRanges(selections: readonly LogicalSelection[]): EditorClipboard | undefined {
    const table = copyTable(this.#document, this.#engine, selections, this.#ports)
    if (table) return table
    const lines = this.linesForRanges(selections)
    return lines.length ? clipboardFor(this.#document, lines, undefined, undefined, this.#ports.textStyles, this.session) : undefined
  }

  linesForRanges(selections: readonly LogicalSelection[], portable = true): Lines {
    const lines: Array<readonly Run[]> = []
    let previous: Point | undefined
    for (const selection of selections) {
      const { anchor, focus } = selection
      const next = Array.from(selectedRanges(this.#engine, selection), range =>
        portable ? portableRuns(this.#engine, range.id, range.slot, range.runs, this.#ports.font()) : range.runs)
      if (previous && previous.blockId === anchor.blockId && previous.slot === anchor.slot && lines.length && next.length) {
        lines.push([...lines.pop()!, ...next.shift()!])
      }
      lines.push(...next)
      previous = focus
    }
    return lines
  }

  copy = (event: ClipboardEvent): void => {
    if (this.#ports.blocked(event, false)) return
    // 无法写入安全副本时，阻止浏览器直接复制包含内部标识的编辑区 DOM。
    if (!event.clipboardData) return event.preventDefault()
    try {
      const contents = this.clipboard()
      if (!contents) {
        if (this.#selectionBridge.hasNativeRange()) event.preventDefault()
        return
      }
      event.preventDefault()
      writeClipboard(event.clipboardData, contents)
      this.#ports.transfer()?.copy(event.clipboardData, contents)
    } catch (error) {
      event.preventDefault()
      this.#ports.fail(error)
    }
  }

  cut = (event: ClipboardEvent): void => {
    if (this.#ports.blocked(event, true)) return
    const line = this.#ports.tableLine()
    if (line) {
      event.preventDefault()
      try {
        if (!event.cancelable || !event.clipboardData) throw new Error('缺少可写的剪贴板，已取消剪切。')
        this.#cutCells(line, event.clipboardData)
      } catch (error) { this.#ports.fail(error) }
      return
    }
    if (!event.clipboardData) return event.preventDefault()
    try {
      const ranges = this.#selectionBridge.nativeRanges()
      const selection = ranges ? ranges[0] : this.#copySelection()
      if (selection && crossesCellChildren(this.#engine, ranges ?? [selection])) {
        throw new Error('选区包含单元格子块，无法仅剪切正文，请使用复制。')
      }
      const inCell = selection && (owningCell(this.#engine, selection.anchor.blockId) || owningCell(this.#engine, selection.focus.blockId))
      const writable = inCell && this.#ports.writeGuard()
      const revision = this.#engine.revision
      const contents = ranges ? this.#clipboardRanges(ranges) : this.#single(selection, true)
      if (!selection || !contents) {
        if (ranges || this.#selectionBridge.hasNativeRange()) event.preventDefault()
        return
      }
      event.preventDefault()
      if (contents.hasListChildren || (ranges ?? [selection]).some(range => crossesListChildren(this.#engine, range))) {
        throw new Error('选区包含列表子块，无法安全剪切，请使用复制。')
      }
      if (writable && !event.cancelable) throw new Error('缺少可写的剪贴板，已取消剪切。')
      writeClipboard(event.clipboardData, contents)
      if (writable) {
        this.#verifyCellCopy(event.clipboardData, contents)
        const expected = ranges ?? [selection]
        const current = this.#selectionBridge.nativeRanges() ?? [this.#copySelection()]
        if (!writable() || revision !== this.#engine.revision || this.#ports.tableLine() ||
            current.length !== expected.length || expected.some(({ anchor, focus }, i) => {
              const active = current[i]
              return !active || !samePoint(active.anchor, anchor) || !samePoint(active.focus, focus)
            })) throw new Error('正文、选区或权限已变化，已取消剪切。')
      }
      this.#ports.replace(selection, [], ranges)
    } catch (error) {
      // 自定义复制失败时也要阻止原生剪切，保留文档和选区。
      event.preventDefault()
      this.#ports.fail(error)
    }
  }

  // 部分浏览器只保留标准 MIME。普通格至少要有一份完整副本，混排子树还需要内部片段。
  #verifyCellCopy(data: DataTransfer, contents: EditorClipboard) {
    if (contents.hasCellChildren) {
      if (data.getData(clipboardMime) !== contents.fragment) throw new Error('浏览器未保留单元格片段，已取消剪切。')
    } else if (typeof data.getData === 'function' && data.getData(clipboardMime) !== contents.fragment &&
      data.getData('text/html') !== contents.html && (!contents.text || data.getData('text/plain') !== contents.text)) {
      throw new Error('浏览器未保留单元格内容，已取消剪切。')
    }
  }

  // 原生跨格选字不代表完整子树。仅显式选格可以在写入并核对剪贴板后清空整格。
  #cutCells(line: NonNullable<ReturnType<typeof selectTableLine>>, data: DataTransfer) {
    const writable = this.#ports.writeGuard()
    const revision = this.#engine.revision
    const check = () => {
      if (!writable() || revision !== this.#engine.revision || !this.#currentLine(line)) {
        throw new Error('正文、选区或权限已变化，已取消剪切。')
      }
    }
    check()
    const contents = line.copy(this.#document, 'cut', this.#ports)
    if (!contents || (line.hasChildren() && !contents.hasCellChildren)) throw new Error('无法完整读取单元格，已取消剪切。')
    writeClipboard(data, contents)
    check()
    if (contents.hasCellChildren) this.#ports.transfer()?.copy(data, contents)
    this.#verifyCellCopy(data, contents)
    check()
    if (!this.#ports.clearTableLine()) throw new Error('表格选区失效，已取消剪切。')
  }

  paste = (event: ClipboardEvent): void => {
    if (this.#ports.blocked(event, true) || !event.clipboardData) return
    const plain = this.#consumePlainPaste()
    const ranges = this.#selectionBridge.nativeRanges()
    this.transfer(event, event.clipboardData, this.#ports.tableLine()?.first ?? (ranges ? ranges[0] : this.#pasteSelection()), plain, ranges)
  }

  fitTransfer(runs: Lines, point: Point, scope?: string): Lines {
    const block = this.#engine.getBlock(point.blockId)!
    const lines = fitClipboard(runs, this.#engine.schema.slot(block.type, point.slot), scope)
    return block.type === 'code' ? [lines.flatMap((line, index) => index ? [{ text: '\n' }, ...line] : line)] : lines
  }

  #applyPaste(data: DataTransfer, edit: BrowserEdit, selection?: LogicalSelection, table = false) {
    const transfer = this.#ports.transfer()
    const apply = (prepared: BrowserEdit) => {
      this.#ports.apply(prepared, selection)
      if (table) this.#ports.showCell(prepared.cursor.blockId)
    }
    if (!transfer) return apply(edit)
    const writable = this.#ports.writeGuard()
    const line = this.#ports.tableLine()
    const revision = this.#engine.revision
    let consumed = false
    let preparing = true
    const pending = transfer.prepare(data, edit, prepared => {
      // 同步 beforeinput 可以提供不同于原生选区的目标范围。只有跨过事件后才重新核对光标。
      const current = preparing || line ? selection : this.#pasteSelection()
      if (consumed || !writable() || revision !== this.#engine.revision || line !== this.#ports.tableLine() ||
          (line ? !this.#currentLine(line) : this.#selectionBridge.nativeRanges()) || (selection ? !current || !samePoint(selection.anchor, current.anchor) ||
          !samePoint(selection.focus, current.focus) : current)) {
        throw new Error('正文、选区或权限已变化，请重新粘贴。')
      }
      consumed = true
      apply(prepared)
    })
    preparing = false
    if (pending) void pending.catch(error => this.#ports.fail(error))
  }

  #externalTable(host: ClipboardTransfer | undefined, data: DataTransfer, target?: LogicalSelection) {
    if (!host?.tableFragment || !target || data.files?.length || data.getData(clipboardMime)) return
    const start = owningCell(this.#engine, target.anchor.blockId)
    if (!start) return
    const end = owningCell(this.#engine, target.focus.blockId)
    if (!end) return
    const fragment = host.tableFragment(data)
    // 子段落属于已有内容，不能绕开单元格覆盖保护，或把旧表意外插到外层。
    if (fragment !== undefined && (start !== target.anchor.blockId || end !== target.focus.blockId)) {
      throw new Error('粘贴范围包含已有子块，请先移走子块或更换目标单元格。')
    }
    return fragment
  }

  transfer(event: Event, data: DataTransfer, selection: LogicalSelection | undefined, plain = false,
    ranges?: readonly LogicalSelection[]): void {
    event.preventDefault()
    if (ranges && !ranges.length) return
    try {
      const input = (event as InputEvent).inputType
      const line = event.type === 'paste' || input?.startsWith('insertFromPaste') ? this.#ports.tableLine() : undefined
      const paste = !plain && !ranges && (event.type === 'paste' || input === 'insertFromPaste')
      // 选格时原生范围只落在手势起点，和矩形左上角可能不同。读取外部数据前后都要核对原生范围。
      const writable = line && this.#ports.writeGuard()
      const revision = this.#engine.revision
      const checkLine = () => {
        if (line && (!writable?.() || revision !== this.#engine.revision || !this.#currentLine(line))) {
          throw new Error('表格选区已变化，已取消粘贴。')
        }
      }
      checkLine()
      const internal = plain ? undefined : this.session.read(data.getData(clipboardMime))
      if (paste) {
        const host = this.#ports.transfer()
        const target = line?.first ?? selection
        const type = target && this.#engine.getBlock(target.focus.blockId)?.type
        const fragment = type === 'code' ? undefined : this.#externalTable(host, data, target)
        if (fragment === undefined && !line && type !== 'code') {
          const standalone = host?.block(data, selection)
          if (standalone) return this.#applyPaste(data, standalone, selection)
        }
        const table = pasteTable(this.#engine, this.#document, data, target, this.#ports.newId, line, fragment, this.#ports.textStyles, internal, this.#ports.fill)
        checkLine()
        if (table) return this.#applyPaste(data, table, target, true)
        if (fragment !== undefined) throw new Error('外部表格片段无效，已取消粘贴。')
      }
      const [start, end] = selection ? orderedSelection(this.#engine, selection) : []
      const block = start && this.#engine.getBlock(start.blockId)
      const code = block?.type === 'code'
      const mode = plain || (code && data.getData('text/plain')) ? 'plain' : paste && !code ? 'paste' : 'rich'
      const target = paste ? blockPasteTarget(this.#engine, start, end) : 'text'
      const { lines: rich, singleUrl, rows, listChildren } = readClipboard(this.#document, data, this.#ports.newId, mode, target,
        this.#engine.limits.maxOperations, this.#ports.textStyles, internal)
      checkLine()
      if (!rich.length) return
      if (paste && rows) {
        const edit = pasteBlocks(this.#engine, start, end, rows, rich, this.#ports.newId, listChildren && ((index, id, operations) => {
          insertChildren(this.#engine, id, 'list-item', listChildren.get(index), this.#ports.newId, op => operations.push(op))
        }), undefined, this.#ports.textStyles?.readCodeTheme, this.#ports.textStyles?.codeFields)
        if (edit) return this.#applyPaste(data, edit, selection)
        if (listChildren) throw new Error('此处无法保留列表子块，已取消粘贴。')
      }
      if (!selection || !start || !end || !block) {
        this.#ports.insertIntoEmpty(fitClipboard(rich, this.#engine.schema.slot('paragraph', 'body'), this.#ports.fontScope()))
        return
      }
      if (singleUrl && !samePoint(start, end) && this.#engine.schema.slot(block.type, start.slot)?.marks?.includes('link')) {
        const mark = { type: 'link', attrs: { href: singleUrl } }
        const operations = formatSelection(this.#engine, [selection], mark, 'set')
        this.#ports.apply({ operations, cursor: end }, selection)
        this.#ports.exitLink(end)
        return
      }
      // 代码块保留原始换行和缩进，整段粘贴仍是同一文本槽的一次编辑。
      const inserted = this.fitTransfer(rich, start, this.#ports.fontScope())
      this.#ports.replace(selection, inserted, ranges)
    } catch (error) { this.#ports.fail(error) }
  }
}
