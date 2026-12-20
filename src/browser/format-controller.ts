import type { RuntimeServices } from './runtime-services.ts'
import { fontMark, visibleMarks, type FontType } from '../codec/font.ts'
import type { BrowserTextStyles } from './runtime-configuration.ts'
import type { DocumentReader, JsonObject, Mark, Operation, Point, Run } from '../core/index.ts'
import { objectReplacement, safeLink } from './dom-text.ts'
import { orderedSelection, samePoint, type BrowserEdit, type LogicalSelection } from './editing.ts'
import { blockFormatOperations, brushStyles, documentFontOperations, formatSelection, linkTarget, readDocumentFontFamily, typingFormat, type BlockFormat } from './formatting.ts'
import type { SelectionBridge } from './selection-bridge.ts'
import type { TableController } from './table-controller.ts'

export interface LinkDisplay<Mode extends string = string> {
  readonly preview?: JsonObject
  readonly modes: readonly Mode[]
  convert(mode: Mode): boolean
  updatePreview(data: JsonObject): boolean
}

export type LinkDisplayFactory = (engine: DocumentReader, range: LogicalSelection, href: string, current: () => boolean,
  newId: () => string, apply: (edit: BrowserEdit) => void) => LinkDisplay | undefined

export interface LinkEdit {
  readonly href?: string
  readonly hasLink: boolean
  readonly insert: boolean
  readonly display?: LinkDisplay
  apply(href: string | null, label?: string): boolean
}

interface FormatPorts extends Pick<RuntimeServices, 'planFont'> {
  readonly gradientMark?: BrowserTextStyles['gradientMark']
  readonly linkDisplay?: LinkDisplayFactory
  readonly defaultFontFamily?: string
  readonly fontOperationLimit?: number
  newId(): string
  applyLink(edit: BrowserEdit, before: LogicalSelection): void
  blocked(writing: boolean): boolean
  fontScope(): string | undefined
  slot(point: Point): HTMLElement | undefined
  selection(): LogicalSelection | undefined
  setSelection(selection: LogicalSelection): boolean
  canRetype(type: 'heading' | 'quote' | 'code'): boolean
  endTyping(): void
  execute(operations: readonly Operation[], options?: { selectionBefore: LogicalSelection; selectionAfter: LogicalSelection }): void
  replace(selection: LogicalSelection, lines: readonly (readonly Run[])[]): void
}

/** 样式草稿与选区依赖当前修订，执行命令时重新检查写权限。 */
export class FormatController {
  readonly engine: DocumentReader
  readonly #host: HTMLElement
  readonly #selectionBridge: SelectionBridge
  readonly #table: TableController
  readonly #ports: FormatPorts
  #fontSummary?: { revision: number; family: string | undefined }
  #typingMarks?: readonly Mark[]

  constructor(engine: DocumentReader, host: HTMLElement, bridge: SelectionBridge, table: TableController, ports: FormatPorts) {
    this.engine = engine
    this.#host = host
    this.#selectionBridge = bridge
    this.#table = table
    this.#ports = ports
  }

  get typingMarks() { return this.#typingMarks }

  clearTyping(): void {
    this.#typingMarks = undefined
  }

  exitLink(end: Point): void {
    this.#typingMarks = this.marksAt(end).filter(mark => mark.type !== 'link')
  }

  exitMark(point: Point, type: string, marks?: readonly Mark[]): void {
    this.#typingMarks = (marks ?? this.#caretMarks(point)).filter(mark => mark.type !== type)
  }

  restoreTyping(marks: readonly Mark[] | undefined, from: Point | undefined, to: Point): void {
    if (marks && from && from.blockId === to.blockId && from.slot === to.slot &&
        this.engine.getBlock(from.blockId)?.type !== 'code') this.#typingMarks = marks
  }

  refreshScope(): void {
    if (this.#typingMarks) this.#typingMarks = visibleMarks(this.#typingMarks, this.#ports.fontScope())
  }

  toggleMark(type: string, attrs?: JsonObject): boolean {
    if (type === 'highlight' && !attrs) return this.#format({ type: 'defaultHighlight' })
    if (type === 'fontFamily' && attrs) {
      const mark = fontMark(type, attrs.value, this.#ports.fontScope())
      return !!mark && this.#format(mark)
    }
    return this.#format(attrs ? { type, attrs } : { type })
  }

  /** 色板按值设置，重复选同一颜色不应像高亮快捷按钮那样切换为无色。 */
  setColor(type: 'color' | 'highlight' | 'dottedUnderline', value: string | null): boolean {
    if (type !== 'color' && type !== 'highlight' && type !== 'dottedUnderline') return false
    if (value === null) return this.#format({ type }, 'remove')
    if (!/^#[\da-f]{6}$/i.test(value)) return false
    return this.#format({ type, attrs: { value: value.toLowerCase() } }, 'set')
  }

  setTextGradient(id: string): boolean {
    const mark = this.#ports.gradientMark?.(id)
    return !!mark && this.#format(mark, 'set')
  }

  setFont(type: FontType, value: string | number | null): boolean {
    if (type !== 'fontSize' && type !== 'fontFamily') return false
    if (value === null) return this.#format({ type }, 'remove')
    const mark = fontMark(type, value, this.#ports.fontScope())
    return !!mark && this.#format(mark, 'set')
  }

  stepFontSize(step: -1 | 1): boolean {
    if (this.#ports.blocked(true) || (step !== 1 && step !== -1)) return false
    const selection = this.#table.line?.first ?? this.#ports.selection()
    if (!selection) return false
    const [start, end] = orderedSelection(this.engine, selection)
    const marks = samePoint(start, end) ? this.#typingMarks ?? this.#caretMarks(start) : brushStyles(this.engine, selection, [])
    const size = marks?.find(mark => mark.type === 'fontSize')?.attrs?.value
    const slot = this.#ports.slot(start)
    const current = typeof size === 'number' ? size :
      Number.parseFloat(slot && this.#host.ownerDocument.defaultView?.getComputedStyle(slot).fontSize || '')
    if (!Number.isFinite(current)) return false
    return this.setFont('fontSize', Math.max(8, Math.min(96, current + step)))
  }

  /** 无选区也可查询全文，混合字体返回 undefined。 */
  getDocumentFontFamily(): string | undefined {
    const revision = this.engine.revision
    if (this.#fontSummary?.revision !== revision) {
      this.#fontSummary = { revision, family: readDocumentFontFamily(this.engine, this.#ports.defaultFontFamily) }
    }
    return this.#fontSummary.family
  }

  setDocumentFontFamily(value: string | null): boolean {
    if (this.#ports.blocked(true)) return false
    if (value !== null && !fontMark('fontFamily', value)) return false
    const operations = (this.#ports.planFont ?? documentFontOperations)(this.engine, value, this.#ports.fontOperationLimit)
    if (!operations) return false
    if (!operations.length) {
      if (!this.#typingMarks?.some(mark => mark.type === 'fontFamily')) return false
      this.#typingMarks = this.#typingMarks.filter(mark => mark.type !== 'fontFamily')
      this.#ports.endTyping()
      return true
    }
    const line = this.#table.line
    const multiple = line?.ranges() ?? this.#selectionBridge.nativeRanges()
    const selection = line?.native ?? multiple?.[0] ?? this.#ports.selection()
    const pending = this.#typingMarks
    if (selection) this.#applyFormat(operations, selection, multiple)
    else this.#ports.execute(operations)
    if (pending) this.#typingMarks = pending.filter(mark => mark.type !== 'fontFamily')
    return true
  }

  clearFormatting(): boolean {
    return this.#format()
  }

  prepareFormatBrush(): (() => boolean) | undefined {
    if (this.#ports.blocked(true)) return
    const source = this.#ports.selection()
    if (!source) return
    const collapsed = samePoint(source.anchor, source.focus)
    const paint = brushStyles(this.engine, source, collapsed ? this.#typingMarks ?? this.marksAt(source.focus) : [])
    if (!paint) return
    const revision = this.engine.revision
    let used = false
    return () => {
      if (used || this.engine.revision !== revision) return false
      used = true
      return this.#format(undefined, 'set', paint)
    }
  }

  /** 悬停和键盘聚焦只检查目标链接，不改变当前选区。只读时仍可打开和复制。 */
  inspectLink(anchor: HTMLAnchorElement): { href: string; edit?: LinkEdit } | undefined {
    if (this.#ports.blocked(false) || !this.#host.contains(anchor) ||
        anchor.dataset.drawmaMark !== 'link' || !this.#selectionBridge.slotFrom(anchor)) return
    const point = this.#selectionBridge.pointFrom(anchor, 0, 1)
    if (!point || !this.#selectionBridge.validPoint(point)) return
    const selection = { anchor: point, focus: point }
    const target = linkTarget(this.engine, selection)
    const href = safeLink(this.#host.ownerDocument, target?.href)
    if (!target || !href || href !== anchor.getAttribute('href')) return
    return { href, edit: this.prepareLink(selection, target) }
  }

  prepareLink(selection?: LogicalSelection, resolved?: ReturnType<typeof linkTarget>): LinkEdit | undefined {
    if (!selection || this.#ports.blocked(true) || this.#selectionBridge.nativeRanges()) return
    const target = resolved ?? linkTarget(this.engine, selection)
    if (!target) return
    const revision = this.engine.revision
    const current = () => !this.#ports.blocked(true) && revision === this.engine.revision && !this.#table.line
    const marks = target.insert ? this.#typingMarks ?? this.marksAt(selection.focus) : []
    return {
      href: target.href, hasLink: target.hasLink, insert: target.insert,
      display: target.href ? this.#ports.linkDisplay?.(this.engine, target.selection, target.href, current, this.#ports.newId,
        edit => this.#ports.applyLink(edit, selection)) : undefined,
      apply: (href, label) => {
        if (!current()) return false
        if (href !== null && !safeLink(this.#host.ownerDocument, href)) throw new Error('链接地址无效，请检查地址和协议。')
        if (target.insert) {
          if (!href) return false
          const text = label || href
          if (!text.isWellFormed() || text.includes(objectReplacement)) return false
          const styles = marks.filter(mark => mark.type !== 'link')
          const run = { text, marks: [...styles, { type: 'link', attrs: { href } }] }
          this.#ports.replace(selection, [[run]])
          this.#typingMarks = styles
          return true
        }
        if (href && href === target.href) {
          this.#ports.setSelection(selection)
          return true
        }
        const mark = href === null ? { type: 'link' } : { type: 'link', attrs: { href } }
        const ops = formatSelection(this.engine, [target.selection], mark, href === null ? 'remove' : 'set')
        if (!ops.length && (!href || href !== target.href)) return false
        if (ops.length) this.#ports.execute(ops, { selectionBefore: selection, selectionAfter: selection })
        this.#ports.setSelection(selection)
        return true
      },
    }
  }

  formatBlocks(format: BlockFormat): boolean {
    if (this.#ports.blocked(true)) return false
    const line = this.#table.line
    const multiple = line?.ranges() ?? this.#selectionBridge.nativeRanges()
    const selection = line?.native ?? (multiple ? multiple[0] : this.#ports.selection())
    if (!selection) return false
    const ops = blockFormatOperations(this.engine, multiple ?? [selection], format, type => this.#ports.canRetype(type))
    if (!ops) return false
    if (ops.length) this.#applyFormat(ops, selection, multiple)
    return true
  }

  #format(mark?: Mark, action: 'toggle' | 'set' | 'remove' = 'toggle', paint?: readonly Mark[]): boolean {
    if (this.#ports.blocked(true)) return false
    const line = this.#table.line
    const multiple = line?.ranges() ?? this.#selectionBridge.nativeRanges()
    const selection = line?.native ?? (multiple ? multiple[0] : this.#ports.selection())
    if (!selection) return false
    if (!line && samePoint(selection.anchor, selection.focus)) {
      if (paint) return false
      const point = selection.focus
      const block = this.engine.getBlock(point.blockId)!
      if (mark && !this.engine.schema.slot(block.type, point.slot)?.marks?.includes(mark.type)) return false
      const current = this.#typingMarks ?? this.#caretMarks(point)
      const next = typingFormat(current, mark, action)
      if (next === current || (!mark && next.length === current.length)) return false
      this.#ports.endTyping()
      this.#typingMarks = next
      return true
    }
    const operations = formatSelection(this.engine, multiple ?? [selection], mark, action, paint)
    if (!operations.length) return false
    this.#applyFormat(operations, selection, multiple)
    return true
  }

  #applyFormat(operations: readonly Operation[], selection: LogicalSelection, multiple?: readonly LogicalSelection[]): void {
    const line = this.#table.line
    this.#ports.execute(operations, { selectionBefore: selection, selectionAfter: selection })
    // 格式操作不改变格子或文字长度，仍可沿用原来的行列范围。
    if (!line && multiple && this.#selectionBridge.restoreRanges(multiple)) return
    if (this.#ports.setSelection(selection) && line) this.#table.showLine(line)
  }

  marksAt(from: Point, after = from.offset === 0): readonly Mark[] {
    const buffer = this.engine.getText(from.blockId, from.slot)!
    const offset = from.offset
    if (after ? offset === buffer.length : offset === 0) return []
    const direction = after ? 1 : -1
    let boundary = offset + direction
    try { buffer.assertBoundary(boundary) }
    catch { boundary += direction }
    const [run] = after ? buffer.slice(offset, boundary) : buffer.slice(boundary, offset)
    return run && 'text' in run && run.marks ? visibleMarks(run.marks, this.#ports.fontScope()) : []
  }

  #caretMarks(point: Point): readonly Mark[] {
    const marks = this.marksAt(point)
    const link = marks.find(mark => mark.type === 'link')
    // 重做或重新定位后没有临时键入样式，按两侧目标区分链接内部与末尾。
    if (!link || !point.offset || this.marksAt(point, true).some(mark =>
      mark.type === 'link' && mark.attrs?.href === link.attrs?.href)) return marks
    return marks.filter(mark => mark.type !== 'link')
  }

  textWithMarks(selection: LogicalSelection, text: string): Run {
    const [start, end] = orderedSelection(this.engine, selection)
    // 范围替换继承首个被替换字符的格式。折叠光标沿用相邻格式与显式键入标记。
    const marks = this.#typingMarks ?? (samePoint(start, end) ? this.#caretMarks(start) : this.marksAt(start, true))
    return marks.length ? { text, marks } : { text }
  }
}
