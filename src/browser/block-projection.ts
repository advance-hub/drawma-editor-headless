import { blockIndent, indentPadding, supportsBlockIndent, supportsIndent } from '../block-indent.ts'
import { blockUnderline } from '../block-underline.ts'
import { styleValue, type BlockStyleAdapter } from '../block-style.ts'
import { cellFormat, tableHeaders, type HeaderScope } from '../codec/table-format.ts'
import type { BlockRecord, DocumentReader, Operation } from '../core/index.ts'
import { resolvedNumbering } from '../list-numbering.ts'
import { RendererRegistry, type MountedBlockRenderer } from './block-view-manager.ts'
import type { SlotView } from './dom-text.ts'
import type { LogicalSelection } from './editing.ts'
import type { LayoutEntry, LayoutPosition } from './layout-index.ts'
import { clearNestedPosition, type NestedLayout, type ChildWindows, type CreateChildWindows, projectOrdinal } from './nested-layout.ts'
import type { NodeViewInstance } from './node-view.ts'
import type { BrowserRuntimeAdapters, BrowserRuntimeOptions } from './runtime-configuration.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import { ListFolds } from './list-folds.ts'
import type { TableController } from './table-controller.ts'
import { projectWidths } from './table-resize.ts'
import type { TextProjection } from './text-projection.ts'
import type { ViewportController } from './viewport-controller.ts'

export interface BlockView {
  fold?: HTMLButtonElement
  checkbox?: HTMLInputElement
  readonly id: string
  readonly element: HTMLElement
  children: HTMLElement
  readonly slots: Map<string, SlotView>
  readonly renderer?: MountedBlockRenderer
  readonly nodeView?: NodeViewInstance
}

function follows(previous: Node | null, next: Node | null): boolean {
  return previous?.nextSibling === next
}

function slotTag(block: BlockRecord): string {
  switch (block.type) {
    case 'heading': {
      const level = block.attrs.level
      return typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6 ? `h${level}` : 'h2'
    }
    case 'paragraph': return 'p'
    case 'quote': return 'blockquote'
    case 'code': return 'pre'
    default: return 'div'
  }
}

export function intrinsicGeometryChanged(before: BlockRecord, after: BlockRecord, canIndent = supportsBlockIndent,
  styles?: BlockStyleAdapter): boolean {
  if (before.type !== after.type || before.attrs.align !== after.attrs.align) return true
  if (canIndent(after.type) && blockIndent(before.attrs, styles) !== blockIndent(after.attrs, styles)) return true
  if (after.type === 'heading') return before.attrs.level !== after.attrs.level
  if (after.type === 'list') return before.attrs.ordered !== after.attrs.ordered ||
    styleValue(before.attrs, 'start', styles) !== styleValue(after.attrs, 'start', styles) ||
    styleValue(before.attrs, 'numberingStyle', styles) !== styleValue(after.attrs, 'numberingStyle', styles)
  if (after.type === 'list-item') return typeof before.attrs.taskChecked !== typeof after.attrs.taskChecked
  if (after.type === 'table-cell') return before.attrs.colSpan !== after.attrs.colSpan || before.attrs.rowSpan !== after.attrs.rowSpan
  return false
}

export function reportAttribute(element: HTMLElement, name: string, previous: string | null): void {
  if (previous === null) element.removeAttribute(name)
  else element.setAttribute(name, previous)
}

interface BlockPorts extends Pick<BrowserRuntimeAdapters, 'canIndent' | 'decorateUnderline' | 'decorateTask' | 'suspendEmbeds'> {
  readonly createChildWindows?: CreateChildWindows
  selectForFold?(selection: LogicalSelection): boolean
  readonly bridge: SelectionBridge
  readonly projection: TextProjection
  readonly table: TableController
  readonly hasViewport: boolean
  font(): string | undefined
  fontScope(): string | undefined
  viewport(): Pick<ViewportController<BlockView>, 'active' | 'unobserve' | 'schedule'>
  layoutEntry(id: string, fallback: number): LayoutEntry
  composition(): SlotView | undefined
  readOnly(): boolean
  disposed(): boolean
  selection(): LogicalSelection | undefined
  execute(ops: readonly Operation[], options?: { selectionBefore: LogicalSelection; selectionAfter: LogicalSelection }): void
  fail(error: unknown): void
}

/** 统一维护块标识、DOM 节点和嵌套布局，选区与视口只读取同一份挂载记录。 */
export class BlockProjection {
  readonly folds?: ListFolds
  readonly engine: DocumentReader
  readonly host: HTMLElement
  readonly #document: Document
  readonly canIndent: (type: string) => boolean
  readonly #ports: BlockPorts
  readonly #registry: RendererRegistry
  readonly #nodeState?: { pending: Set<string>; selected?: string }
  readonly #views = new Map<string, BlockView>()
  readonly #viewNodes = new WeakMap<Node, BlockView>()
  readonly #nested = new Map<string, NestedLayout>()
  readonly #children?: ChildWindows
  readonly #tableHeaders = new Map<string, ReadonlyMap<string, HeaderScope>>()
  readonly #pendingListTags = new Set<string>()

  constructor(engine: DocumentReader, host: HTMLElement, options: BrowserRuntimeOptions, ports: BlockPorts) {
    this.engine = engine
    this.host = host
    this.#document = host.ownerDocument
    this.#ports = ports
    this.#children = ports.createChildWindows?.(engine, this.#nested, ports.layoutEntry)
    this.canIndent = type => engine.schema.get(type)?.quoteContainer === true || (ports.canIndent ?? supportsBlockIndent)(type)
    this.#registry = new RendererRegistry(options, engine, host, ports.readOnly, ports.fail)
    if (options.nodeViews) this.#nodeState = { pending: new Set() }
    if (ports.selectForFold) this.folds = new ListFolds(engine, this.#views, {
      blocked: () => ports.disposed() || !!ports.composition(),
      suspendEmbeds: node => {
        // 嵌入组件异常不能让折叠状态与正文可见性脱节。
        try { ports.suspendEmbeds?.(node) }
        catch (error) { ports.fail(error) }
      },
      selection: () => ports.bridge.nativeSelection() ?? ports.selection(), select: ports.selectForFold,
    })
  }

  get views(): ReadonlyMap<string, BlockView> { return this.#views }
  get viewNodes(): Pick<WeakMap<Node, BlockView>, 'get' | 'has'> { return this.#viewNodes }
  get nested(): ReadonlyMap<string, NestedLayout> { return this.#nested }

  hasRenderer(type: string): boolean {
    return this.#registry.has(type)
  }

  invalidateSpans(id: string): void {
    this.#children?.invalidate(id)
  }

  setReadOnly(readOnly: boolean): void {
    let nodes: BlockView[] | undefined
    for (const view of this.#views.values()) {
      if (view.checkbox) view.checkbox.disabled = readOnly
      if (view.nodeView) (nodes ??= []).push(view)
    }
    if (!nodes) return
    for (const view of nodes) {
      // 父块已重建时，原来的子视图也已被释放。
      const block = this.engine.getBlock(view.id)
      if (block && view === this.#views.get(view.id)) this.updateNode(view, block)
    }
  }

  selectNode(id?: string): void {
    const state = this.#nodeState
    if (!state || id === state.selected) return
    const previous = state.selected && this.#views.get(state.selected)?.nodeView
    state.selected = id
    if (previous) this.#registry.guard(() => previous.deselectNode?.())
    const current = id && this.#views.get(id)?.nodeView
    if (current) this.#registry.guard(() => current.selectNode?.())
  }

  stopEvent(event: Event): boolean {
    let target = event.target as Node | null
    // 浏览器通常将键盘和输入事件派给可编辑根而非当前槽。
    if (target === this.host && /^(key|beforeinput|input|copy|cut|paste)/.test(event.type)) {
      target = this.#ports.bridge.nativeFocusSlot()?.element ?? target
    }
    for (let node = target; node && node !== this.host; node = node.parentNode) {
      const view = this.#viewNodes.get(node)?.nodeView
      if (view?.stopEvent && this.#registry.guard(() => view.stopEvent?.(event))) return true
    }
    return false
  }

  observeDecoration(mutation: MutationRecord): void {
    for (let node: Node | null = mutation.target; node && node !== this.host; node = node.parentNode) {
      const block = this.#viewNodes.get(node)
      if (!block) continue
      const view = block.nodeView
      if (view && !this.#registry.guard(() => view.ignoreMutation?.(mutation))) this.#ports.viewport().schedule()
      return
    }
  }

  clear(unobserve = false): void {
    for (const view of this.#views.values()) {
      if (unobserve) this.#ports.viewport().unobserve(view.element)
      this.#disposeRenderer(view)
    }
    this.#views.clear()
    this.#nested.clear()
    this.#children?.clear()
    this.#tableHeaders.clear()
    this.#pendingListTags.clear()
    this.#nodeState?.pending.clear()
  }

  flushDeferredViews(): void {
    const pending = this.#nodeState?.pending
    if (pending?.size && !this.#ports.composition()) {
      for (const id of pending) {
        pending.delete(id)
        const view = this.#views.get(id)
        const block = this.engine.getBlock(id)
        if (view && block) this.updateNode(view, block)
      }
    }
    if (!this.#ports.composition() && this.#pendingListTags.size) {
      for (const id of this.#pendingListTags) {
        const view = this.#views.get(id)
        const block = this.engine.getBlock(id)
        if (view && block?.type === 'list') this.#updateListElement(view, block)
        else this.#pendingListTags.delete(id)
      }
    }
  }

  #createSlot(block: BlockRecord, slot: string, element = this.#document.createElement(slotTag(block))): SlotView {
    element.dataset.drawmaSlot = slot
    element.style.whiteSpace = 'pre-wrap'
    const font = this.#ports.font()
    if (font && this.engine.schema.slot(block.type, slot)?.marks?.includes('fontFamily')) {
      element.style.fontFamily = font
    }
    const view = { blockId: block.id, name: slot, element, parts: [], fontScope: this.#ports.fontScope() }
    this.#ports.bridge.register(view)
    this.patchText(view, true)
    // 首次组装还未接入页面。等正文节点齐全再启用方向检测，避免浏览器反复扫描密集槽。
    element.dir = 'auto'
    return view
  }

  mount(id: string): BlockView | undefined {
    const mounted = this.#views.get(id)
    if (mounted) {
      if (mounted.element.dataset.drawmaType === 'list') this.folds?.releaseMoved(mounted)
      return mounted
    }
    const block = this.engine.getBlock(id)
    if (!block) return undefined
    const tag = block.type === 'table-row' ? 'tr' : block.type === 'table-cell' ? 'td' : block.type === 'list-item' ? 'li' : 'div'
    const definition = this.engine.schema.require(block.type)
    const names = Object.keys(definition.slots ?? {})
    const nodeView = this.#nodeState && this.#registry.createNode(block, names, !!definition.children)
    const element = nodeView?.dom ?? this.#document.createElement(tag)
    element.dataset.drawmaBlock = id
    element.dataset.drawmaType = block.type
    if (this.#ports.hasViewport && this.#ports.viewport().active &&
        this.engine.getParent(id) === this.engine.rootId) element.style.display = 'flow-root'
    const slots = new Map<string, SlotView>()
    for (const slot of names) {
      const provided = nodeView?.contentSlots
      const target = provided && Object.hasOwn(provided, slot) ? provided[slot] : undefined
      const textView = this.#createSlot(block, slot, target)
      slots.set(slot, textView)
      if (!target) element.append(textView.element)
    }

    if (nodeView && !names.length && !definition.children) element.setAttribute('contenteditable', 'false')
    const renderer = nodeView ? undefined : this.#registry.mount(element, block, !slots.size && !this.engine.getChildCount(id))
    const childTag = block.type === 'table' ? 'tbody' : block.type === 'list' ? block.attrs.ordered === true ? 'ol' : 'ul' :
      definition.quoteContainer ? 'blockquote' : 'div'
    const children = nodeView?.childrenHost ?? (block.type === 'table-row' ? element : this.#document.createElement(childTag))
    children.dataset.drawmaChildren = ''
    if (block.type === 'table' && !nodeView?.childrenHost) {
      const table = element.localName === 'table' ? element : this.#document.createElement('table')
      table.append(children)
      if (table !== element) element.append(table)
    }
    const view = { id, element, children, slots, renderer, nodeView }
    this.#views.set(id, view)
    this.#viewNodes.set(element, view)
    this.updateBlock(view, block)
    if (this.#ports.table.line?.ids.has(id)) this.#ports.table.paintLine(element, true)
    if (this.engine.getChildCount(id)) this.reconcileChildren(id)
    if (nodeView && this.#nodeState?.selected === id) this.#registry.guard(() => nodeView.selectNode?.())
    return view
  }

  updateNode(view: BlockView, block: BlockRecord): boolean {
    const node = view.nodeView
    if (!node) return true
    const active = this.#ports.composition()
    if (active && view.element.contains(active.element)) {
      this.#nodeState?.pending.add(block.id)
      return true
    }
    this.#nodeState?.pending.delete(block.id)
    // 列表切换编号时原生标签不同，不能悄悄替换宿主持有的容器。
    const listChanged = block.type === 'list' && node.childrenHost &&
      node.childrenHost.localName !== (block.attrs.ordered ? 'ol' : 'ul')
    if (!listChanged && this.#registry.reuse(node, block) && view.element === node.dom &&
        !(view.element.hasAttribute('contenteditable') && (view.slots.size || this.engine.schema.require(block.type).children)) &&
        (!node.childrenHost || (node.childrenHost === view.children && view.element.contains(view.children))) &&
        [...view.slots.values()].every(slot => view.element.contains(slot.element))) return true
    this.replace(view)
    return false
  }

  replace(view: BlockView): void {
    const container = view.element.parentNode
    const next = view.element.nextSibling
    this.unmount(view)
    const replacement = this.mount(view.id)
    if (container && replacement) container.insertBefore(replacement.element, next)
    this.#ports.viewport().schedule()
  }

  refreshHeaders(table: BlockRecord, windowRows?: readonly LayoutPosition[]): void {
    const previous = this.#tableHeaders.get(table.id)
    const next = tableHeaders(this.engine, table, windowRows)
    if (!previous && !next) return
    if (next) this.#tableHeaders.set(table.id, next)
    else this.#tableHeaders.delete(table.id)
    // 已移动的格子仍持有旧角色。只刷新角色发生变化的已挂载节点，保留正文和选区。
    const refresh = (id: string) => {
      const view = this.#views.get(id)
      const cell = view && this.engine.getBlock(id)
      if (view && cell) this.updateBlock(view, cell)
    }
    previous?.forEach((_, id) => { if (!next?.has(id)) refresh(id) })
    next?.forEach((scope, id) => { if (previous?.get(id) !== scope) refresh(id) })
  }

  updateBlock(view: BlockView, block: BlockRecord): void {
    if (this.canIndent(block.type)) {
      const indent = blockIndent(block.attrs, this.engine.blockStyles)
      // 自定义渲染器自行维护内边距，整块移动不能挤占图标与正文间距。
      const property = supportsIndent(block.type) ? 'paddingInlineStart' : 'marginInlineStart'
      if (indent || view.element.style[property]) {
        view.element.style[property] = indentPadding(indent)
        reportAttribute(view.element, 'dir', indent ? 'auto' : null)
      }
    }
    const body = view.slots.get('body')?.element
    if (body) {
      const active = (block.type === 'paragraph' || block.type === 'list-item') && blockUnderline(block.attrs, this.engine.blockStyles)
      if (active || body.hasAttribute('data-block-underline')) {
        reportAttribute(body, 'data-block-underline', active ? 'true' : null)
        this.#ports.decorateUnderline?.(body, active)
      }
    }
    const alignment = block.attrs.align
    view.element.style.textAlign = typeof alignment === 'string' && ['left', 'center', 'right', 'justify'].includes(alignment) ? alignment : ''
    if (block.type === 'list') this.#updateListElement(view, block)
    if (block.type === 'table') projectWidths(view.children.parentElement!, block, undefined, this.engine.blockStyles)
    if (block.type === 'list-item') this.#updateTask(view, block.attrs.taskChecked)
    if (block.type === 'table-cell') {
      const cell = view.element as HTMLTableCellElement
      const row = this.#tableHeaders.size ? this.engine.getParent(block.id) : undefined
      const table = row && this.engine.getParent(row)
      const scope = table ? this.#tableHeaders.get(table)?.get(block.id) : undefined
      const format = cellFormat(block.attrs, scope, this.engine.blockStyles)
      if (format.header) cell.setAttribute('role', format.headerScope === 'row' ? 'rowheader' : 'columnheader')
      else cell.removeAttribute('role')
      cell.style.fontWeight = format.header ? '600' : ''
      cell.style.verticalAlign = format.verticalAlign ?? ''
      cell.style.backgroundColor = format.background ?? (format.header ? 'rgba(128, 128, 128, 0.1)' : '')
      cell.colSpan = typeof block.attrs.colSpan === 'number' ? block.attrs.colSpan : 1
      cell.rowSpan = typeof block.attrs.rowSpan === 'number' ? block.attrs.rowSpan : 1
    }
    // 更新无障碍标题等级时保留活动文本节点与原生选区。
    if (block.type === 'heading') {
      for (const slot of view.slots.values()) {
        slot.element.setAttribute('role', 'heading')
        const level = block.attrs.level
        const value = String(typeof level === 'number' ? level : 2)
        slot.element.setAttribute('aria-level', value)
        slot.element.dataset.drawmaHeadingLevel = value
      }
    }
    this.#registry.update(view.renderer, block)
  }

  #updateTask(view: BlockView, checked: unknown): void {
    if (typeof checked !== 'boolean') {
      if (view.checkbox) {
        view.checkbox.remove()
        view.checkbox = undefined
        view.element.style.listStyleType = ''
      }
      return
    }
    if (!view.checkbox) {
      const input = this.#document.createElement('input')
      input.type = 'checkbox'
      input.dataset.drawmaTask = ''
      input.setAttribute('contenteditable', 'false')
      this.#ports.decorateTask?.(input)
      input.disabled = this.#ports.readOnly()
      input.addEventListener('change', () => {
        if (this.#ports.disposed() || this.#views.get(view.id) !== view || view.checkbox !== input) return
        const current = this.engine.getBlock(view.id)?.attrs.taskChecked
        if (typeof current !== 'boolean') return
        if (this.#ports.composition() || this.#ports.readOnly()) {
          input.checked = current
          return
        }
        try {
          const selection = this.#ports.selection()
          this.#ports.execute([{ kind: 'block.setAttrs', id: view.id, patch: { set: { taskChecked: input.checked } } }],
            selection && { selectionBefore: selection, selectionAfter: selection })
        } catch (error) {
          input.checked = current
          this.#ports.fail(error)
        }
      })
      view.checkbox = input
      view.element.style.listStyleType = 'none'
      view.element.prepend(input)
    }
    view.checkbox.checked = checked
    view.checkbox.setAttribute('aria-label', checked ? '标记为未完成' : '标记为已完成')
  }

  #updateListElement(view: BlockView, block: BlockRecord): void {
    const tag = block.attrs.ordered === true ? 'ol' : 'ul'
    if (view.children.localName === tag) {
      this.#updateListStart(view, block)
      this.#pendingListTags.delete(view.id)
      return
    }
    const composing = this.#ports.composition()
    if (composing && view.element.contains(composing.element)) {
      this.#pendingListTags.add(view.id)
      return
    }
    const list = this.#document.createElement(tag)
    list.dataset.drawmaChildren = ''
    while (view.children.firstChild) list.append(view.children.firstChild)
    view.children.replaceWith(list)
    view.children = list
    this.#updateListStart(view, block)
    this.#pendingListTags.delete(view.id)
  }

  #updateListStart(view: BlockView, block: BlockRecord) {
    const numbering = resolvedNumbering(this.engine, block)
    if (!numbering) return
    const list = view.children
    if (numbering.start !== 1) list.setAttribute('start', String(numbering.start))
    else list.removeAttribute('start')
    const digits = String(Math.max(Math.abs(numbering.start), numbering.start + this.engine.getChildCount(block.id) - 1)).length
    const style = numbering.numberingStyle
    const prefix = style === 'multilevel' ? numbering.ancestors?.join('.') : ''
    list.style.paddingInlineStart = prefix ? (prefix.length + digits + 3) + 'ch' :
      style === 'chinese' || style === 'chinese-parenthesized' ? (Math.min(4, digits) * 2 + 1) + 'em' :
      digits > 2 ? (digits + 2) + 'ch' : ''
    return numbering
  }

  #disposeRenderer(view: BlockView): void {
    this.#viewNodes.delete(view.element)
    const node = view.nodeView
    if (node) {
      if (view.id === this.#nodeState?.selected) this.#registry.guard(() => node.deselectNode?.())
      this.#registry.guard(() => node.destroy?.())
    }
    this.#registry.dispose(view.renderer)
  }

  unmount(view: BlockView): void {
    this.#ports.viewport().unobserve(view.element)
    for (const child of [...view.children.children]) {
      const childView = this.#viewNodes.get(child)
      if (childView) this.unmount(childView)
    }
    this.#disposeRenderer(view)
    this.#views.delete(view.id)
    this.#nested.delete(view.id)
    this.#tableHeaders.delete(view.id)
    this.#pendingListTags.delete(view.id)
    this.#nodeState?.pending.delete(view.id)
    view.element.remove()
  }

  patchText(view: SlotView, rebuild = false): void {
    this.#ports.projection.patch(view, this.engine.getText(view.blockId, view.name), rebuild)
  }

  reconcileChildren(id: string, ops?: readonly Operation[]): void {
    const view = this.#views.get(id)
    const container = id === this.engine.rootId ? this.host : view?.children
    if (!container) return
    const length = this.engine.getChildCount(id)
    if (view && length && container !== view.element && !view.element.contains(container)) view.element.append(container)
    const list = container.localName === 'ol' || container.localName === 'ul' ? this.engine.getBlock(id) : undefined
    const numbering = view && list ? this.#updateListStart(view, list) : undefined
    if (view && this.configureNested(view, ops)) return
    if (view && container.localName === 'tbody') this.refreshHeaders(this.engine.getBlock(id)!)
    const children = this.engine.getChildren(id)
    let next: Node | null = null
    for (let i = children.length - 1; i >= 0; i--) {
      const mounted = this.mount(children[i])
      if (!mounted) continue
      const { element } = mounted
      if (element.parentNode !== container) clearNestedPosition(element)
      if (list) projectOrdinal(element, numbering, i, false)
      if (element.parentNode !== container || !follows(element, next)) container.insertBefore(element, next)
      next = element
    }
    if (view?.element.localName === 'li') this.folds?.update(view)
  }

  configureNested(view: BlockView, ops?: readonly Operation[]): NestedLayout | undefined {
    return this.#children?.configure(view, this.#ports.viewport().active, ops)
  }

  estimateHeight(type: string, count: number, height: number): number {
    return this.#children?.estimate(type, count, height) ?? height
  }

  removeRetiredChildren(id: string): void {
    const container = id === this.engine.rootId ? this.host : this.#views.get(id)?.children
    if (!container) return
    for (const child of [...container.children]) {
      const view = this.#viewNodes.get(child)
      if (view && this.engine.getParent(view.id) !== id) this.unmount(view)
    }
    const view = this.#views.get(id)
    if (view && container !== view.element && !view.nodeView?.childrenHost && !container.childNodes.length) container.remove()
  }
}
