import type { EditorPlugin, InputRule } from '../editor/plugins.ts'

/** 在无 DOM 会话中支持空格确认的行首标记。列表、拆行和组合输入继续交给宿主。 */
const prefixRule: InputRule = (reader, { blockId: id, offset, slot }, text) => {
  if (text !== ' ' || slot !== 'body' || offset < 1 || offset > 6 || reader.getParent(id) !== reader.rootId) return
  const block = reader.getBlock(id)
  if (block?.type !== 'paragraph') return
  const buffer = reader.getText(id, slot)
  if (buffer?.length !== offset) return
  const runs = buffer.toRuns()
  if (runs.length !== 1 || !('text' in runs[0]) || runs[0].marks?.length) return
  const marker = runs[0].text
  if (!/^(?:#{1,6}|>)$/.test(marker)) return
  const quote = marker === '>'
  return [
    { kind: 'text.delta', id, slot, delta: [{ delete: offset }] },
    { kind: 'block.retype', id, expectedType: 'paragraph', type: quote ? 'quote' : 'heading',
      attrs: quote ? block.attrs : { ...block.attrs, level: offset } },
  ]
}

export function MarkdownPlugin(): EditorPlugin {
  return { key: 'markdown', setup: () => ({ inputRules: [prefixRule] }) }
}
