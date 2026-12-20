import type { DocumentReader } from '../core/index.ts'
import type { BlockView } from './block-projection.ts'
import type { LogicalSelection } from './editing.ts'
import { suspendMedia } from './hidden-media.ts'

interface FoldPorts {
  selection(): LogicalSelection | undefined
  blocked(): boolean
  select(selection: LogicalSelection): boolean
  suspendEmbeds(container: HTMLElement): void
}

/** 折叠是实例内的阅读偏好，以列表项编号跨越视图重挂和撤销。 */
export class ListFolds {
  readonly #folded = new Set<string>()
  readonly #engine: DocumentReader
  readonly #views: ReadonlyMap<string, BlockView>
  readonly #ports: FoldPorts

  constructor(engine: DocumentReader, views: ReadonlyMap<string, BlockView>, ports: FoldPorts) {
    this.#engine = engine
    this.#views = views
    this.#ports = ports
  }

  #contains(parent: string, id: string) {
    for (let child = id, owner = this.#engine.getParent(child); owner; child = owner, owner = this.#engine.getParent(child)) {
      if (owner === parent) return this.#engine.getBlock(child)?.type === 'list'
    }
    return false
  }

  #toggle(view: BlockView) {
    const { id } = view
    if (this.#ports.blocked() || this.#views.get(id) !== view) return
    if (!this.#folded.delete(id)) {
      const selection = this.#ports.selection()
      if (selection && (this.#contains(id, selection.anchor.blockId) || this.#contains(id, selection.focus.blockId))) {
        const point = { blockId: id, slot: 'body', offset: 0, assoc: 1 as const }
        if (!this.#ports.select({ anchor: point, focus: point })) return
      }
      this.#folded.add(id)
    }
    this.update(view)
  }

  reveal(id: string) {
    if (!this.#folded.size) return
    for (let child = id, owner = this.#engine.getParent(child); owner; child = owner, owner = this.#engine.getParent(child)) {
      if (!this.#folded.has(owner) || this.#engine.getBlock(child)?.type !== 'list') continue
      this.#folded.delete(owner)
      const view = this.#views.get(owner)
      if (view) this.update(view)
    }
  }

  releaseMoved(view: BlockView) {
    const previous = view.element.dataset.drawmaFoldOwner
    if (previous && this.#engine.getParent(view.id) !== previous) {
      view.element.hidden = false
      delete view.element.dataset.drawmaFoldOwner
    }
  }

  update(view: BlockView) {
    const { element, id } = view
    const folded = this.#folded.has(id)
    let nested = false
    for (const child of this.#engine.iterateChildren(id)) {
      if (this.#engine.getBlock(child)?.type !== 'list') continue
      nested = true
      const node = this.#views.get(child)?.element
      if (!node) continue
      if (folded) {
        if (!node.hidden) {
          suspendMedia(node)
          this.#ports.suspendEmbeds(node)
        }
        node.dataset.drawmaFoldOwner = id
        node.hidden = true
      } else if (node.dataset.drawmaFoldOwner === id) {
        delete node.dataset.drawmaFoldOwner
        node.hidden = false
      }
    }
    if (!nested) {
      view.fold?.remove()
      view.fold = undefined
      return
    }
    if (!view.fold) {
      const button = element.ownerDocument.createElement('button')
      button.type = 'button'
      button.contentEditable = 'false'
      button.dataset.drawmaEmbed = ''
      button.dataset.drawmaFold = ''
      button.onmousedown = event => event.preventDefault()
      button.onclick = event => {
        event.stopPropagation()
        if (view.fold === button) this.#toggle(view)
      }
      view.fold = button
      element.append(button)
    }
    view.fold.setAttribute('aria-expanded', String(!folded))
    view.fold.setAttribute('aria-label', folded ? '展开子列表' : '收起子列表')
    view.fold.textContent = folded ? '▸' : '▾'
  }
}
