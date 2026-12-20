import type { BlockRecord } from '../core/index.ts'
import type { Editor } from '../editor/editor.ts'

export interface NodeViewContext {
  /** 通过 mountDOMEditor 挂载可写视图时可用。 */
  readonly editor?: Editor
  readonly block: BlockRecord
  readonly document: Document
  readonly readOnly: boolean
}

export interface NodeViewInstance {
  readonly dom: HTMLElement
  /** 在 dom 内留出空容器，文本、选区和组合输入始终由编辑器维护。 */
  readonly contentSlots?: Readonly<Record<string, HTMLElement>>
  readonly childrenHost?: HTMLElement
  /** 仅在记录属性或读写权限变化时调用。未提供或返回 false 时重新创建。 */
  update?(block: BlockRecord, context: NodeViewContext): boolean
  stopEvent?(event: Event): boolean
  /** 忽略装饰区域的额外测量请求。正文槽内的变化始终进入原生输入检查。 */
  ignoreMutation?(mutation: MutationRecord): boolean
  /** 逻辑选区焦点进入和离开这个块。 */
  selectNode?(): void
  deselectNode?(): void
  destroy?(): void
}

export type NodeViewFactory = (context: NodeViewContext) => NodeViewInstance
export type NodeViews = Readonly<Record<string, NodeViewFactory>>

/** 仅接受当前文档中未被占用的根。不能借挂载挪走外部 DOM 或让两个槽共享正文。 */
export function validateNodeView(view: NodeViewInstance, host: HTMLElement, block: BlockRecord,
  slots: readonly string[], allowsChildren: boolean): void {
  const { dom, contentSlots, childrenHost } = view
  const document = host.ownerDocument
  const html = (element: HTMLElement) => element?.ownerDocument === document &&
    element.namespaceURI === 'http://www.w3.org/1999/xhtml' && !!element.style
  if (!html(dom) || dom.parentNode || dom.contains(host) || dom.hasAttribute('data-drawma-block')) {
    throw new Error('NodeView 需要当前文档内独立的 HTML 根')
  }
  if ((slots.length || allowsChildren) && dom.matches('[contenteditable], [data-drawma-embed]')) {
    throw new Error('NodeView 需要继承宿主的编辑权限')
  }
  const containers: HTMLElement[] = []
  const claim = (element: HTMLElement) => {
    if (!html(element) || !dom.contains(element) || element.hasChildNodes() ||
        containers.includes(element) || element.closest('[contenteditable], [data-drawma-embed]')) {
      throw new Error('NodeView 的编辑容器必须独立、留空并继承宿主的编辑权限')
    }
    containers.push(element)
  }
  for (const [name, element] of Object.entries(contentSlots ?? {})) {
    if (!slots.includes(name) || (element === dom && (slots.length > 1 || allowsChildren))) {
      throw new Error('NodeView 文本槽与文档结构不匹配')
    }
    claim(element)
  }
  if (childrenHost !== undefined) {
    if (!allowsChildren || (childrenHost === dom && slots.length)) throw new Error('NodeView 子块容器与文档结构不匹配')
    claim(childrenHost)
  }
  // 原生表格测量、单元格定位和列表编号依赖这些 HTML 关系。
  const type = block.type
  if ((type === 'table-row' && (dom.localName !== 'tr' || (childrenHost && childrenHost !== dom))) ||
      (type === 'table-cell' && dom.localName !== 'td') || (type === 'list-item' && dom.localName !== 'li') ||
      (type === 'table' && childrenHost && (childrenHost.localName !== 'tbody' || childrenHost.parentElement?.localName !== 'table')) ||
      (type === 'list' && childrenHost && childrenHost.localName !== (block.attrs.ordered ? 'ol' : 'ul'))) {
    throw new Error('NodeView 必须保留原生表格与列表的结构')
  }
}
