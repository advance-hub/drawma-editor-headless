import type { BlockRecord, DocumentReader } from '../core/index.ts'
import type { LogicalSelection } from './editing.ts'
import type { BrowserViewportOptions } from './editor-runtime.ts'
import type { LayoutIndex, LayoutPosition, ScrollAnchor } from './layout-index.ts'
import { placeWindowNodes, type NestedLayout } from './nested-layout.ts'

interface WindowView {
  readonly id: string
  readonly element: HTMLElement
  readonly children: HTMLElement
}

interface NestedViewport {
  capture(id: string, element: HTMLElement): void
  render(viewport: BrowserViewportOptions, height: number, roots: ReadonlyMap<string, LayoutPosition>,
    pinned: ReadonlySet<string>, composition: string | undefined, measure: boolean): number
  clear(): void
}

export type CreateNestedViewport = <V extends WindowView>(engine: DocumentReader, host: HTMLElement,
  ports: ViewportPorts<V>, top: (element: HTMLElement) => number, observe: (element: HTMLElement) => void,
  changed: () => void) => NestedViewport

interface ViewportPorts<V extends WindowView> {
  readonly createNestedViewport?: CreateNestedViewport
  readonly views: ReadonlyMap<string, V>
  readonly viewNodes: Pick<WeakMap<Node, V>, 'get'>
  readonly nested: ReadonlyMap<string, NestedLayout>
  selection(): LogicalSelection | undefined
  ranges(): readonly LogicalSelection[] | undefined
  composition(): string | undefined
  emptyComposition(): boolean
  topLevel(id: string): string | undefined
  mount(id: string): V | undefined
  unmount(view: V): void
  refreshHeaders(block: BlockRecord, entries: readonly LayoutPosition[]): void
  refreshViewport(): void
  refreshProjection(): void
  listen(target: EventTarget, event: string, listener: EventListener): void
  cleanup(callback: () => void): void
  disposed(): boolean
  fail(error: unknown): void
}

/** 根块和嵌套行共享同一轮测量与锚点修正，打印期间临时展开全部内容。 */
export class ViewportController<V extends WindowView> {
  readonly engine: DocumentReader
  readonly host: HTMLElement
  readonly layout: LayoutIndex
  readonly #document: Document
  readonly #viewport?: BrowserViewportOptions
  readonly #page: boolean
  readonly #ports: ViewportPorts<V>
  readonly #observed = new Set<HTMLElement>()
  #nestedChanged = false
  #mounted = false
  #pins = new Map<string, number>()
  #spacers: HTMLElement[] = []
  #frame: number | undefined
  #resizeObserver?: ResizeObserver
  #viewportWidth = 0
  #visibleTop = 0
  #visibleHeight = 0
  #anchor?: ScrollAnchor
  readonly #nested?: NestedViewport
  #virtualizationEnabled = true
  #eligible: boolean
  #printCleanup?: () => void
  #restoreNativeAnchor?: () => void

  constructor(engine: DocumentReader, host: HTMLElement, layout: LayoutIndex, viewport: BrowserViewportOptions | undefined,
    ports: ViewportPorts<V>) {
    this.engine = engine
    this.host = host
    this.layout = layout
    this.#document = host.ownerDocument
    this.#viewport = viewport
    this.#page = !!viewport && viewport.element === this.#document.scrollingElement
    this.#eligible = viewport?.shouldVirtualize?.(engine) ?? true
    this.#ports = ports
    this.#nested = ports.createNestedViewport?.(engine, host, ports, element => this.#viewportTop(element),
      element => this.#observe(element), () => { this.#nestedChanged = true })
  }

  get spacers(): readonly HTMLElement[] { return this.#spacers }

  resetWindow(): void {
    this.#spacers = []
    this.#clearAnchors()
  }

  removeSpacers(): void {
    for (const spacer of this.#spacers) spacer.remove()
    this.#spacers = []
  }

  #observe(element: HTMLElement): void {
    if (this.#observed.has(element)) return
    this.#observed.add(element)
    this.#mounted = true
    this.#resizeObserver?.observe(element)
  }

  unobserve(element: HTMLElement): void {
    if (this.#observed.delete(element)) this.#resizeObserver?.unobserve(element)
  }

  forget(id: string): void {
    this.#pins.delete(id)
  }

  dispose(): void {
    if (this.#frame !== undefined) this.#document.defaultView?.cancelAnimationFrame(this.#frame)
    this.#frame = undefined
    this.#resizeObserver?.disconnect()
    this.#observed.clear()
    this.#printCleanup?.()
    this.#printCleanup = undefined
    this.#pins.clear()
    this.resetWindow()
  }

  get active(): boolean {
    return !!this.#viewport && this.#eligible && this.#virtualizationEnabled && !this.#printCleanup
  }

  #syncAnchor(): void {
    if (!this.active) {
      this.#restoreNativeAnchor?.()
      this.#restoreNativeAnchor = undefined
      this.#clearAnchors()
      return
    }
    if (this.#restoreNativeAnchor) return
    const { style } = this.#viewport!.element
    const before = style.getPropertyValue('overflow-anchor')
    const priority = style.getPropertyPriority('overflow-anchor')
    style.setProperty('overflow-anchor', 'none')
    this.#restoreNativeAnchor = () => {
      if (before) style.setProperty('overflow-anchor', before, priority)
      else style.removeProperty('overflow-anchor')
    }
  }

  /** 布局索引更新后、挂载子块之前切换；此时不在回调内触发第二次投影。 */
  checkEligibility(): boolean {
    if (!this.#viewport?.shouldVirtualize) return false
    const active = this.active
    this.#eligible = this.#viewport.shouldVirtualize(this.engine)
    if (active !== this.active) this.#syncAnchor()
    return active !== this.active
  }

  setVirtualizationEnabled(enabled: boolean): void {
    if (this.#ports.disposed() || !this.#viewport || this.#virtualizationEnabled === enabled) return
    const active = this.active
    this.#virtualizationEnabled = enabled
    if (this.active !== active) {
      this.#syncAnchor()
      this.#ports.refreshProjection()
    }
  }

  pinBlock(id: string): () => void {
    this.#pins.set(id, (this.#pins.get(id) ?? 0) + 1)
    this.schedule()
    let released = false
    return () => {
      if (released) return
      released = true
      const count = (this.#pins.get(id) ?? 1) - 1
      if (count) this.#pins.set(id, count)
      else this.#pins.delete(id)
      this.schedule()
    }
  }

  connect(): void {
    const viewport = this.#viewport
    if (!viewport) return
    const element = viewport.element
    if (viewport.overscan !== undefined && (!Number.isFinite(viewport.overscan) || viewport.overscan < 0)) {
      throw new RangeError('Viewport overscan must be finite and nonnegative')
    }
    this.#syncAnchor()
    this.#ports.cleanup(() => {
      this.#restoreNativeAnchor?.()
      this.#restoreNativeAnchor = undefined
    })
    const scrolled = () => {
      this.#clearAnchors()
      this.schedule()
    }
    // 整页滚动由文档派发。部分宿主只转发窗口事件，同一轮仍合并成一帧。
    this.#ports.listen(this.#page ? this.#document : element, 'scroll', scrolled)
    const window = this.#document.defaultView
    if (window) {
      if (this.#page) this.#ports.listen(window, 'scroll', scrolled)
      this.#ports.listen(window, 'resize', () => this.schedule())
      this.#ports.listen(window, 'beforeprint', this.#beforePrint)
      this.#ports.listen(window, 'afterprint', this.#afterPrint)
      if (window.ResizeObserver) {
        this.#resizeObserver = new window.ResizeObserver(() => this.schedule())
        this.#resizeObserver.observe(this.#page ? this.host : element)
      }
    }
    if (this.active) this.update()
  }

  schedule(): void {
    if (!this.active || this.#ports.disposed() || this.#frame !== undefined) return
    const window = this.#document.defaultView
    if (!window?.requestAnimationFrame) return
    this.#frame = window.requestAnimationFrame(() => {
      this.#frame = undefined
      try { this.#ports.refreshViewport() }
      catch (error) { this.#ports.fail(error) }
    })
  }

  captureAnchor(): void {
    this.#anchor ??= this.layout.captureAnchor(this.#visibleTop)
  }

  #clearAnchors(): void {
    this.#anchor = undefined
    this.#nested?.clear()
  }

  captureNestedAnchor(id: string): void {
    if (this.active) this.#nested?.capture(id, this.#viewport!.element)
  }

  #viewportTop(element: HTMLElement): number {
    // 文档根元素的边框随内容滚动，浏览器视口的上边界始终在屏幕坐标 0。
    return this.#page ? 0 : element.getBoundingClientRect().top + element.clientTop
  }

  update(): void {
    const element = this.#viewport?.element
    if (!element) return
    const inset = this.#page
      ? this.host.clientTop + (parseFloat(this.#document.defaultView?.getComputedStyle(this.host).paddingTop ?? '') || 0)
      : 0
    const offset = element === this.host ? inset :
      this.host.getBoundingClientRect().top - this.#viewportTop(element) + element.scrollTop + inset
    const height = Math.max(1, element.clientHeight || (this.#page && this.#document.defaultView?.innerHeight) || 0)
    const atEnd = element.scrollTop > 0 && Math.abs(element.scrollHeight - element.scrollTop - height) <= 1
    const width = this.#page ? this.host.clientWidth : element.clientWidth
    if (width !== this.#viewportWidth) {
      this.#viewportWidth = width
      this.layout.invalidateMeasurements()
      for (const nested of this.#ports.nested.values()) nested.layout.invalidateMeasurements()
    }
    this.#visibleTop = Math.max(0, element.scrollTop - offset)
    this.#visibleHeight = height
    // 短行可能只占预估高度的一小部分。限制每帧重新测量次数，未填满时下一帧继续。
    for (let pass = 0; pass < 3; pass++) {
      this.captureAnchor()
      const anchor = this.#anchor
      this.#anchor = undefined
      this.#nestedChanged = false
      const nestedDelta = this.render(true)
      this.#nested?.clear()
      let changed = this.#nestedChanged
      // 更新数值索引不会改动 DOM，逐项测量可避免每帧为每块分配临时数组。
      for (const child of this.host.children) {
        const view = this.#ports.viewNodes.get(child)
        if (!view) continue
        const measured = view.element.getBoundingClientRect().height
        if (measured > 0 && this.layout.measure(view.id, measured)) changed = true
      }
      if (atEnd) {
        // 文末包含纸张内边距和页尾，滚动范围由浏览器的实际布局决定。
        const end = Math.max(0, element.scrollHeight - height)
        if (Math.abs(end - element.scrollTop) > .5) element.scrollTop = end
      } else if (anchor && (offset <= element.scrollTop || element === this.host)) {
        const stabilized = Math.max(0, this.layout.restoreAnchor(anchor) + nestedDelta)
        if (Math.abs(stabilized - this.#visibleTop) > .5) element.scrollTop = stabilized + offset
      }
      const top = Math.max(0, element.scrollTop - offset)
      if (!changed && this.#visibleTop === top) return
      this.#visibleTop = top
    }
    this.#mounted = false
    this.render()
    if (this.#mounted) this.schedule()
  }

  render(measureNested = false): number {
    const viewport = this.#viewport
    if (!viewport || this.#ports.emptyComposition()) return 0
    const overscan = viewport.overscan ?? 200
    const visible = this.layout.range(this.#visibleTop - overscan, this.#visibleTop + this.#visibleHeight + overscan)
    const active = new Map<string, LayoutPosition>()
    for (const entry of visible) active.set(entry.id, entry)
    const pinned = new Set(this.#pins.keys())
    for (const range of this.#ports.ranges() ?? []) {
      pinned.add(range.anchor.blockId)
      pinned.add(range.focus.blockId)
    }
    const composition = this.#ports.composition()
    const selection = this.#ports.selection()
    for (const id of [selection?.anchor.blockId, selection?.focus.blockId, composition]) {
      if (id !== undefined) pinned.add(id)
    }
    for (const id of pinned) {
      const top = this.#ports.topLevel(id)
      const entry = top === undefined ? undefined : this.layout.position(top)
      if (entry) active.set(entry.id, entry)
    }

    const nodes: HTMLElement[] = []
    let position = 0
    let spacerIndex = 0
    const spacer = (height: number) => {
      if (height <= 0) return
      let node = this.#spacers[spacerIndex]
      if (!node) {
        node = this.#document.createElement('div')
        node.dataset.drawmaSpacer = ''
        node.setAttribute('contenteditable', 'false')
        node.setAttribute('aria-hidden', 'true')
        this.#spacers[spacerIndex] = node
      }
      spacerIndex++
      const cssHeight = `${height}px`
      if (node.style.height !== cssHeight) node.style.height = cssHeight
      nodes.push(node)
    }
    const layoutEntries = active.size === visible.length ? visible : [...active.values()].sort((a, b) => a.rank - b.rank)
    for (const entry of layoutEntries) {
      const view = this.#ports.mount(entry.id)
      if (!view) continue
      spacer(entry.top - position)
      nodes.push(view.element)
      position = entry.top + entry.height
      this.#observe(view.element)
    }
    spacer(this.layout.totalHeight - position)

    const composingRoot = composition && this.#ports.topLevel(composition)
    const desired = placeWindowNodes(this.host, nodes, composingRoot ? this.#ports.views.get(composingRoot)?.element : undefined)
    const nestedDelta = this.#nested?.render(viewport, this.#visibleHeight, active, pinned, composition, measureNested) ?? 0
    for (const node of [...this.host.children]) {
      if (desired.has(node as HTMLElement)) continue
      if (this.#ports.nested.size) this.#nestedChanged = true
      const view = this.#ports.viewNodes.get(node)
      if (view) this.#ports.unmount(view)
      else node.remove()
    }
    // 浏览器或宿主也可能先行移除块，这些节点无法从当前子节点列表中找到。
    for (const node of this.#observed) {
      if (this.host.contains(node)) continue
      const view = this.#ports.viewNodes.get(node)
      if (view && this.#ports.views.get(view.id) === view) this.#ports.unmount(view)
      else this.unobserve(node)
    }
    this.#spacers.length = spacerIndex
    return nestedDelta
  }

  #beforePrint = (): void => {
    const element = this.#viewport?.element
    if (!element || !this.active || this.#ports.disposed()) return
    const scrollTop = element.scrollTop
    const properties = ['overflow-x', 'overflow-y', 'height', 'max-height'].map((name) =>
      [name, element.style.getPropertyValue(name), element.style.getPropertyPriority(name)] as const)
    this.#printCleanup = () => {
      for (const [name, value, priority] of properties) {
        if (value) element.style.setProperty(name, value, priority)
        else element.style.removeProperty(name)
      }
      element.scrollTop = scrollTop
    }
    // 浏览器生成打印快照前，分隔占位换为全部文档内容并解除滚动容器裁切。
    element.style.setProperty('overflow-x', 'visible', 'important')
    element.style.setProperty('overflow-y', 'visible', 'important')
    element.style.setProperty('height', 'auto', 'important')
    element.style.setProperty('max-height', 'none', 'important')
    this.#ports.refreshProjection()
  }

  #afterPrint = (): void => {
    if (!this.#printCleanup) return
    this.#printCleanup()
    this.#printCleanup = undefined
    this.#ports.refreshProjection()
  }
}
