import type { DocumentReader, Operation } from '../core/index.ts'
import type { LayoutIndex, LayoutEntry, LayoutPosition } from './layout-index.ts'
import { listMarker, type Numbering } from '../list-numbering.ts'

export function projectOrdinal(element: HTMLElement, numbering: Numbering | undefined, rank: number, virtual: boolean): void {
  // 虚拟间隔也占用原生序号，必须给窗口内的每一项明确赋值，包括零。
  if (numbering && virtual) {
    const value = String(numbering.start + rank)
    if (element.getAttribute('value') !== value) element.setAttribute('value', value)
  } else if (element.hasAttribute('value')) element.removeAttribute('value')
  if (numbering && (numbering.numberingStyle || numbering.ancestors)) {
    const style = '"' + listMarker(numbering, rank) + '"'
    if (element.style.listStyleType !== style) element.style.listStyleType = style
  } else if (element.style.listStyleType.startsWith('"')) element.style.listStyleType = ''
}

export interface NestedLayout {
  readonly layout: LayoutIndex
  clearDom(container: HTMLElement): void
  entries(top: number, height: number, overscan: number, pins: ReadonlySet<string>): LayoutPosition[]
  render(container: HTMLElement, entries: readonly LayoutPosition[], numbering: Numbering | undefined, columns: number,
    mount: (id: string) => HTMLElement | undefined, preserve?: HTMLElement): ReadonlySet<HTMLElement>
}

export interface ChildWindows {
  configure(view: { id: string; children: HTMLElement }, active: boolean, ops?: readonly Operation[]): NestedLayout | undefined
  estimate(type: string, count: number, height: number): number
  invalidate(id: string): void
  clear(): void
}

export type CreateChildWindows = (engine: DocumentReader, windows: Map<string, NestedLayout>,
  entry: (id: string, fallback: number) => LayoutEntry) => ChildWindows

/** 保持组合输入所在行的原生节点在原父容器中，即使前后占位节点变化。 */
export function placeWindowNodes(container: HTMLElement, nodes: readonly HTMLElement[], preserve?: HTMLElement): ReadonlySet<HTMLElement> {
  const desired = new Set(nodes)
  const pivot = preserve?.parentElement === container ? nodes.indexOf(preserve!) : -1
  const nextKept = (node: ChildNode | null) => {
    while (node && !desired.has(node as HTMLElement)) node = node.nextSibling
    return node
  }
  if (pivot >= 0) {
    let next: HTMLElement = preserve!
    for (let index = pivot - 1; index >= 0; index--) {
      const node = nodes[index]
      let previous = next.previousSibling
      while (previous && !desired.has(previous as HTMLElement)) previous = previous.previousSibling
      if (node !== previous) container.insertBefore(node, next)
      next = node
    }
  }
  let next = nextKept(pivot < 0 ? container.firstChild : preserve!.nextSibling)
  for (let index = pivot + 1; index < nodes.length; index++) {
    const node = nodes[index]
    if (node !== next) container.insertBefore(node, next)
    next = nextKept(node.nextSibling)
  }
  return desired
}

export function clearNestedPosition(element: Element): void {
  element.removeAttribute('aria-rowindex')
  element.removeAttribute('aria-posinset')
  element.removeAttribute('aria-setsize')
  if (element.tagName === 'LI') element.removeAttribute('value')
}
