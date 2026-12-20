import type { RuntimeServices } from './runtime-services.ts'
import type { Commit, DocumentReader, Operation, Point, Run } from '../core/index.ts'
import { deltaForRange, runLength, samePoint, type BrowserEdit, type LogicalSelection } from './editing.ts'
import { cellEntry, editTable, insertTableLineAt, owningCell, planTableMove, tableColumn, type TableCommand } from './table-editing.ts'
import { selectTableLine, selectTableRectangle, tableSelection } from './table-copy.ts'
import { currentWidths, dragColumn } from './table-resize.ts'
import { columnWidth } from '../table-widths.ts'

type GridSelection = NonNullable<ReturnType<typeof selectTableLine>> & { readonly deleteAsBlock?: true }

interface TablePorts extends Pick<RuntimeServices, 'planMove' | 'rectangle'> {
  readonly cellOutline?: string
  blocked(writing: boolean): boolean
  writeGuard(): () => boolean
  ignores(event: Event): boolean
  multiple(): boolean
  activeSelection(): LogicalSelection | undefined
  selection(): LogicalSelection | undefined
  setSelection(selection: LogicalSelection): boolean
  revealSelection(selection: LogicalSelection): void
  revealPoint(point: Point): boolean
  view(id: string): { element: HTMLElement; children: HTMLElement } | undefined
  virtual(id: string): boolean
  tabAddsRow(): boolean
  canMoveText(): boolean
  newId(): string
  execute(operations: readonly Operation[], options: { selectionBefore?: LogicalSelection; selectionAfter?: LogicalSelection }): Commit
  apply(edit: BrowserEdit, before?: LogicalSelection): void
  showCell(point: Point): void
  fail(error: unknown): void
}

/** 视图随虚拟窗口重挂，操作和拖动回调都须读取当时的视图与权限。 */
export class TableController {
  readonly engine: DocumentReader
  readonly #ports: TablePorts
  #cancelResize?: () => void
  #tableLine?: GridSelection

  constructor(engine: DocumentReader, ports: TablePorts) {
    this.engine = engine
    this.#ports = ports
  }

  get line() { return this.#tableLine }

  cancelResize(): void {
    this.#cancelResize?.()
  }

  #writeWidths(id: string, colWidths: number[], selection?: LogicalSelection): void {
    if (this.#ports.blocked(true)) return
    const line = this.#tableLine
    this.#ports.execute([{ kind: 'block.setAttrs', id, patch: { set: { colWidths } } }],
      { selectionBefore: selection, selectionAfter: selection })
    if (selection && this.#ports.setSelection(selection) && line) this.showLine(line)
  }

  resizeColumn(action: number | 'wider' | 'narrower' | 'distribute' | 'fit'): boolean {
    if (this.#ports.blocked(true)) return false
    const selection = this.#ports.selection()
    if (!selection) return false
    const id = owningCell(this.engine, selection.focus.blockId)
    if (!id || id !== owningCell(this.engine, selection.anchor.blockId)) return false
    const target = tableColumn(this.engine, id)
    if (!target) return false
    const table = this.#ports.view(target.table)?.children.parentElement
    if (!table) return false
    const widths = currentWidths(table, this.engine.getBlock(target.table)!, this.engine.blockStyles)
    const index = target.index
    if (action === 'distribute' || action === 'fit') {
      const total = action === 'fit' ? table.parentElement?.clientWidth : widths.reduce((sum, width) => sum + width, 0)
      if (!total || !widths.length) return false
      widths.forEach((_, i) => { widths[i] = columnWidth(Math.floor(total / widths.length) + Number(i < total % widths.length)) })
    } else if (action === 'wider' || action === 'narrower') {
      widths[index] = columnWidth(widths[index] + (action === 'wider' ? 16 : -16))
    } else if (Number.isFinite(action)) widths[index] = columnWidth(action)
    else return false
    this.#writeWidths(target.table, widths, selection)
    return true
  }

  startResize = (event: PointerEvent): void => {
    if (event.button !== 0 || this.#cancelResize || this.#ports.blocked(true) || this.#ports.ignores(event)) return
    const cell = (event.target as Element).closest?.<HTMLElement>('td[data-drawma-block]')
    if (!cell || Math.abs(event.clientX - cell.getBoundingClientRect().right) > 6) return
    const target = tableColumn(this.engine, cell.dataset.drawmaBlock!)
    if (!target) return
    const table = this.#ports.view(target.table)?.children.parentElement
    if (!table || cell.closest('table') !== table) return
    const selection = this.#ports.selection()
    try {
      this.#cancelResize = dragColumn(event, table, this.engine.getBlock(target.table)!, target.index, widths => {
        try { this.#writeWidths(target.table, widths, selection) } catch (error) { this.#ports.fail(error) }
      }, () => { this.#cancelResize = undefined }, this.engine.blockStyles)
    } catch (error) { this.#ports.fail(error) }
  }

  showLine(line: GridSelection | undefined): void {
    if (line === this.#tableLine) return
    const previous = this.#tableLine
    this.#tableLine = line
    for (const id of previous?.ids ?? []) {
      const cell = this.#ports.view(id)?.element
      if (cell) this.paintLine(cell, false)
    }
    for (const id of line?.ids ?? []) {
      const cell = this.#ports.view(id)?.element
      if (cell) this.paintLine(cell, true)
    }
  }

  paintLine(cell: HTMLElement, active: boolean): void {
    cell.toggleAttribute('data-drawma-cell-selected', active)
    cell.toggleAttribute('data-drawma-column-selected', active && this.#tableLine?.axis === 'column')
    cell.toggleAttribute('data-drawma-row-selected', active && (this.#tableLine?.axis === 'row' || this.#tableLine?.axis === 'table'))
    const edges = active && this.#tableLine?.edges.get(cell.dataset.drawmaBlock!)
    if (edges) cell.dataset.drawmaCellEdges = edges
    else delete cell.dataset.drawmaCellEdges
    cell.style.outline = active ? this.#ports.cellOutline ?? '2px solid Highlight' : ''
    cell.style.outlineOffset = active ? '-2px' : ''
  }

  selectTableRectangle(start: string, end: string): boolean {
    if (this.#ports.blocked(false)) return false
    const selected = selectTableRectangle(this.engine, start, end, this.#ports.rectangle)
    if (!selected || !this.#ports.view(selected.native.anchor.blockId) || !this.#ports.setSelection(selected.native)) return false
    this.showLine(selected)
    return true
  }

  selectTableRange(scope: 'row' | 'column' | 'table', explicit = false): boolean {
    if (this.#ports.blocked(false)) return false
    const focus = this.#ports.selection()?.focus
    const id = focus && owningCell(this.engine, focus.blockId)
    if (!id) return false
    const supportsChildren = !!this.engine.schema.require('table-cell').children
    const line = supportsChildren || scope === 'column' ? selectTableLine(this.engine, id, scope) : undefined
    if (supportsChildren && !line) return false
    if (!explicit && scope !== 'column' && !line?.hasChildren()) {
      const range = tableSelection(this.engine, id, scope)
      if (range) return this.#ports.setSelection(range)
      if (scope === 'table') return false
    }
    const selected = line ?? selectTableLine(this.engine, id, scope)
    if (!selected || !this.#ports.setSelection(selected.native)) return false
    this.showLine(explicit && scope === 'table' ? { ...selected, deleteAsBlock: true } : selected)
    return true
  }

  #current(line: GridSelection): boolean {
    // selectionchange 可能晚于输入事件。原生选区越界时不能沿用已保存的选格。
    if (this.#tableLine !== line || this.#ports.multiple()) return false
    const active = this.#ports.activeSelection()
    return !!active && samePoint(active.anchor, line.native.anchor) && samePoint(active.focus, line.native.focus)
  }

  prepareCellComposition() {
    const line = this.#tableLine
    if (!line || !this.#current(line)) return
    const writable = this.#ports.writeGuard()
    // 输入法确认前会把原生范围折叠到候选末尾。此时只接受仍由本次手势持有的选格。
    return {
      selection: line.first,
      replace: (run: Run) => {
        if (this.#tableLine !== line || !writable()) return false
        this.#replaceCells(line, run)
        return true
      },
    }
  }

  /** 只有明确选中整表后按删除键才能移除结构。替换整格时只在左上格写入一次。 */
  clearSelection(deleteKey: boolean, replacement?: Run): boolean {
    const line = this.#tableLine
    if (!line) return false
    // 消费已过期选格的输入，防止调用方回退到普通多段替换。
    if (this.#ports.blocked(true) || !this.#current(line)) return true
    if (deleteKey && line.deleteAsBlock) {
      const writable = this.#ports.writeGuard()
      const edit = editTable(this.engine, line.native, 'deleteTable', this.#ports.newId, false)
      if (!edit || !writable() || !this.#current(line)) return true
      this.#ports.apply(edit, line.native)
      this.#ports.showCell(edit.cursor)
      return true
    }
    this.#replaceCells(line, replacement)
    return true
  }

  #replaceCells(line: GridSelection, replacement?: Run): void {
    const operations: Operation[] = []
    const add = (op: Operation) => {
      if (operations.length >= this.engine.limits.maxOperations) throw new Error('清空内容过多，请缩小选择范围。')
      operations.push(op)
    }
    const start = line.first.anchor
    const inserted = replacement ? [replacement] : []
    const offset = runLength(inserted)
    for (const id of line.ids) {
      const length = this.engine.getText(id, 'body')!.length
      if (id === start.blockId && offset) {
        add({ kind: 'text.delta', id, slot: 'body', delta: deltaForRange(0, length, inserted) })
      } else if (length) add({ kind: 'text.delta', id, slot: 'body', delta: [{ delete: length }] })
      for (const child of this.engine.iterateChildren(id)) add({ kind: 'block.delete', id: child })
    }
    if (operations.length) this.#ports.apply({ operations, cursor: { ...start, offset } }, line.native)
  }

  prepareTableMove(id: string, axis: 'row' | 'column', others?: readonly string[]) {
    const revision = this.engine.revision
    const valid = () => !this.#ports.blocked(true) && this.engine.revision === revision && !this.#ports.multiple()
    if (!valid() || (axis !== 'row' && axis !== 'column')) return
    const cell = owningCell(this.engine, id)
    if (!cell) return
    const plan = (this.#ports.planMove ?? planTableMove)(this.engine, cell, axis === 'row', others)
    if (!plan) return
    const before = this.#ports.selection()
    const point: Point = { blockId: cellEntry(this.engine, cell), slot: 'body', offset: 0, assoc: 1 }
    const selection = before && owningCell(this.engine, before.anchor.blockId) === cell && owningCell(this.engine, before.focus.blockId) === cell
      ? before : { anchor: point, focus: point }
    const targetPlan = (target: string, after: boolean) => {
      const destination = owningCell(this.engine, target)
      return destination && plan(destination, after)
    }
    return {
      canDrop: (target: string, after: boolean) => valid() && !!targetPlan(target, after),
      drop: (target: string, after: boolean) => {
        if (!valid()) return false
        const build = targetPlan(target, after)
        if (!build) return false
        this.#ports.execute(build(), { selectionBefore: before, selectionAfter: selection })
        this.#ports.revealSelection(selection)
        return true
      },
    }
  }

  insertTableLineAt(tableId: string, axis: 'row' | 'column', boundary: number): boolean {
    if (this.#ports.blocked(true) || this.#ports.multiple()) return false
    const before = this.#ports.selection()
    const edit = insertTableLineAt(this.engine, tableId, axis, boundary, this.#ports.newId)
    if (!edit) return false
    this.#ports.apply(edit, before)
    this.#ports.showCell(edit.cursor)
    return true
  }

  editTable(command: TableCommand): boolean {
    if (this.#ports.blocked(true) || this.#ports.multiple()) return false
    const selected = this.#tableLine
    const selection = this.#ports.selection()
    if (!selection || (selected && !this.#current(selected))) return false
    const writable = this.#ports.writeGuard()
    const revision = this.engine.revision
    const edit = command === 'mergeSelection' && selected
      ? selected.merge(this.#ports.canMoveText(), this.#ports.newId)
      : editTable(this.engine, selection, command, this.#ports.newId, this.#ports.canMoveText())
    if (!edit || !writable() || revision !== this.engine.revision || (selected && !this.#current(selected))) return false
    if ('preserveSelection' in edit && edit.preserveSelection) {
      // 表头只改属性，允许继续操作原矩形。移动行列会改变坐标，不能复用旧选区。
      const line = command === 'toggleHeaderRow' || command === 'toggleHeaderColumn' ? this.#tableLine : undefined
      this.#ports.execute(edit.operations, { selectionBefore: selection, selectionAfter: selection })
      if (this.#ports.setSelection(selection) && line) this.showLine(line)
    } else this.#ports.apply(edit, selection)
    this.#ports.showCell(edit.cursor)
    return true
  }

  nextVirtualTableCell(point: Point, direction: -1 | 1): Point | undefined {
    const cell = owningCell(this.engine, point.blockId)
    if (!cell) return
    const row = this.engine.getParent(cell)
    const table = row && this.engine.getParent(row)
    if (!row || !table || !this.#ports.virtual(table)) return
    const rank = this.engine.getChildRank(table, row)
    const nextRow = rank === undefined ? undefined : this.engine.getChildAt(table, rank + direction)
    if (!nextRow) return
    const span = (id: string) => {
      const amount = this.engine.getBlock(id)?.attrs.colSpan
      return typeof amount === 'number' ? amount : 1
    }
    let column = 0
    for (const id of this.engine.iterateChildren(row)) {
      if (id === cell) break
      column += span(id)
    }
    for (const id of this.engine.iterateChildren(nextRow)) {
      column -= span(id)
      if (column >= 0) continue
      const blockId = cellEntry(this.engine, id)
      const text = this.engine.getText(blockId, 'body')
      if (text) return { blockId, slot: 'body', offset: direction === -1 ? text.length : 0, assoc: direction }
      break
    }
  }

  tabThroughTable(selection: LogicalSelection, direction: -1 | 1, hadTableRange: boolean): boolean {
    const { anchor, focus } = selection
    const current = owningCell(this.engine, focus.blockId)
    if (!current) return false
    const row = this.engine.getParent(current)
    const table = row && this.engine.getParent(row)
    if (!row || !table) return false
    if (anchor.blockId !== focus.blockId) {
      const source = owningCell(this.engine, anchor.blockId)
      const sourceRow = source && this.engine.getParent(source)
      if (!sourceRow || this.engine.getParent(sourceRow) !== table) return false
    }
    const rank = this.engine.getChildRank(row, current)
    const rowRank = this.engine.getChildRank(table, row)
    if (rank === undefined || rowRank === undefined) return false
    let cell = this.engine.getChildAt(row, rank + direction)
    // 按文档顺序遍历实际单元格。被跨行合并完全占据的行可以没有单元格。
    for (let index = rowRank + direction; !cell; index += direction) {
      const neighbor = this.engine.getChildAt(table, index)
      if (!neighbor) {
        // 显式选格只借一个格子承载原生选区，不能把它当作末格内的插入点。
        return direction === 1 && !hadTableRange && this.#ports.tabAddsRow() && anchor.blockId === focus.blockId &&
          this.#appendTableRow(table, selection)
      }
      cell = this.engine.getChildAt(neighbor, direction === 1 ? 0 : this.engine.getChildCount(neighbor) - 1)
    }
    return this.#ports.revealPoint({ blockId: cellEntry(this.engine, cell), slot: 'body', offset: 0, assoc: 1 })
  }

  #appendTableRow(table: string, selection: LogicalSelection): boolean {
    const block = this.engine.getBlock(table)
    const columns = block?.attrs.columns
    if (block?.type !== 'table' || typeof columns !== 'number' || !Number.isSafeInteger(columns) || columns < 1) return false
    const writable = this.#ports.writeGuard()
    const revision = this.engine.revision
    const current = (expected: number) => {
      if (!writable() || this.engine.revision !== expected || this.#tableLine || this.#ports.multiple()) return false
      const active = this.#ports.selection()
      return !!active && samePoint(active.anchor, selection.anchor) && samePoint(active.focus, selection.focus)
    }
    // 宿主分配 ID 时可能同步换稿、撤权或移动光标。旧按键不应再写入或抢走新焦点。
    if (!current(revision)) return false
    const row = this.#ports.newId()
    if (!current(revision)) return true
    const cells: string[] = []
    for (let i = 0; i < columns; i++) {
      cells.push(this.#ports.newId())
      if (!writable() || this.engine.revision !== revision) return true
    }
    if (!current(revision)) return true
    // 新行位于最后一个物理行之后，原有跨行跨度不会覆盖新增行。
    const operations: Operation[] = [{ kind: 'block.insert', parent: table, before: null, record: { id: row, type: 'table-row', attrs: {} } }]
    for (const id of cells) {
      operations.push({ kind: 'block.insert', parent: row, before: null, record: { id, type: 'table-cell', attrs: {} } })
    }
    const cursor: Point = { blockId: cells[0], slot: 'body', offset: 0, assoc: 1 }
    const commit = this.#ports.execute(operations, { selectionBefore: selection, selectionAfter: { anchor: cursor, focus: cursor } })
    if (current(commit.localRevision)) this.#ports.revealPoint(cursor)
    return true
  }
}
