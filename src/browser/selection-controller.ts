import type { Commit } from '../core/index.ts'
import type { BlockProjection, BlockView } from './block-projection.ts'
import { mapSelection, samePoint, type LogicalSelection } from './text-traversal.ts'
import type { FormatController } from './format-controller.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { TableController } from './table-controller.ts'
import type { ViewportController } from './viewport-controller.ts'

interface SelectionPorts {
  readonly table: Pick<TableController, 'showLine' | 'line'>
  readonly formatting: Pick<FormatController, 'clearTyping' | 'textWithMarks'>
  readonly viewport: Pick<ViewportController<BlockView>, 'active' | 'render' | 'schedule'>
  readonly blocks: Pick<BlockProjection, 'views' | 'folds' | 'flushDeferredViews' | 'selectNode'>
  disposed(): boolean
  faulted(): boolean
  composing(): boolean
  invalidate(): void
  endTyping(): void
  onReveal(): ((id: string) => void) | undefined
  fail(error: unknown): void
}

function copy(selection: LogicalSelection): LogicalSelection {
  return { anchor: { ...selection.anchor }, focus: { ...selection.focus } }
}

/** 保留逻辑选区的方向和插入亲和性，DOM 位置换算交给 SelectionBridge。 */
export class SelectionController {
  readonly #host: HTMLElement
  readonly #bridge: SelectionBridge
  readonly #ports: SelectionPorts
  #selection?: LogicalSelection

  constructor(host: HTMLElement, bridge: SelectionBridge, ports: SelectionPorts) {
    this.#host = host
    this.#bridge = bridge
    this.#ports = ports
  }

  get stored() {
    return this.#selection
  }

  snapshot() {
    return this.#selection && copy(this.#selection)
  }

  current(): LogicalSelection | undefined {
    return this.#bridge.nativeSelection() ?? this.#selection
  }

  getCaretMarks() {
    const selection = this.#selection
    if (this.#ports.disposed() || this.#ports.table.line || !selection || !samePoint(selection.anchor, selection.focus)) return
    return structuredClone(this.#ports.formatting.textWithMarks(selection, '').marks ?? [])
  }

  set(selection: LogicalSelection): boolean {
    if (this.#ports.disposed() || !this.#bridge.validPoint(selection.anchor) || !this.#bridge.validPoint(selection.focus)) return false
    if (this.#selection && (!samePoint(selection.anchor, this.#selection.anchor) || !samePoint(selection.focus, this.#selection.focus))) {
      this.#ports.invalidate()
    }
    this.#ports.table.showLine(undefined)
    this.#ports.endTyping()
    this.#ports.formatting.clearTyping()
    this.#selection = copy(selection)
    this.#ports.blocks.selectNode(selection.focus.blockId)
    if (this.#ports.faulted()) return false
    if (this.#ports.viewport.active) {
      if (!this.#ports.blocks.views.has(selection.anchor.blockId) || !this.#ports.blocks.views.has(selection.focus.blockId)) this.#ports.viewport.render()
      else this.#ports.viewport.schedule()
    }
    return this.restore()
  }

  focus(): boolean {
    if (this.#ports.disposed() || this.#ports.faulted() || !this.#selection || this.#ports.composing()) return false
    this.#host.focus({ preventScroll: true })
    return this.restore()
  }

  reveal(selection: LogicalSelection, block: ScrollLogicalPosition = 'nearest'): boolean {
    if (!this.set(selection)) return false
    const { blockId, slot } = selection.focus
    this.#ports.blocks.views.get(blockId)?.slots.get(slot)?.element?.scrollIntoView?.({ block, inline: 'nearest' })
    this.#ports.viewport.schedule()
    return true
  }

  readonly read = (): void => {
    if (this.#ports.disposed() || this.#ports.faulted() || this.#bridge.restoring || this.#ports.composing()) return
    const selection = this.#bridge.nativeSelection()
    if (!selection) {
      this.#ports.blocks.selectNode()
      this.#ports.endTyping()
      return
    }
    this.#remember(selection)
  }

  #remember(selection: LogicalSelection): void {
    this.#ports.blocks.selectNode(selection.focus.blockId)
    if (this.#selection && samePoint(selection.anchor, this.#selection.anchor) && samePoint(selection.focus, this.#selection.focus)) return
    this.#ports.invalidate()
    this.#ports.table.showLine(undefined)
    this.#selection = selection
    this.#ports.formatting.clearTyping()
    this.#ports.endTyping()
    this.#ports.viewport.schedule()
  }

  revealBlock(id: string) {
    this.#ports.blocks.folds?.reveal(id)
    try { this.#ports.onReveal()?.(id) }
    catch (error) { this.#ports.fail(error) }
  }

  restore(): boolean {
    this.#ports.blocks.flushDeferredViews()
    if (this.#selection && (this.#ports.blocks.folds || this.#ports.onReveal())) {
      const { anchor, focus } = this.#selection
      this.revealBlock(anchor.blockId)
      if (anchor.blockId !== focus.blockId) this.revealBlock(focus.blockId)
    }
    return this.#selection !== undefined && !this.#ports.composing() && this.#bridge.restore(this.#selection)
  }

  prepareComposition(selection: LogicalSelection): void {
    // 点击后输入法可能先于 selectionchange 启动。同槽只记住新位置，避免打断原生组字。
    this.#remember(selection)
    const { anchor, focus } = selection
    if (anchor.blockId === focus.blockId && anchor.slot === focus.slot) return
    // 跨槽只把原生选区收至焦点，提交或取消仍采用完整逻辑范围。
    this.#selection = { anchor: focus, focus }
    try { this.restore() }
    finally { this.#selection = selection }
  }

  mapCached(commit: Commit): void {
    if (this.#selection) {
      this.#selection = mapSelection(this.#selection, commit)
      this.#ports.blocks.selectNode(this.#selection?.focus.blockId)
    }
  }

  /** 浏览器可能先移动光标、后派发 selectionchange。投影前按旧 DOM 读取，投影后再恢复。 */
  mapCommit(commit: Commit, restore: boolean, local: boolean): readonly LogicalSelection[] | undefined {
    const ranges = restore && !this.#ports.composing() && !local ? this.#bridge.nativeRanges(false) : undefined
    const native = !this.#ports.composing() && restore ? this.#bridge.nativeSelection(false) : undefined
    const cached = this.#selection
    const selection = native && (!cached || !samePoint(native.anchor, cached.anchor) || !samePoint(native.focus, cached.focus))
      ? native : cached
    if (selection) {
      this.#selection = mapSelection(selection, commit)
      const mapped = this.#selection?.focus
      this.#ports.blocks.selectNode(mapped?.blockId)
      if (!mapped || mapped.blockId !== selection.focus.blockId || mapped.slot !== selection.focus.slot) this.#ports.formatting.clearTyping()
    }
    return ranges
  }

  restoreRanges(ranges: readonly LogicalSelection[] | undefined, commit?: Commit): void {
    const mapped = commit ? ranges?.flatMap(range => {
      const selection = mapSelection(range, commit)
      return selection ? [selection] : []
    }) : ranges
    if (!mapped || !this.#bridge.restoreRanges(mapped)) this.restore()
  }

  dispose(): void {
    this.#selection = undefined
    this.#ports.table.showLine(undefined)
    this.#ports.formatting.clearTyping()
  }
}
