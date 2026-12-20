import type { BrowserTextStyles } from './runtime-configuration.ts'
import { prepareBlockMove } from './block-drag.ts'
import { listDrop } from './list-drop.ts'
import { textMoveDestinationOffset, type Commit, type DocumentReader, type Operation, type Point, type Run } from '../core/index.ts'
import { caretPosition } from './caret.ts'
import { clipboardFor, writeClipboard } from './clipboard.ts'
import { containsPoint, mapSelection, orderedSelection, planDragRemoval, replaceSelection, samePoint,
  type BrowserEdit, type LogicalSelection } from './editing.ts'
import type { SelectionBridge } from './selection-bridge.ts'

const localDragMime = 'application/x-drawma-drag'

interface DragSelection {
  readonly token: string
  readonly revision: number
  readonly lines: readonly (readonly Run[])[]
  readonly ranges?: readonly LogicalSelection[]
}

type Lines = readonly (readonly Run[])[]
interface DragPorts {
  blocked(event: DragEvent): boolean
  readonly textStyles?: BrowserTextStyles
  hasFont(): boolean
  moveScope(): object | undefined
  selection(): LogicalSelection | undefined
  execute(ops: readonly Operation[], options: { selectionBefore?: LogicalSelection; selectionAfter?: LogicalSelection }): void
  reveal(selection: LogicalSelection): void
  mounted(id: string): HTMLElement | undefined
  newId(): string
  canMoveText(): boolean
  linesForRanges(ranges: readonly LogicalSelection[], portable?: boolean): Lines
  fitTransfer(lines: Lines, target: Point): Lines
  transfer(event: DragEvent, data: DataTransfer, selection: LogicalSelection): void
  applyEdit(edit: BrowserEdit, before: LogicalSelection): void
  fail(error: unknown): void
}

/** 只拥有当前拖动的源与映射，移动计划仍通过宿主的编辑事务执行。 */
export class DragController {
  private readonly engine: DocumentReader
  private readonly host: HTMLElement
  readonly #selectionBridge: SelectionBridge
  readonly #apple: boolean
  readonly #ports: DragPorts
  #dragging?: DragSelection

  constructor(engine: DocumentReader, host: HTMLElement, bridge: SelectionBridge, apple: boolean, ports: DragPorts) {
    this.engine = engine
    this.host = host
    this.#selectionBridge = bridge
    this.#apple = apple
    this.#ports = ports
  }


  #moveGuard() {
    // 授权即便恢复，旧手势也不能跨过宿主配置或文档修订的变化。
    const scope = this.#ports.moveScope()
    const revision = this.engine.revision
    return () => !!scope && this.#ports.moveScope() === scope && this.engine.revision === revision &&
      !this.#selectionBridge.nativeRanges()
  }

  #move(source: string, ops: readonly Operation[], before?: LogicalSelection, after?: LogicalSelection): void {
    this.#ports.execute(ops, { selectionBefore: before, selectionAfter: after })
    // 同步订阅方可能在提交时卸载编辑器或收回写权限。
    if (!this.#ports.moveScope()) return
    this.host.focus({ preventScroll: true })
    if (after) this.#ports.reveal(after)
    else this.#ports.mounted(source)?.scrollIntoView?.({ block: 'nearest' })
  }

  prepareBlockDrag(source: string, group?: readonly string[]) {
    const valid = this.#moveGuard()
    if (!valid()) return
    const move = prepareBlockMove(this.engine, source, group)
    if (!move) return
    const before = this.#ports.selection()
    const after = move.selection(before)
    return {
      isCurrent: valid,
      accepts: (target: string, side: 'before' | 'after') => valid() && !!move.plan(target, side),
      drop: (target: string, side: 'before' | 'after') => {
        if (!valid()) return false
        const build = move.plan(target, side)
        if (!build || !valid()) return false
        this.#move(source, build(), before, after)
        return true
      },
    }
  }

  prepareListDrag(source: string) {
    const valid = this.#moveGuard()
    if (!valid() || this.engine.getBlock(source)?.type !== 'list-item') return
    const inside = (point: Point) => {
      for (let id: string | undefined = point.blockId; id; id = this.engine.getParent(id)) {
        if (id === source) return true
      }
      return false
    }
    const before = this.#ports.selection()
    const point = { blockId: source, slot: 'body', offset: 0, assoc: 1 as const }
    const after = before && inside(before.anchor) && inside(before.focus) ? before : { anchor: point, focus: point }
    // 同一手势的多个候选落点最多需要一个新列表，避免在每次指针移动时分配标识。
    let id: string | undefined
    const allocate = () => id ??= this.#ports.newId()
    const plan = (target: string, side: 'before' | 'after' | 'inside') =>
      valid() ? listDrop(this.engine, source, target, side, allocate) : undefined
    return {
      accepts: (target: string, side: 'before' | 'after' | 'inside') => !!plan(target, side)?.length,
      drop: (target: string, side: 'before' | 'after' | 'inside') => {
        const operations = plan(target, side)
        if (!operations?.length || !valid()) return false
        this.#move(source, operations, before, after)
        return true
      },
    }
  }

  clear(): void { this.#dragging = undefined }

  map(commit: Commit): void {
    const dragging = this.#dragging
    if (dragging?.ranges) {
      const ranges = dragging.ranges.flatMap(range => {
        const mapped = mapSelection(range, commit)
        return mapped ? [mapped] : []
      })
      this.#dragging = { ...dragging, ranges: ranges.length === dragging.ranges.length ? ranges : undefined }
    }
  }

  readonly start = (event: DragEvent): void => {
    this.#dragging = undefined
    if (this.#ports.blocked(event) || !event.dataTransfer) return
    const point = this.#dropPoint(event)
    const current = this.#selectionBridge.nativeSelection()
    const ranges = this.#selectionBridge.nativeRanges() ?? (current && !samePoint(current.anchor, current.focus) ? [current] : [])
    if (!point || !ranges.some(range => containsPoint(this.engine, range, point))) return
    const lines = this.#ports.linesForRanges(ranges, false)
    const crypto = this.host.ownerDocument.defaultView?.crypto ?? globalThis.crypto
    const token = Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16)).join('-')
    // 同文档移动保留继承关系，拖到其他文档才需要补全实际字体。
    const runs = this.#ports.hasFont() ? this.#ports.linesForRanges(ranges) : lines
    writeClipboard(event.dataTransfer, clipboardFor(this.host.ownerDocument, runs, undefined, undefined, this.#ports.textStyles))
    event.dataTransfer.setData(localDragMime, token)
    event.dataTransfer.effectAllowed = 'copyMove'
    this.#dragging = { token, ranges, lines, revision: this.engine.revision }
  }

  readonly end = (): void => {
    const token = this.#dragging?.token
    if (!token) return
    // 某些浏览器先通知拖拽结束，再把 drop 派发给当前编辑器。
    this.host.ownerDocument.defaultView?.setTimeout(() => {
      if (this.#dragging?.token === token) this.#dragging = undefined
    }, 50)
  }

  #dragCopies(event: DragEvent): boolean { return this.#apple ? event.altKey : event.ctrlKey }

  readonly over = (event: DragEvent): void => {
    if (this.#ports.blocked(event)) return
    const data = event.dataTransfer
    if (data?.types.some(type => type === 'text/plain' || type === 'text/html')) {
      event.preventDefault()
      if (this.#dragging && data.types.includes(localDragMime)) data.dropEffect = this.#dragCopies(event) ? 'copy' : 'move'
    }
  }

  readonly drop = (event: DragEvent): void => {
    if (this.#ports.blocked(event) || !event.dataTransfer) return
    const dragging = this.#dragging
    this.#dragging = undefined
    const point = this.#dropPoint(event)
    if (!point) {
      event.preventDefault()
      return
    }
    try {
      if (dragging?.ranges?.length && dragging.token === event.dataTransfer.getData(localDragMime) && !this.#dragCopies(event) &&
          JSON.stringify(dragging.lines) === JSON.stringify(this.#ports.linesForRanges(dragging.ranges, false))) {
        event.preventDefault()
        const before = this.#selectionBridge.nativeSelection() ?? dragging.ranges[0]
        if (this.#ports.canMoveText() && dragging.revision === this.engine.revision && dragging.ranges.length === 1) {
          const edit = this.#semanticDrag(dragging.ranges[0], point, dragging.lines)
          if (edit) {
            this.#ports.applyEdit(edit, before)
            return
          }
        }
        const removal = planDragRemoval(this.engine, dragging.ranges, point, this.#ports.newId)
        if (!removal) return
        const { target } = removal
        const lines = this.#ports.fitTransfer(dragging.lines, target)
        const insertion = replaceSelection(this.engine, { anchor: target, focus: target }, lines, this.#ports.newId, removal.operations)
        this.#ports.applyEdit({ operations: [...removal.operations, ...insertion.operations], cursor: insertion.cursor }, before)
        return
      }
    } catch (error) {
      event.preventDefault()
      this.#ports.fail(error)
      return
    }
    this.#ports.transfer(event, event.dataTransfer, { anchor: point, focus: point })
  }

  #semanticDrag(selection: LogicalSelection, point: Point, lines: readonly (readonly Run[])[]): BrowserEdit | undefined {
    const [start, end] = orderedSelection(this.engine, selection)
    if (start.blockId !== end.blockId || start.slot !== end.slot || start.offset === end.offset ||
        containsPoint(this.engine, selection, point)) return
    // 只有目标能原样接受同一段正文时，拖拽才延续其身份。
    if (lines.length !== 1 || JSON.stringify(this.#ports.fitTransfer(lines, point)) !== JSON.stringify(lines)) return
    const source = { blockId: start.blockId, slot: start.slot, from: start.offset, to: end.offset }
    const destination = { blockId: point.blockId, slot: point.slot, offset: point.offset }
    return { operations: [{ kind: 'text.move', source, destination }],
      cursor: { ...point, offset: textMoveDestinationOffset(source, destination) + source.to - source.from } }
  }

  #dropPoint(event: DragEvent): Point | undefined {
    const target = caretPosition(this.host, event.clientX, event.clientY)
    const point = target && this.#selectionBridge.pointFrom(target[0], target[1], 1)
    return point && this.#selectionBridge.validPoint(point) ? point : undefined
  }
}
