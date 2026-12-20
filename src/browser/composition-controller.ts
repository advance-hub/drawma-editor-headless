import type { DocumentReader, Point, PositionMapping, Run, WriteView } from '../core/index.ts'
import { nativeText, objectReplacement, type SlotView } from './dom-slot.ts'
import { textDifference, type LogicalSelection } from './editing.ts'

export interface CompositionConflict {
  readonly point: Point
  readonly baseRevision: number
  readonly engineGeneration: string
  readonly before: string
  readonly draft: string
  readonly reason: 'target-deleted' | 'overlapping-change' | 'invalid-input' | 'runtime-disposed' | 'read-only'
}

export interface CompositionRecovery {
  advance(reader: DocumentReader, id: string, previous: PositionMapping | undefined,
    mapping: PositionMapping, writes: WriteView): PositionMapping | undefined
  resolve(reader: DocumentReader, mapping: PositionMapping, start: Point, end: Point,
    before: string): LogicalSelection | 'target-deleted' | 'overlapping-change'
}

interface ActiveComposition {
  readonly slot: SlotView
  readonly scope?: Element | null
  readonly selection: LogicalSelection
  readonly before: string
  readonly revision: number
  readonly emptyDocument: boolean
  readonly cells?: { selection: LogicalSelection; replace(run: Run): boolean }
  mapping?: PositionMapping
  update?: string
  hasCompositionUpdate?: boolean
  deletionPending?: boolean
}

interface CompositionProjection {
  patch(slot: SlotView): void
  replace(selection: LogicalSelection, run: Run, before?: LogicalSelection): void
  insertFirst(text: string): void
  textWithMarks(selection: LogicalSelection, text: string): Run
  restoreSelection(): void
}

const draftCountLimit = 32
const draftByteLimit = 2 * 1024 * 1024

function draftBytes(conflict: CompositionConflict): number {
  return 2 * (conflict.before.length + conflict.draft.length + conflict.point.blockId.length + conflict.point.slot.length) + 128
}

function crossSlot({ anchor, focus }: LogicalSelection): boolean {
  return anchor.blockId !== focus.blockId || anchor.slot !== focus.slot
}

function draftText(composition: ActiveComposition): string {
  const { before, update } = composition
  if (update === '' && composition.deletionPending !== false) return before
  const native = compositionText(composition)
  return native !== before || !update || isExistingComposition(composition, update) ? native : textWithUpdate(composition, update)
}

function compositionText({ slot, emptyDocument }: ActiveComposition): string {
  const { element } = slot
  if (emptyDocument && element.childNodes.length === 1 && element.firstChild?.nodeName === 'BR') return ''
  return nativeText(element)
}

function textWithUpdate({ before, selection }: ActiveComposition, update: string): string {
  const { anchor, focus } = selection
  const crosses = crossSlot(selection)
  const from = crosses ? focus.offset : Math.min(anchor.offset, focus.offset)
  const to = crosses ? focus.offset : Math.max(anchor.offset, focus.offset)
  return before.slice(0, from) + update + before.slice(to)
}

function isExistingComposition({ before, selection }: ActiveComposition, data: string): boolean {
  if (crossSlot(selection)) return false
  const from = Math.min(selection.anchor.offset, selection.focus.offset)
  const to = Math.max(selection.anchor.offset, selection.focus.offset)
  const first = Math.max(0, to - data.length)
  const last = Math.min(from, before.length - data.length)
  return first <= last && before.slice(first, last + data.length).includes(data)
}

/** IME 草稿只属于当前读视图，不参与协同正文，直到映射并确认提交。 */
export class CompositionController {
  #active?: ActiveComposition
  #interrupted = false
  #conflicts: CompositionConflict[] = []
  #bytes = 0
  #overflowed = 0
  readonly #recovery?: CompositionRecovery
  readonly #reader: DocumentReader
  readonly #reportConflict: (conflict: CompositionConflict) => void
  readonly #reportError: (error: unknown) => void

  constructor(reader: DocumentReader, reportConflict: (conflict: CompositionConflict) => void, reportError: (error: unknown) => void,
    recovery?: CompositionRecovery) {
    this.#recovery = recovery
    this.#reader = reader
    this.#reportConflict = reportConflict
    this.#reportError = reportError
  }

  get slot(): SlotView | undefined { return this.#active?.slot }
  get emptyDocument(): boolean { return this.#active?.emptyDocument ?? false }
  get interrupted(): boolean { return this.#interrupted }
  get overflowed(): number { return this.#overflowed }

  start(slot: SlotView, selection: LogicalSelection, before: string,
    { emptyDocument = false, cells }: { emptyDocument?: boolean; cells?: ActiveComposition['cells'] } = {}): void {
    this.#interrupted = false
    this.#active?.scope?.removeAttribute('data-drawma-composing')
    // 只通知主动声明范围的外层容器。修改文本槽本身会使原生候选节点失效。
    const scope = slot.element.closest('[data-drawma-composition-scope]')
    scope?.setAttribute('data-drawma-composing', '')
    this.#active = { slot, selection, before, revision: this.#reader.revision, emptyDocument, scope, cells }
  }

  startEmpty(host: HTMLElement): void {
    const point = { blockId: this.#reader.rootId, slot: 'body', offset: 0, assoc: 1 } as const
    const slot = { blockId: point.blockId, name: point.slot, element: host, parts: [] }
    this.start(slot, { anchor: point, focus: point }, '', { emptyDocument: true })
  }

  update(data: string): void {
    if (!this.#active) return
    this.#active.hasCompositionUpdate = true
    this.#active.update = data
  }

  observeCandidate(data: string | null): void {
    // Chromium 取消时 input.data 仍可能是上一版拼音。仅在缺少 compositionupdate 时用它补全草稿。
    if (this.#active && !this.#active.hasCompositionUpdate && data !== null) this.#active.update = data
  }

  observeNativeInput(type: string): void {
    if (!this.#active) return
    if (type === 'deleteCompositionText') this.#active.deletionPending = true
    else if (type === 'insertFromComposition') this.#active.deletionPending = false
  }

  /** 返回仍在文档中、需要把原生候选换回模型正文的槽。删除的块由投影阶段释放。 */
  mapThrough(mapping: PositionMapping, writes: WriteView): SlotView | undefined {
    const composition = this.#active
    if (!composition) return
    if (composition.emptyDocument && this.#reader.getChildCount(this.#reader.rootId)) return this.cancel('overlapping-change')
    const { blockId } = composition.slot
    if (!this.#reader.getBlock(blockId)) {
      this.cancel('target-deleted')
      return
    }
    composition.mapping = this.#recovery?.advance(this.#reader, blockId, composition.mapping, mapping, writes)
    if (!composition.mapping) return this.cancel('overlapping-change')
  }

  cancel(reason: CompositionConflict['reason']): SlotView | undefined {
    const composition = this.#active
    if (!composition) return
    this.#active = undefined
    composition.scope?.removeAttribute('data-drawma-composing')
    this.#interrupted = true
    this.#saveConflict(composition, draftText(composition), reason)
    return composition.slot
  }

  drain(): readonly CompositionConflict[] {
    this.#bytes = 0
    return this.#conflicts.splice(0)
  }

  retainNativeDraft(point: Point, before: string, draft: string): void {
    this.#saveConflict({ selection: { anchor: point, focus: point }, before, revision: this.#reader.revision }, draft, 'invalid-input')
  }

  finish(data: string, projection: CompositionProjection): boolean {
    this.#interrupted = false
    const composition = this.#active
    if (!composition) return false
    this.#active = undefined
    const { slot, before, selection, mapping, cells } = composition
    composition.scope?.removeAttribute('data-drawma-composing')
    let native = compositionText(composition)
    // 原生清空候选后可能只剩一个占位 br，标题和普通文本槽同样不能把它写成换行。
    if ((!data || composition.deletionPending) && native === '\n' &&
        slot.element.childNodes.length === 1 && slot.element.firstChild?.nodeName === 'BR') native = ''
    // 最终选词可能先于原生回写。只有 DOM 完整匹配上次候选或候选清理后的状态时才替换它。
    const previous = composition.deletionPending ? '' : composition.update
    if (data && previous !== undefined && data !== previous && native === textWithUpdate(composition, previous)) {
      native = textWithUpdate(composition, data)
    }
    let change = textDifference(before, native)
    try {
      projection.patch(slot)
      // Chromium 取消时发空 update，并暂时删掉原选区。WebKit 删除旧候选后还可能显式提交空值。
      if (!data && composition.deletionPending !== false &&
          (composition.update === '' || (composition.deletionPending && change?.text === ''))) return true
      // Android 重新选中已有词时也会发送 update/end。不能因此替换正文或清空相邻单元格。
      if (!change && data && composition.update === data && isExistingComposition(composition, data)) return true
      if (cells) {
        // 原生候选只占手势起点一格，不能把局部文本差分当作整个矩形的替换值。
        const text = data || (change?.text && native)
        if (!text) return true
        if (text.includes(objectReplacement)) this.#saveConflict(composition, text, 'invalid-input')
        else if (this.#reader.revision !== composition.revision ||
          !cells.replace(projection.textWithMarks(cells.selection, text))) {
          this.#saveConflict(composition, text, 'overlapping-change')
        }
        return true
      }
      if (composition.emptyDocument) {
        const text = data || native
        if (text.includes(objectReplacement)) this.#saveConflict(composition, text, 'invalid-input')
        else if (text) projection.insertFirst(text)
        return true
      }
      if (crossSlot(selection)) {
        // 跨块时原生选区已收至焦点。候选与右侧正文有相同前缀时，最短差分可能移到重复字后面。
        const offset = selection.focus.offset
        const inserted = native.length - before.length
        const text = data || (inserted > 0 && native.startsWith(before.slice(0, offset)) && native.endsWith(before.slice(offset))
          ? native.slice(offset, offset + inserted) : change?.text)
        if (text) {
          if (this.#reader.revision !== composition.revision || text.includes(objectReplacement)) {
            // 跨槽组合没有可用的完整模型范围，保留曾经编辑的槽内草稿。
            this.#saveConflict(composition, native === before ? textWithUpdate(composition, text) : native,
              this.#reader.revision !== composition.revision ? 'overlapping-change' : 'invalid-input')
          } else projection.replace(selection, projection.textWithMarks(selection, text))
        }
        return true
      }
      const from = Math.min(selection.anchor.offset, selection.focus.offset)
      const to = Math.max(selection.anchor.offset, selection.focus.offset)
      if (change && (from !== change.from || to !== change.to)) {
        // 重复文字可能对应多个相同的差分。只在候选能还原原生正文时优先使用组合开始处的选区。
        const text = data || composition.update || ''
        if (native === textWithUpdate(composition, text)) change = { from, to, text }
        else if (from === to && text) {
          // 改选光标前的词时，最短差分会漏掉相同后缀，导致光标停在候选词中间。
          const start = to + native.length - before.length - text.length
          if (start >= 0 && start < to && native === before.slice(0, start) + text + before.slice(to)) {
            change = { from: start, to, text }
          }
        }
      } else if (!change && data) {
        change = { from, to, text: data }
        native = before.slice(0, from) + data + before.slice(to)
      }
      if (!change) return true
      if (change.text.includes(objectReplacement)) {
        this.#saveConflict(composition, native, 'invalid-input')
        return true
      }

      const point = { blockId: slot.blockId, slot: slot.name, offset: change.from, assoc: 1 } as const
      const end = { ...point, offset: change.to, assoc: change.from === change.to ? 1 : -1 } as const
      const target = mapping && this.#recovery
        ? this.#recovery.resolve(this.#reader, mapping, point, end, before)
        : this.#reader.revision === composition.revision ? { anchor: point, focus: end } : 'overlapping-change'
      if (typeof target === 'string') {
        this.#saveConflict(composition, native, target)
        return true
      }
      // 差分区间不表示用户原先的光标或反选方向。跨修订时继续使用映射后的范围。
      projection.replace(target, projection.textWithMarks(target, change.text), mapping ? undefined : selection)
      return true
    } catch (error) {
      this.#saveConflict(composition, native === before && data ? textWithUpdate(composition, data) : native, 'invalid-input')
      this.#reportError(error)
      return true
    } finally {
      projection.restoreSelection()
    }
  }

  #saveConflict(composition: Pick<ActiveComposition, 'selection' | 'before' | 'revision'>, draft: string, reason: CompositionConflict['reason']): void {
    if (draft === composition.before) return
    const conflict = Object.freeze({
      point: Object.freeze({ ...composition.selection.focus }),
      baseRevision: composition.revision,
      engineGeneration: this.#reader.engineGeneration,
      before: composition.before,
      draft,
      reason,
    })
    const bytes = draftBytes(conflict)
    if (bytes <= draftByteLimit) {
      while (this.#conflicts.length >= draftCountLimit || this.#bytes + bytes > draftByteLimit) {
        this.#bytes -= draftBytes(this.#conflicts.shift()!)
        this.#overflowed++
      }
      this.#conflicts.push(conflict)
      this.#bytes += bytes
    } else this.#overflowed++
    // 容量只限制内存保留，宿主仍可接收并持久化较大的原始草稿。
    try { this.#reportConflict(conflict) }
    catch (error) { this.#reportError(error) }
  }
}
