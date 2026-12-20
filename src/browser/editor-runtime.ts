import type { RuntimeServices } from './runtime-services.ts'
import { nativeEditing } from './native-editing.ts'
import { BlockProjection, type BlockView } from './block-projection.ts'
import { HostBindings } from './host-bindings.ts'
import { EditController } from './edit-controller.ts'
import { RuntimeConfiguration, type BrowserRuntimeOptions, type BrowserRuntimeDynamicOptions } from './runtime-configuration.ts'
import type { FontType } from '../codec/font.ts'
import { RuntimeLifecycle } from './runtime-lifecycle.ts'
import type { DocumentReader, JsonObject, JsonValue, Point } from '../core/index.ts'
import type { BlockFormat } from './formatting.ts'
import { FormatController, type LinkEdit } from './format-controller.ts'
import type { InlineFormulaEdit } from './inline-formula-controller.ts'
import { InlineEdits, type InlineDraft } from './inline-edits.ts'
import { CommandRouter } from './command-router.ts'
import { CompositionController, type CompositionConflict } from './composition-controller.ts'
import { clipboardFor, type EditorClipboard } from './clipboard.ts'
import type { BrowserFindOptions, LogicalSelection } from './editing.ts'
import { LayoutIndex } from './layout-index.ts'
import { ViewportController } from './viewport-controller.ts'
import { SearchController } from './search-controller.ts'
import type { ListStyle } from './list-editing.ts'
import type { NumberingStyle } from '../list-numbering.ts'
import { SelectionController } from './selection-controller.ts'
import { SelectionBridge } from './selection-bridge.ts'
import { DomRanges } from './dom-ranges.ts'
import type { TableCommand } from './table-editing.ts'
import { TableController } from './table-controller.ts'
import { TextProjection } from './text-projection.ts'

export type { BlockRenderer, MountedBlockRenderer } from './block-view-manager.ts'
export type { CompositionConflict } from './composition-controller.ts'

export type { BrowserEditOptions, BrowserRuntimeDiagnostic, BrowserRuntimeDynamicOptions, BrowserRuntimeOptions,
  BrowserViewportOptions } from './runtime-configuration.ts'
export type { LayoutResetReason } from './root-layout.ts'
export type { LinkEdit } from './format-controller.ts'
export type { InlineFormulaEdit } from './inline-formula-controller.ts'

/** 编辑器独占正文槽，宿主可提供外壳和独立的不可编辑嵌入区。 */
export class EditorRuntime {
  readonly engine: DocumentReader
  readonly host: HTMLElement
  readonly layout: LayoutIndex
  readonly #config: RuntimeConfiguration
  readonly #blocks: BlockProjection
  readonly #router: CommandRouter
  readonly #lifecycle: RuntimeLifecycle
  readonly #selections: SelectionController
  protected readonly ranges: DomRanges
  readonly #search: SearchController
  readonly #formatting: FormatController
  readonly #inline: InlineEdits
  readonly #edits: EditController
  readonly #composition: CompositionController
  readonly #native: ReturnType<typeof nativeEditing>
  readonly #table: TableController
  readonly #viewport: ViewportController<BlockView>

  protected get services(): RuntimeServices { return {} }

  constructor(engine: DocumentReader, host: HTMLElement, options: BrowserRuntimeOptions = {}) {
    const services = this.services
    this.layout = new (services.LayoutIndex ?? LayoutIndex)()
    if (host.hasChildNodes()) throw new Error('Drawma editor requires an empty DOM host')
    const config = new RuntimeConfiguration(engine, host.ownerDocument, options)
    this.#config = config
    this.engine = config.reader
    this.#router = new CommandRouter(this.engine, {
      extensions: options.extensions,
      containerShortcut: options.adapters?.containerShortcut,
      newId: config.newId, canRetype: config.canRetype, canMoveText: config.canMoveText,
      canRetypeListItem: config.canRetypeListItem,
      textWithMarks: (selection, text) => this.#formatting.textWithMarks(selection, text),
    })
    const disposed = () => this.#lifecycle.disposed
    const paused = () => this.#lifecycle.commits.paused
    const composing = () => !!this.#composition.slot
    const blocked = (writing: boolean) => disposed() || paused() || composing() || (writing && !!config.current().readOnly)
    this.#search = new SearchController(this.engine, {
      createMatches: services.createMatches,
      workerFactory: () => config.current().createRegexWorker,
      reveal: id => this.#selections.revealBlock(id),
      disposed,
      focus: () => this.#selections.stored?.focus,
      views: () => this.#blocks.views.values(),
      visible: view => !paused() && view !== this.#composition.slot && host.contains(view.element),
      canReplace: () => !blocked(true),
      marksAt: point => this.#formatting.marksAt(point, true),
      apply: (edit, before) => {
        this.#edits.apply(edit, before)
        this.#selections.reveal({ anchor: edit.cursor, focus: edit.cursor })
      },
    })
    this.host = host
    const bindings = new HostBindings(host, paused, options.nodeViews ? event => this.#blocks.stopEvent(event) : undefined)
    const bridge: SelectionBridge = new SelectionBridge(host, this.engine, (id, slot) => this.#blocks.views.get(id)?.slots.get(slot),
      view => projection.canReadOffsets(view))
    this.#edits = new EditController(this, {
      router: this.#router, multiple: () => !!bridge.nativeRanges(),
      fallback: config.fallbackExecute, options: config.current,
      disposed, paused, composing,
      selections: () => this.#selections, formatting: () => this.#formatting,
      nativeSelection: () => bridge.nativeSelection(), newId: config.newId,
    })
    this.#table = new TableController(this.engine, {
      planMove: services.planMove, rectangle: services.rectangle,
      cellOutline: options.adapters?.cellOutline,
      blocked,
      writeGuard: () => config.writeGuard(blocked),
      ignores: bindings.ignores,
      multiple: () => !!bridge.nativeRanges(),
      activeSelection: () => bridge.hasNativeRange() ? bridge.nativeSelection() : this.#selections.stored,
      selection: () => this.#selections.current(),
      setSelection: selection => this.setSelection(selection),
      revealSelection: selection => {
        this.host.focus({ preventScroll: true })
        this.#selections.reveal(selection)
      },
      revealPoint: point => this.revealPoint(point),
      view: id => this.#blocks.views.get(id),
      virtual: id => this.#blocks.nested.has(id),
      tabAddsRow: () => config.current().tableTabAddsRow === true,
      canMoveText: config.canMoveText,
      newId: config.newId,
      execute: this.#edits.execute,
      apply: this.#edits.apply,
      showCell: point => this.getSlotElement(point.blockId, point.slot)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }),
      fail: config.fail,
    })
    this.#formatting = new FormatController(this.engine, host, bridge, this.#table, {
      planFont: services.planFont,
      linkDisplay: options.adapters?.linkDisplay,
      gradientMark: options.adapters?.textStyles?.gradientMark,
      defaultFontFamily: options.adapters?.defaultFontFamily,
      fontOperationLimit: options.adapters?.fontOperationLimit,
      blocked,
      newId: config.newId,
      applyLink: (edit, before) => {
        this.#edits.apply(edit, before)
        this.#formatting.exitLink(edit.cursor)
      },
      fontScope: () => this.#lifecycle.commits.fontScope,
      slot: point => this.getSlotElement(point.blockId, point.slot),
      selection: () => this.#selections.current(),
      setSelection: selection => this.setSelection(selection),
      canRetype: config.canRetype,
      endTyping: this.#edits.endTyping,
      execute: this.#edits.execute,
      replace: this.#edits.replace,
    })
    this.ranges = new DomRanges(this.engine, host, {
      bridge,
      paused: () => disposed() || paused(),
      composition: () => this.#composition.slot,
      selection: () => this.#selections.current(),
      slot: point => this.#blocks.views.get(point.blockId)?.slots.get(point.slot),
      reveal: selection => this.#selections.reveal(selection),
    })
    this.#inline = new InlineEdits(this.engine, {
      blocked: () => blocked(true) || !!this.#table.line || !!bridge.nativeRanges(),
      selection: () => this.#selections.current(),
      newId: config.newId,
      formatting: this.#formatting,
      replace: (range, run, before) => this.#edits.replace(range, run ? [[run]] : [], undefined, before),
      insertFirst: run => this.#native.input.insertIntoEmpty([[run]]),
      bridge,
      clean: view => projection.canReadOffsets(view),
    })
    const styles = options.adapters?.textStyles
    const projection: TextProjection = new TextProjection(host, node => bridge.slotFrom(node), {
      enabled: () => !!config.current().onDiagnostic,
      emit: config.diagnose,
    }, {
      apply: styles?.apply?.bind(styles), renderInlineFormula: options.renderInlineFormula,
      decorateAtom: options.adapters?.decorateAtom,
    }, services.textUpdates, options.nodeViews ? mutation => this.#blocks.observeDecoration(mutation) : undefined)
    this.#composition = new CompositionController(this.engine,
      conflict => config.current().onCompositionConflict?.(conflict), config.fail, services.recovery)
    if (options.viewport && options.viewport.element !== host && !options.viewport.element.contains(host)) {
      throw new Error('The editor viewport must contain its host')
    }
    this.#blocks = new BlockProjection(this.engine, host, options, {
      createChildWindows: services.createChildWindows,
      canIndent: options.adapters?.canIndent,
      decorateUnderline: options.adapters?.decorateUnderline,
      decorateTask: options.adapters?.decorateTask,
      selectForFold: options.foldLists ? selection => this.setSelection(selection) : undefined,
      suspendEmbeds: options.adapters?.suspendEmbeds,
      bridge, projection, table: this.#table,
      font: () => this.#lifecycle.commits.font,
      fontScope: () => this.#lifecycle.commits.fontScope,
      viewport: () => this.#viewport,
      hasViewport: !!options.viewport,
      layoutEntry: (id, fallback) => this.#lifecycle.commits.layoutEntry(id, fallback),
      composition: () => this.#composition.slot,
      readOnly: () => !!config.current().readOnly || paused(),
      disposed,
      selection: () => this.#selections.stored,
      execute: this.#edits.execute,
      fail: config.fail,
    })
    this.#viewport = new ViewportController(this.engine, host, this.layout, options.viewport, {
      createNestedViewport: services.createNestedViewport,
      views: this.#blocks.views, viewNodes: this.#blocks.viewNodes, nested: this.#blocks.nested,
      selection: () => this.#selections.stored,
      ranges: () => bridge.nativeRanges(),
      composition: () => this.#composition.slot?.blockId,
      emptyComposition: () => this.#composition.emptyDocument,
      topLevel: id => this.#topLevel(id),
      mount: id => this.#blocks.mount(id),
      unmount: view => this.#blocks.unmount(view),
      refreshHeaders: (block, entries) => this.#blocks.refreshHeaders(block, entries),
      refreshViewport: () => this.refreshViewport(),
      refreshProjection: () => this.#lifecycle.commits.refresh('layout'),
      listen: bindings.listen, cleanup: bindings.cleanup,
      disposed,
      fail: config.fail,
    })
    this.#selections = new SelectionController(host, bridge, {
      table: this.#table, formatting: this.#formatting, viewport: this.#viewport, blocks: this.#blocks,
      disposed, faulted: paused, composing,
      invalidate: this.#inline.invalidate,
      endTyping: this.#edits.endTyping,
      onReveal: () => config.current().onRevealBlock,
      fail: config.fail,
    })
    this.#native = nativeEditing(this, {
      fill: services.fill,
      config, edits: this.#edits, router: this.#router,
      blocks: this.#blocks, projection, viewport: this.#viewport,
      repairNativeStructure: () => this.#lifecycle.commits.repairNativeStructure(),
      bridge, selections: this.#selections, table: this.#table,
      composition: this.#composition, formatting: this.#formatting,
      blocked, ignores: bindings.ignores,
      font: () => this.#lifecycle.commits.font,
      fontScope: () => this.#lifecycle.commits.fontScope,
      topLevel: id => this.#topLevel(id),
      invalidateInlineEdits: this.#inline.invalidate,
    })
    this.#lifecycle = new RuntimeLifecycle(this.layout, {
      config, bindings, bridge, projection,
      blocks: this.#blocks, viewport: this.#viewport, composition: this.#composition,
      selections: this.#selections, native: this.#native, table: this.#table, edits: this.#edits,
      formatting: this.#formatting, search: this.#search, ranges: this.ranges,
      invalidateInlineEdits: this.#inline.invalidate,
    })
    this.#lifecycle.mount(engine)
  }

  get selection(): LogicalSelection | undefined {
    return this.#selections.snapshot()
  }

  /** 返回折叠光标下一次输入的格式副本，避免工具栏修改尚未提交的键入标记。 */
  getCaretMarks() {
    return this.#selections.getCaretMarks()
  }

  get overflowedCompositionConflicts(): number {
    return this.#composition.overflowed
  }

  /** 更新可变配置，保留正文、布局和嵌入渲染实例。 */
  updateOptions(options: BrowserRuntimeDynamicOptions): void {
    this.#lifecycle.updateOptions(options)
  }

  setSelection(selection: LogicalSelection): boolean {
    return this.#selections.set(selection)
  }

  /** 切换完整 DOM，供浏览器查找与辅助技术使用。 */
  setVirtualizationEnabled(enabled: boolean): void {
    this.#viewport.setVirtualizationEnabled(enabled)
  }

  findText(query: string, options?: BrowserFindOptions): readonly LogicalSelection[] {
    return this.#search.findText(query, options)
  }

  /** 仅供当前投影绘制高亮。正文或挂载窗口变化后应丢弃旧范围并重新枚举。 */
  mountedMatchRanges(query: string, options: Omit<BrowserFindOptions, 'limit'> = {}): Generator<StaticRangeInit> {
    return this.#search.mountedMatchRanges(query, options)
  }

  /** 返回绑定当前修订的查询句柄，不能把外部传入的范围当作正文写入位置。 */
  prepareRegex(query: string, options: Omit<BrowserFindOptions, 'limit'> = {}, signal?: AbortSignal) {
    return this.#search.prepareRegex(query, options, signal)
  }

  findMatch(query: string, index: number | 'fromCaret', options: Omit<BrowserFindOptions, 'limit'> = {}) {
    const match = this.#search.findMatch(query, index, options)
    if (match) this.#selections.revealBlock(match.selection.focus.blockId)
    return match
  }

  replaceText(query: string, replacement: string, target: 'all' | { index: number; revision: number },
    options: Omit<BrowserFindOptions, 'limit'> = {}): number {
    return this.#search.replaceText(query, replacement, target, options)
  }

  presenceSelection(): LogicalSelection | undefined {
    return this.ranges.presenceSelection()
  }

  presenceRange(selection: LogicalSelection): Range | undefined {
    return this.ranges.presenceRange(selection)
  }

  revealPoint(point: Point): boolean {
    return this.#selections.reveal({ anchor: point, focus: point })
  }

  applyHistory(direction: 'undo' | 'redo'): void {
    this.#edits.history(direction)
  }

  getMountedElement(id: string): HTMLElement | undefined {
    return this.#blocks.views.get(id)?.element
  }

  getSlotElement(id: string, slot = 'body'): HTMLElement | undefined {
    return this.#blocks.views.get(id)?.slots.get(slot)?.element
  }

  pinBlock(id: string): () => void {
    return this.#viewport.pinBlock(id)
  }

  refreshViewport(): void {
    if (!this.#lifecycle.disposed) this.#lifecycle.commits.refresh('viewport')
  }

  clipboard(selection?: LogicalSelection): EditorClipboard | undefined {
    return this.#native.clipboard.clipboard(selection)
  }

  toggleMark(type: string, attrs?: JsonObject): boolean {
    return this.#formatting.toggleMark(type, attrs)
  }

  setColor(type: 'color' | 'highlight' | 'dottedUnderline', value: string | null): boolean {
    return this.#formatting.setColor(type, value)
  }

  setTextGradient(id: string): boolean {
    return this.#formatting.setTextGradient(id)
  }

  setFont(type: FontType, value: string | number | null): boolean {
    return this.#formatting.setFont(type, value)
  }

  stepFontSize(step: -1 | 1): boolean {
    return this.#formatting.stepFontSize(step)
  }

  getDocumentFontFamily(): string | undefined {
    return this.#formatting.getDocumentFontFamily()
  }

  setDocumentFontFamily(value: string | null): boolean {
    return this.#formatting.setDocumentFontFamily(value)
  }

  clearFormatting(): boolean {
    return this.#formatting.clearFormatting()
  }

  prepareFormatBrush(): (() => boolean) | undefined {
    return this.#formatting.prepareFormatBrush()
  }

  prepareLink(): LinkEdit | undefined {
    return this.#formatting.prepareLink(this.#selections.current())
  }

  protected prepareInlineDraft(kind: string): InlineDraft | undefined {
    return this.#inline.prepare(kind)
  }

  prepareInlineFormula(atom?: HTMLElement): InlineFormulaEdit | undefined {
    return this.#inline.formula(atom)
  }

  inspectLink(anchor: HTMLAnchorElement): { href: string; edit?: LinkEdit } | undefined {
    return this.#formatting.inspectLink(anchor)
  }

  resizeColumn(action: number | 'wider' | 'narrower' | 'distribute' | 'fit'): boolean {
    return this.#table.resizeColumn(action)
  }

  /** 菜单归还焦点时只恢复原生部分，不重新创建逻辑选区。 */
  focusSelection(): boolean {
    return this.#selections.focus()
  }

  selectTableRange(scope: 'row' | 'column' | 'table', explicit = false): boolean {
    return this.#table.selectTableRange(scope, explicit)
  }

  /** 显式网格选择与普通文字选择分开，端点可反向，跨表拒绝。 */
  selectTableRectangle(start: string, end: string): boolean {
    return this.#table.selectTableRectangle(start, end)
  }

  get tableSelection() {
    const line = this.#table.line
    if (line) return { axis: line.axis, rows: line.rowSpan, columns: line.colSpan, ids: [...line.ids] } as const
  }

  /** others 为要一并拖动的同表单元格编号，每个合并组提供一个编号即可。 */
  prepareTableMove(id: string, axis: 'row' | 'column', others?: readonly string[]) {
    return this.#table.prepareTableMove(id, axis, others)
  }

  /** 以逻辑行列为准，零表示表格开头，行列数表示末尾。无需将当前选区移到目标表。 */
  insertTableLineAt(tableId: string, axis: 'row' | 'column', boundary: number): boolean {
    return this.#table.insertTableLineAt(tableId, axis, boundary)
  }

  editTable(command: TableCommand): boolean {
    return this.#table.editTable(command)
  }

  toggleList(style: ListStyle): boolean {
    return this.#edits.runSelection({ type: 'toggleList', style })
  }

  /** 整组按文档顺序移动。拖动期间发生文档提交或权限切换后，原手势不能继续使用。 */
  prepareBlockDrag(source: string, group?: readonly string[]) {
    return this.#native.drag.prepareBlockDrag(source, group)
  }

  prepareListDrag(source: string) {
    return this.#native.drag.prepareListDrag(source)
  }

  moveListItems(direction: -1 | 1): boolean {
    return this.#edits.runSelection({ type: 'moveListItems', direction })
  }

  /** 样式作用于整组连续的有序列表，数字只设置光标所在层的起点。 */
  setListNumbering(value: NumberingStyle | number): boolean {
    return this.#edits.runSelection({ type: 'setListNumbering', value })
  }

  /** 已符合目标样式时也返回成功，避免重复提交和原生格式回退。 */
  formatBlocks(format: BlockFormat): boolean {
    return this.#formatting.formatBlocks(format)
  }

  drainCompositionConflicts(): readonly CompositionConflict[] {
    return this.#composition.drain()
  }

  /** 页面离开前同步交给宿主，以便宿主先落盘或阻止离开。 */
  preserveComposition(): void {
    this.#lifecycle.preserveComposition()
  }

  dispose(): void {
    this.#native.clipboard.session.clear()
    this.#lifecycle.dispose()
  }

  executeExtension(id: string, command: string, input?: JsonValue): boolean {
    if (this.#lifecycle.disposed || this.#lifecycle.commits.paused || this.#config.current().readOnly || this.#composition.slot) return false
    return this.#edits.applyExtension(this.#router.extension(id, command, input))
  }

  extensionClipboard(id: string): EditorClipboard | undefined {
    if (this.#lifecycle.disposed) return
    const block = this.engine.getBlock(id)
    const text = block && this.#config.current().extensions?.copy(block)
    if (text !== undefined) return clipboardFor(this.#config.document, [[{ text }]])
  }

  #topLevel(id: string): string | undefined {
    let parent = this.engine.getParent(id)
    while (parent !== undefined && parent !== this.engine.rootId) {
      id = parent
      parent = this.engine.getParent(id)
    }
    if (parent !== undefined) return id
  }
}

export function createEditorRuntime(engine: DocumentReader, host: HTMLElement, options?: BrowserRuntimeOptions): EditorRuntime {
  return new EditorRuntime(engine, host, options)
}
