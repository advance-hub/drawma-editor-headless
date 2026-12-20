import { documentFont, documentFontScope } from '../codec/font.ts'
import { styleValue } from '../block-style.ts'
import { isDirectCommit } from '../core/engine.ts'
import type { BlockRecord, Commit, DocumentReader, WriteView } from '../core/index.ts'
import { intrinsicGeometryChanged, type BlockProjection, type BlockView } from './block-projection.ts'
import type { CompositionController } from './composition-controller.ts'
import type { SlotView } from './dom-text.ts'
import type { DragController } from './drag-controller.ts'
import type { BrowserRuntimeDiagnostic, BrowserRuntimeOptions } from './editor-runtime.ts'
import type { LayoutIndex, LayoutEntry } from './layout-index.ts'
import { patchRootLayout, type LayoutResetReason } from './root-layout.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { SelectionController } from './selection-controller.ts'
import type { TextProjection } from './text-projection.ts'
import type { ViewportController } from './viewport-controller.ts'

interface ProjectionFault {
  readonly restore: boolean
  reported?: boolean
}

interface CommitPorts {
  readonly blocks: BlockProjection
  readonly viewport: ViewportController<BlockView>
  readonly text: TextProjection
  readonly composition: CompositionController
  readonly bridge: SelectionBridge
  readonly selections: SelectionController
  readonly drag: Pick<DragController, 'map' | 'clear'>
  options(): BrowserRuntimeOptions
  resetInput(): void
  applyHostOptions(): void
  fail(error: unknown): void
  refreshScope(): void
  nativeTarget(): SlotView | undefined
  confirming(): SlotView | undefined
  diagnose(event: BrowserRuntimeDiagnostic): void
}

function textPaintOnly(commit: Commit): boolean {
  return isDirectCommit(commit) && commit.ops.every(operation =>
    operation.kind === 'text.delta' && operation.delta.every(part =>
      'retain' in part && Object.keys(part.attributes ?? {}).every(mark => mark === 'color' || mark === 'dottedUnderline' || mark === 'highlight' || mark === 'defaultHighlight')))
}

/** 事务已经写入模型。先更新记录和文本，再协调父子顺序，最后释放退役视图。 */
export class CommitProjection {
  readonly engine: DocumentReader
  readonly layout: LayoutIndex
  readonly #ports: CommitPorts
  readonly #blocks: BlockProjection
  readonly #viewport: ViewportController<BlockView>
  #documentFont?: string
  #fontScope?: string
  #fault?: ProjectionFault

  constructor(engine: DocumentReader, layout: LayoutIndex, ports: CommitPorts) {
    this.engine = engine
    this.layout = layout
    this.#ports = ports
    this.#blocks = ports.blocks
    this.#viewport = ports.viewport
    this.#documentFont = documentFont(engine)
    this.#fontScope = documentFontScope(engine)
  }

  get font() { return this.#documentFont }
  get fontScope() { return this.#fontScope }
  get paused() { return !!this.#fault }

  initialize(): void {
    this.#resetLayout('initialize')
    if (this.#ports.options().viewport) this.#viewport.connect()
    if (!this.#viewport.active) this.#blocks.reconcileChildren(this.engine.rootId)
  }

  #rebuild(): void {
    this.#blocks.host.replaceChildren()
    this.#blocks.clear(true)
    this.#viewport.resetWindow()
    this.#resetLayout('projection-recovery')
    this.#viewport.checkEligibility()
    this.#documentFont = documentFont(this.engine)
    this.#fontScope = documentFontScope(this.engine)
    if (this.#viewport.active) this.#viewport.update()
    else this.#blocks.reconcileChildren(this.engine.rootId)
  }

  #shouldRestoreSelection() {
    const { host } = this.#blocks
    const root = host.getRootNode() as Node & { readonly activeElement?: Element | null }
    const active = root.activeElement
    // 控件获焦后，浏览器仍可能报告旧正文端点。写回这些端点会把焦点从播放器或表单抢走。
    if (active && active !== host && host.contains(active) && active.closest('[data-drawma-embed]')) return false
    return this.#ports.bridge.hasNativeSelection()
  }

  // 完整 DOM、打印和虚拟化切换同样会增删节点，失败时与增量提交共用恢复路径。
  refresh(mode: 'viewport' | 'layout'): void {
    if (this.#fault) return this.#recover(this.#fault)
    if (mode === 'viewport' && !this.#viewport.active) return
    const { bridge, selections } = this.#ports
    const restore = this.#shouldRestoreSelection()
    try {
      const ranges = restore ? bridge.nativeRanges() : undefined
      // 点击或拖选后滚动帧可能比 selectionchange 更早到达，先固定实际端点，避免恢复旧光标。
      if (restore && !ranges) selections.read()
      if (this.#viewport.active) {
        if (mode === 'layout') {
          for (const view of this.#blocks.views.values()) {
            const type = view.element.dataset.drawmaType
            if (type === 'table' || type === 'list') this.#blocks.configureNested(view)
          }
        }
        this.#viewport.update()
      } else {
        this.#viewport.removeSpacers()
        this.#blocks.reconcileChildren(this.engine.rootId)
        for (const id of [...this.#blocks.nested.keys()]) this.#blocks.reconcileChildren(id)
      }
      if (restore) selections.restoreRanges(ranges)
    } catch { this.#recover({ restore }) }
  }

  apply(commit: Commit, writes: WriteView, local: boolean): void {
    const { selections, drag, composition } = this.#ports
    if (this.#fault) {
      selections.mapCached(commit)
      return this.#recover(this.#fault)
    }
    const restore = this.#shouldRestoreSelection()
    try {
      drag.map(commit)
      const ranges = selections.mapCommit(commit, restore, local)
      const slot = composition.mapThrough(commit.mapping, writes)
      if (slot) this.restoreSlot(slot)
      this.#patch(commit, writes)
      if (!local && restore) selections.restoreRanges(ranges, commit)
    } catch { this.#recover({ restore }) }
  }

  restoreSlot(slot: SlotView): void {
    if (slot.element === this.#blocks.host) this.#blocks.host.replaceChildren()
    else this.#blocks.patchText(slot, true)
  }

  repairNativeStructure(): void {
    this.#recover({ restore: this.#shouldRestoreSelection() })
  }

  #recover(fault: ProjectionFault): void {
    const { host } = this.#blocks
    const { bridge, composition, selections, drag } = this.#ports
    this.#fault = fault
    try {
      // 重建前保留候选并中止依赖旧 DOM 的手势。后续失败沿用同一暂停记录。
      composition.cancel('invalid-input')
      this.#ports.resetInput()
      drag.clear()
      this.#rebuild()
      this.#fault = undefined
      this.#ports.applyHostOptions()
      const doc = host.ownerDocument
      const active = doc.activeElement
      if (fault.restore && (active === doc.body || host.contains(active) || bridge.hasNativeSelection())) selections.restore()
    } catch (error) {
      this.#fault = fault
      this.#ports.applyHostOptions()
      if (!fault.reported) {
        fault.reported = true
        this.#notify(new Error('正文显示未能恢复，已暂停编辑。', { cause: error }))
      }
      return
    }
    if (fault.reported) this.#notify()
  }

  #notify(error?: Error): void {
    const options = this.#ports.options()
    if (!options.onProjectionPause) {
      if (error) this.#ports.fail(error)
      return
    }
    try { options.onProjectionPause(error) }
    catch (cause) { this.#ports.fail(cause) }
  }

  #patch(commit: Commit, writes: WriteView): void {
    const removed: string[] = []
    const parents = new Set<string>()
    const changedChildren = new Set<string>()
    const spanTables = new Set<string>()
    const tableOfRow = (row: string | undefined): void => {
      const id = row && this.engine.getParent(row)
      if (id && this.engine.getBlock(id)?.type === 'table') spanTables.add(id)
    }
    writes.forEachRecord(null, (id, before, after) => {
      if (id === this.engine.rootId && (before?.attrs.documentFontFamily !== after?.attrs.documentFontFamily ||
          before?.attrs.documentFontScope !== after?.attrs.documentFontScope)) {
        this.#refreshFonts()
      }
      if (before?.type === 'table-cell' && before.attrs.rowSpan !== after?.attrs.rowSpan) tableOfRow(this.engine.getParent(id))
      if (!after) {
        removed.push(id)
        this.#blocks.invalidateSpans(id)
      } else this.#updateBlock(id, before, after, parents)
    })
    let paintOnly: boolean | undefined
    writes.forEachTextSlot((id, slot, before, after) => {
      const view = this.#blocks.views.get(id)?.slots.get(slot)
      if (view && this.#ports.composition.slot !== view) {
        this.#ports.text.sync(view, before, after, commit, this.#ports.nativeTarget() !== view, this.#ports.confirming() === view)
      }
      paintOnly ??= textPaintOnly(commit)
      if (!paintOnly) this.#invalidateGeometry(id)
    })
    writes.forEachChangedChildren((id) => {
      parents.add(id)
      changedChildren.add(id)
      if (id === this.engine.rootId) {
        if (this.#viewport.active) this.#viewport.captureAnchor()
        this.#updateLayout(commit)
      } else {
        const type = this.engine.getBlock(id)?.type
        if (type === 'table') spanTables.add(id)
        if (type === 'table-row') tableOfRow(id)
        this.#viewport.captureNestedAnchor(id)
        this.#invalidateGeometry(id)
      }
    })
    for (const id of spanTables) {
      this.#blocks.invalidateSpans(id)
      parents.add(id)
    }
    const switched = changedChildren.size > 0 && this.#viewport.checkEligibility()
    if (switched) {
      parents.add(this.engine.rootId)
      if (!this.#viewport.active) this.#viewport.removeSpacers()
      for (const [id, view] of this.#blocks.views) {
        const type = view.element.dataset.drawmaType
        if (type === 'table' || type === 'list') parents.add(id)
      }
    }
    this.#includeNestedLists(parents)
    for (const id of parents) {
      // 表格行没变化时只更新跨行资格，无需重建已经测量的行顺序。
      if (id !== this.engine.rootId || !this.#viewport.active) this.#blocks.reconcileChildren(id, changedChildren.has(id) ? commit.ops : undefined)
    }
    if (this.#viewport.active && parents.size) {
      if (switched) this.#viewport.update()
      else this.#viewport.render()
    }
    for (const id of parents) this.#blocks.removeRetiredChildren(id)
    for (const id of removed) {
      this.#viewport.forget(id)
      const view = this.#blocks.views.get(id)
      if (view && id !== this.#ports.composition.slot?.blockId) this.#blocks.unmount(view)
    }
  }

  #updateBlock(id: string, before: BlockRecord | undefined, after: BlockRecord, parents: Set<string>): void {
    const view = this.#blocks.views.get(id)
    if (view && before && before.type !== after.type) {
      if (this.#ports.composition.slot?.blockId === id) this.#ports.composition.cancel('overlapping-change')
      this.#blocks.replace(view)
    } else if (view && this.#blocks.updateNode(view, after)) this.#blocks.updateBlock(view, after)
    const headersChanged = after.type === 'table' && before && (before.attrs.headerRow !== after.attrs.headerRow ||
      before.attrs.headerColumn !== after.attrs.headerColumn)
    if (headersChanged && view && !this.#blocks.nested.has(id)) this.#blocks.refreshHeaders(after)
    const styles = this.engine.blockStyles
    const tableChanged = after.type === 'table' && (!before || headersChanged || before.attrs.columns !== after.attrs.columns ||
      styleValue(before.attrs, 'colWidths', styles) !== styleValue(after.attrs, 'colWidths', styles))
    const geometryChanged = before && intrinsicGeometryChanged(before, after, this.#blocks.canIndent, styles)
    if (tableChanged) {
      this.#blocks.nested.get(id)?.layout.invalidateMeasurements()
      if (this.#blocks.nested.has(id)) parents.add(id)
    }
    if (after.type === 'list' && geometryChanged) {
      this.#blocks.nested.get(id)?.layout.invalidateMeasurements()
      parents.add(id)
    }
    if (!before || tableChanged || geometryChanged || this.#blocks.hasRenderer(after.type)) this.#invalidateGeometry(id)
  }

  #includeNestedLists(parents: Set<string>): void {
    // 父项改号或换位会改变子列表的路径。仅刷新已挂载的后代，不读取屏外条目。
    const descendants = new Set<string>()
    for (const id of parents) {
      const block = this.engine.getBlock(id)
      if (block?.type !== 'list' && block?.type !== 'list-item') continue
      const view = this.#blocks.views.get(id)
      if (!view) continue
      for (const node of view.children.querySelectorAll<HTMLElement>('[data-drawma-type="list"]')) {
        const child = this.#blocks.viewNodes.get(node)
        if (child && !parents.has(child.id)) descendants.add(child.id)
      }
    }
    for (const id of descendants) {
      this.#blocks.nested.get(id)?.layout.invalidateMeasurements()
      parents.add(id)
    }
  }

  #refreshFonts(): void {
    this.#documentFont = documentFont(this.engine)
    this.#fontScope = documentFontScope(this.engine)
    this.#ports.refreshScope()
    if (this.#viewport.active) this.#viewport.captureAnchor()
    this.layout.invalidateMeasurements()
    for (const nested of this.#blocks.nested.values()) nested.layout.invalidateMeasurements()
    for (const view of this.#blocks.views.values()) {
      const block = this.engine.getBlock(view.id)
      if (!block) continue
      for (const [name, slot] of view.slots) {
        if (this.engine.schema.slot(block.type, name)?.marks?.includes('fontFamily')) {
          this.#ports.text.updateFont(slot, this.#documentFont, this.#fontScope)
        }
      }
    }
    this.#viewport.schedule()
  }

  #invalidateGeometry(id: string): void {
    let parent = this.engine.getParent(id)
    while (parent !== undefined && parent !== this.engine.rootId) {
      this.#blocks.nested.get(parent)?.layout.invalidate(id)
      id = parent
      parent = this.engine.getParent(id)
    }
    if (parent !== undefined) this.layout.invalidate(id)
    this.#viewport.schedule()
  }

  #resetLayout(reason: LayoutResetReason, origin: Commit['origin'] | 'initial' = 'initial'): void {
    const started = this.#ports.options().onDiagnostic ? performance.now() : undefined
    const measuredBefore = this.layout.measurementCount
    const entries = Array.from(this.engine.iterateChildren(this.engine.rootId), (id) => this.layoutEntry(id))
    this.layout.reset(entries)
    if (started !== undefined) this.#ports.diagnose({ type: 'layout-reset', reason, origin, nodeCount: entries.length,
      discardedMeasurements: measuredBefore - this.layout.measurementCount, durationMs: performance.now() - started })
  }

  layoutEntry(id: string, fallback = 48): LayoutEntry {
    const estimate = this.#ports.options().viewport?.estimateHeight
    const block = this.engine.getBlock(id)!
    const count = block.type === 'list' || block.type === 'table' ? this.engine.getChildCount(id) : 0
    const height = estimate?.(block) ?? fallback
    return { id, estimatedHeight: this.#blocks.estimateHeight(block.type, count, height) }
  }

  #updateLayout(commit: Commit): void {
    const reset = patchRootLayout(this.engine, this.layout, commit.ops, id => this.layoutEntry(id))
    if (reset) this.#resetLayout(reset, commit.origin)
  }
}
