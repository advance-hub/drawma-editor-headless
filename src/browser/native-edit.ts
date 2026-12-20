import type { TextBuffer, TextDelta } from '../core/index.ts'
import type { SlotView } from './dom-text.ts'
import { textDifference } from './editing.ts'

/** 仅当受影响节点仍属于已知投影时，才把浏览器产生的文本变化解释为独立区间。 */
export function readNativeCharacterEdit(view: SlotView, before: TextBuffer, changed: ReadonlySet<Text>) {
  if (view.projected !== before) return undefined
  const delta: Array<TextDelta[number]> = []
  const original = new Map<Text, string>()
  let offset = 0
  let consumed = 0
  for (const part of view.parts) {
    const node = part.textNode
    if (node && changed.has(node)) {
      if (part.element.parentNode !== view.element || !part.element.contains(node)) return undefined
      const runs = before.slice(offset, offset + part.length)
      const run = runs[0]
      if (runs.length !== 1 || !('text' in run)) return undefined
      original.set(node, run.text)
      const edit = textDifference(run.text, node.data)
      if (edit) {
        const retain = offset + edit.from - consumed
        if (retain) delta.push({ retain })
        if (edit.to > edit.from) delta.push({ delete: edit.to - edit.from })
        if (edit.text) {
          const attributes = Object.fromEntries((run.marks ?? []).map(mark => [mark.type, mark.attrs ?? (true as const)]))
          delta.push({ insert: edit.text, attributes })
        }
        consumed = offset + edit.to
      }
    }
    offset += part.length
  }
  return original.size === changed.size ? { delta, original } : undefined
}
