import type { DocumentReader, Point, PositionMapping } from '../core/index.ts'
import { pointToDom, type SlotView } from './dom-slot.ts'
import { adjacentPoint, orderedSelection, type LogicalSelection } from './editing.ts'
import type { SelectionBridge } from './selection-bridge.ts'

interface RangePorts {
  readonly bridge: SelectionBridge
  paused(): boolean
  composition(): SlotView | undefined
  selection(): LogicalSelection | undefined
  slot(point: Point): SlotView | undefined
  reveal(selection: LogicalSelection): boolean
}

export class DomRanges {
  readonly engine: DocumentReader
  readonly host: HTMLElement
  readonly #ports: RangePorts
  /** 在 DOM 投影之前同步宿主保存的逻辑范围，与运行时共用订阅和释放顺序。 */
  onMapping?: (mapping: PositionMapping) => void

  constructor(engine: DocumentReader, host: HTMLElement, ports: RangePorts) {
    this.engine = engine
    this.host = host
    this.#ports = ports
  }

  get paused(): boolean { return this.#ports.paused() }
  get active(): boolean { return !this.paused && !this.#ports.composition() }

  /** 允许宿主工具栏获得焦点后继续使用保存的单选区。 */
  currentSelection(): LogicalSelection | undefined {
    if (this.active && !this.#ports.bridge.nativeRanges()) return this.#ports.selection()
  }

  /** 只发布当前编辑区的有效选区，焦点离开或输入法持有 DOM 时不使用旧缓存。 */
  presenceSelection(): LogicalSelection | undefined {
    if (!this.active || this.#ports.bridge.nativeRanges()) return
    const selection = this.#ports.bridge.nativeSelection(false)
    if (selection && this.#ports.bridge.validPoint(selection.anchor) && this.#ports.bridge.validPoint(selection.focus)) return selection
  }

  /** 仅投影已挂载的合法远端范围，绝不为远端选区滚动、聚焦或挂载离屏内容。 */
  presenceRange(selection: LogicalSelection): Range | undefined {
    if (!this.active) return
    if (!this.#ports.bridge.validPoint(selection.anchor) || !this.#ports.bridge.validPoint(selection.focus)) return
    const [start, end] = orderedSelection(this.engine, selection)
    const from = this.#ports.slot(start)
    const to = this.#ports.slot(end)
    if (!from || !to || !this.host.contains(from.element) || !this.host.contains(to.element)) return
    const a = pointToDom(from, start)
    const b = pointToDom(to, end)
    if (!a || !b) return
    const range = this.host.ownerDocument.createRange()
    range.setStart(...a)
    range.setEnd(...b)
    return range
  }

  /** 逐槽投影，不跨越虚拟间隔，不读取输入法持有的 DOM。 */
  *mountedRanges(selection: LogicalSelection): Generator<StaticRangeInit> {
    if (this.paused || !this.#ports.bridge.validPoint(selection.anchor) || !this.#ports.bridge.validPoint(selection.focus)) return
    const [start, end] = orderedSelection(this.engine, selection)
    for (let p: Point | undefined = start; p; p = adjacentPoint(this.engine, p, 1)) {
      const last = p.blockId === end.blockId && p.slot === end.slot
      const view = this.#ports.slot(p)
      if (view && view !== this.#ports.composition() && this.host.contains(view.element)) {
        const to = last ? end.offset : this.engine.getText(p.blockId, p.slot)!.length
        if (to > p.offset) {
          const fromDom = pointToDom(view, p)
          const toDom = pointToDom(view, { ...p, offset: to, assoc: -1 })
          if (fromDom && toDom) yield {
            startContainer: fromDom[0], startOffset: fromDom[1], endContainer: toDom[0], endOffset: toDom[1],
          }
        }
      }
      if (last) return
    }
  }

  reveal(selection: LogicalSelection): boolean {
    return this.active && this.#ports.reveal(selection)
  }
}
