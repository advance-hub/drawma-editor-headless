import type { BlockRecord, DocumentReader } from '../core/index.ts'
import { validateNodeView, type NodeViewContext, type NodeViewInstance, type NodeViews } from './node-view.ts'
import type { BrowserRuntimeOptions } from './runtime-configuration.ts'

export interface MountedBlockRenderer {
  update?(block: BlockRecord): void
  dispose?(): void
}

export type BlockRenderer = (context: { readonly host: HTMLElement; readonly block: BlockRecord }) => MountedBlockRenderer | void

/** 仅管理嵌入视图。文本槽和虚拟容器的 DOM 仍由编辑器投影维护。 */
export class BlockViewManager {
  readonly #renderers: Readonly<Record<string, BlockRenderer>>
  readonly #fail: (error: unknown) => void

  constructor(renderers: Readonly<Record<string, BlockRenderer>> | undefined, fail: (error: unknown) => void) {
    this.#renderers = Object.freeze({ ...renderers })
    this.#fail = fail
  }

  has(type: string): boolean {
    return Object.hasOwn(this.#renderers, type)
  }

  mount(element: HTMLElement, block: BlockRecord, empty: boolean): MountedBlockRenderer | undefined {
    const render = Object.hasOwn(this.#renderers, block.type) ? this.#renderers[block.type] : undefined
    if (!render && (!empty || ['list', 'table', 'table-row'].includes(block.type))) return
    const host = element.ownerDocument.createElement('div')
    host.setAttribute('contenteditable', 'false')
    host.dataset.drawmaEmbed = ''
    element.append(host)
    if (!render) {
      host.textContent = block.type
      return
    }
    try { return render({ host, block }) ?? undefined }
    catch (error) { this.#fail(error) }
  }

  update(renderer: MountedBlockRenderer | undefined, block: BlockRecord): void {
    try { renderer?.update?.(block) }
    catch (error) { this.#fail(error) }
  }

  dispose(renderer?: MountedBlockRenderer): void {
    try { renderer?.dispose?.() }
    catch (error) { this.#fail(error) }
  }
}

/** 同一挂载只解析一次注册顺序。节点工厂失败时回落到原来的正文与嵌入投影。 */
export class RendererRegistry extends BlockViewManager {
  readonly #nodes?: NodeViews
  readonly #reader: DocumentReader
  readonly #host: HTMLElement
  readonly #editor: NodeViewContext['editor']
  readonly #readOnly: () => boolean
  readonly #report: (error: unknown) => void

  constructor(options: BrowserRuntimeOptions, reader: DocumentReader, host: HTMLElement,
    readOnly: () => boolean, fail: (error: unknown) => void) {
    super({ ...options.adapters?.fallbackRenderers, ...options.extensions?.renderers, ...options.renderers }, fail)
    this.#host = host
    this.#reader = reader
    this.#editor = options.nodeViewEditor
    this.#readOnly = readOnly
    this.#report = fail
    if (!options.nodeViews) return
    const schema = reader.schema
    this.#nodes = Object.freeze({ ...options.nodeViews })
    for (const [type, factory] of Object.entries(this.#nodes)) {
      if (type === schema.rootType || !schema.get(type) || typeof factory !== 'function') {
        throw new Error('NodeView 必须绑定已注册的非根块类型 ' + type)
      }
    }
  }

  override has(type: string): boolean {
    return (!!this.#nodes && Object.hasOwn(this.#nodes, type)) || super.has(type)
  }

  #context(block: BlockRecord): NodeViewContext {
    const readOnly = this.#readOnly()
    return { editor: readOnly ? undefined : this.#editor, document: this.#host.ownerDocument, block, readOnly }
  }

  createNode(block: BlockRecord, slots: readonly string[], allowsChildren: boolean): NodeViewInstance | undefined {
    const nodes = this.#nodes
    if (!nodes || !Object.hasOwn(nodes, block.type)) return
    let view: NodeViewInstance | undefined
    try {
      // 首次挂载尚未监听事务，不能让节点工厂改写已经投影的兄弟块。
      return this.#reader.readonly(() => {
        view = nodes[block.type](this.#context(block))
        validateNodeView(view, this.#host, block, slots, allowsChildren)
        return view
      })
    } catch (error) {
      this.#report(error)
      if (view) this.guard(() => view?.destroy?.())
    }
  }

  reuse(view: NodeViewInstance, block: BlockRecord): boolean {
    return this.guard(() => this.#reader.readonly(() => view.update?.(block, this.#context(block)))) === true
  }

  guard<T>(action: () => T): T | undefined {
    try { return action() }
    catch (error) { this.#report(error) }
  }
}
