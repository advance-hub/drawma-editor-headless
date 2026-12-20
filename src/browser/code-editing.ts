import type { DeltaPart, DocumentReader, Operation, TextBuffer } from '../core/index.ts'
import type { LogicalSelection, SelectionEdit } from './editing.ts'

function lineStart(text: TextBuffer, offset: number): number {
  // 从光标向前分段找换行，不为一次缩进拼接整份代码。
  for (let end = offset; end > 0;) {
    let start = Math.max(0, end - 512)
    try { text.assertBoundary(start) }
    catch { start-- }
    let at = start
    let line = -1
    for (const run of text.iterateRuns(start, end)) {
      if (!('text' in run)) { at++; continue }
      const index = run.text.lastIndexOf('\n')
      if (index !== -1) line = at + index + 1
      at += run.text.length
    }
    if (line !== -1) return line
    end = start
  }
  return 0
}

function indentation(text: TextBuffer, at: number): number {
  let spaces = 0
  for (const run of text.iterateRuns(at)) {
    if (!('text' in run)) break
    if (!spaces && run.text.startsWith('\t')) return 1
    for (const char of run.text) {
      if (char !== ' ') return spaces
      if (++spaces === 2) return spaces
    }
  }
  return spaces
}

export function indentCode(engine: DocumentReader, selection: LogicalSelection, direction: -1 | 1): SelectionEdit | undefined {
  const { anchor, focus } = selection
  const { blockId: id, slot } = focus
  if (anchor.blockId !== id || anchor.slot !== slot || slot !== 'body' || engine.getBlock(id)?.type !== 'code') return
  const text = engine.getText(id, slot)!
  const from = Math.min(anchor.offset, focus.offset)
  const to = Math.max(anchor.offset, focus.offset)
  const delta: DeltaPart[] = []
  let consumed = 0
  let left = anchor.offset
  let right = focus.offset
  function change(at: number) {
    const remove = direction < 0 ? indentation(text, at) : 0
    if (direction < 0 && !remove) return
    if (at > consumed) delta.push({ retain: at - consumed })
    delta.push(remove ? { delete: remove } : { insert: '  ' })
    consumed = at + remove
    // 端点落在被删除的前导空白里时，夹到该行行首。
    if (anchor.offset >= at) left += remove ? -Math.min(remove, anchor.offset - at) : 2
    if (focus.offset >= at) right += remove ? -Math.min(remove, focus.offset - at) : 2
  }
  change(from === to && direction > 0 ? from : lineStart(text, from))
  let offset = from
  for (const run of text.iterateRuns(from, to)) {
    if (!('text' in run)) { offset++; continue }
    for (let i = run.text.indexOf('\n'); i >= 0; i = run.text.indexOf('\n', i + 1)) {
      if (offset + i + 1 < to) change(offset + i + 1)
    }
    offset += run.text.length
  }
  const operation: Operation = { kind: 'text.delta', id, slot, delta }
  return { operations: delta.length ? [operation] : [],
    selection: { anchor: { ...anchor, offset: left }, focus: { ...focus, offset: right } } }
}
