import type { DocumentReader } from '../core/index.ts'
import { inlineFormulaAttrs, validInlineLatex } from '../inline-formula.ts'
import { inlineAtomAt, type SlotView } from './dom-slot.ts'
import type { InlineDraft } from './inline-edits.ts'
import type { SelectionBridge } from './selection-bridge.ts'

export interface InlineFormulaEdit {
  readonly latex: string
  apply(latex: string): boolean
  remove?(): boolean
}

export interface FormulaLocation {
  bridge: Pick<SelectionBridge, 'slotFrom' | 'pointFrom'>
  clean(view: SlotView): boolean
}

export function locateFormula(engine: DocumentReader, { bridge, clean }: FormulaLocation, atom: HTMLElement) {
  const view = bridge.slotFrom(atom)
  // 外部复制的节点即使带相同编号也不能作为编辑凭据。标记包装层和公式自身分别核对。
  if (!view || !clean(view) || atom.dataset.drawmaAtomType !== 'formula') return
  const anchor = bridge.pointFrom(atom, 0, 1)
  if (!anchor) return
  const part = inlineAtomAt(view, anchor.offset)
  if (part !== atom && part?.querySelector('[data-drawma-atom]') !== atom) return
  const text = engine.getText(anchor.blockId, anchor.slot)
  if (!text || anchor.offset >= text.length) return
  const run = text.slice(anchor.offset, anchor.offset + 1)[0]
  if (!run || 'text' in run || run.atomType !== 'formula' || run.atomId !== atom.dataset.drawmaAtom) return
  const focus = { ...anchor, offset: anchor.offset + 1, assoc: -1 as const }
  return { run, range: { anchor, focus } }
}

export function prepareFormula(draft: InlineDraft, existing: ReturnType<typeof locateFormula>): InlineFormulaEdit {
  const range = existing?.range ?? draft.before
  const original = existing?.run
  const latex = original?.attrs.latex
  const edit: InlineFormulaEdit = {
    latex: validInlineLatex(latex) ? latex : '',
    apply(value) {
      if (!validInlineLatex(value) || value === latex) return false
      return draft.commit(range, () => {
        const marks = original ? original.marks : draft.marks(range)
        return { atomId: original?.atomId ?? draft.newId(), atomType: 'formula',
          attrs: { ...original?.attrs, ...inlineFormulaAttrs(value) }, ...(marks?.length ? { marks } : {}) }
      })
    },
  }
  if (existing) edit.remove = () => draft.commit(existing.range)
  return edit
}
