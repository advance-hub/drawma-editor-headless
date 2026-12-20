import type { DocumentReader, Mark, Run } from '../core/index.ts'
import { orderedSelection, samePoint, type LogicalSelection } from './editing.ts'
import type { FormatController } from './format-controller.ts'
import { locateFormula, prepareFormula, type FormulaLocation } from './inline-formula-controller.ts'

interface InlinePorts extends FormulaLocation {
  blocked(): boolean
  selection(): LogicalSelection | undefined
  newId(): string
  formatting: Pick<FormatController, 'textWithMarks'>
  replace(range: LogicalSelection, run: Run | undefined, before: LogicalSelection): void
  insertFirst(run: Run): boolean
}

export interface InlineDraft {
  before?: LogicalSelection
  newId(): string
  marks(range?: LogicalSelection): readonly Mark[] | undefined
  commit(range: LogicalSelection | undefined, create?: () => Run): boolean
}

/** 行内对象草稿绑定选区有效期。即使光标回到原点，离开前打开的面板也不能再次写入。 */
export class InlineEdits {
  readonly #engine: DocumentReader
  readonly #ports: InlinePorts
  #generation = 0

  constructor(engine: DocumentReader, ports: InlinePorts) {
    this.#engine = engine
    this.#ports = ports
  }

  invalidate = () => { this.#generation++ }

  prepare(kind: string): InlineDraft | undefined {
    if (this.#ports.blocked()) return
    return this.#draft(kind)
  }

  formula(atom?: HTMLElement) {
    if (this.#ports.blocked()) return
    const locate = atom && (() => locateFormula(this.#engine, this.#ports, atom))
    const existing = locate?.()
    if (atom && !existing) return
    const draft = this.#draft('formula', existing?.range, locate)
    if (draft) return prepareFormula(draft, existing)
  }

  #draft(kind: string, target?: LogicalSelection, locate?: () => unknown): InlineDraft | undefined {
    const engine = this.#engine
    const ports = this.#ports
    const before = ports.selection()
    const range = target ?? before
    if (!range && engine.getChildCount(engine.rootId)) return
    const start = range && orderedSelection(engine, range)[0]
    const type = start ? engine.getBlock(start.blockId)?.type : 'paragraph'
    const slot = type && engine.schema.slot(type, start?.slot ?? 'body')
    if (!slot || !slot.atoms?.includes(kind)) return
    const revision = engine.revision
    const generation = this.#generation
    return {
      before,
      newId: ports.newId,
      marks: at => at && ports.formatting.textWithMarks(at, '').marks?.filter(mark => slot.atomMarks?.includes(mark.type)),
      commit: (at, create) => {
        if (ports.blocked() || generation !== this.#generation || revision !== engine.revision) return false
        // 面板在正文外持焦时保留原选区。原生光标可能已先于 selectionchange 移动。
        const now = ports.selection()
        if (before ? !now || !samePoint(before.anchor, now.anchor) || !samePoint(before.focus, now.focus) : now) return false
        if (locate && !locate()) return false
        const run = create?.()
        if (!at) return !!run && ports.insertFirst(run)
        ports.replace(at, run, before ?? at)
        return true
      },
    }
  }
}
