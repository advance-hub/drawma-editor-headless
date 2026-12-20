import { documentFont } from '../codec/font.ts'
import type { DocumentReader } from '../core/index.ts'
import { selectedBlockLines } from './block-fragment.ts'
import { clipboardFor } from './clipboard.ts'
import { copyChildren, type ClipboardRenderOptions } from './clipboard-children.ts'
import { orderedSelection, selectedBlockIds, type LogicalSelection } from './editing.ts'

function enabled(engine: DocumentReader) {
  return engine.schema.get('list-item')?.children?.allowed?.some(type => type !== 'list')
}

/** 剪切的通用删除路径可能删除未被线性文本片段表示的图片或子段落。 */
export function crossesListChildren(engine: DocumentReader, selection: LogicalSelection) {
  if (!enabled(engine) || selection.anchor.blockId === selection.focus.blockId) return false
  const [start, end] = orderedSelection(engine, selection)
  for (const id of selectedBlockIds(engine, start, end)) {
    const parent = engine.getParent(id)
    if (parent && engine.getBlock(parent)?.type === 'list-item' && engine.getBlock(id)?.type !== 'list') return true
  }
  return false
}

export function copyMixedList(document: Document, engine: DocumentReader, selection: LogicalSelection,
  includesTail?: (id: string) => boolean, options?: ClipboardRenderOptions) {
  if (!enabled(engine)) return
  const [start, end] = orderedSelection(engine, selection)
  const whole = new Set<string>()
  // 只有 DOM 端点实际越过容器末尾时，才能补齐逻辑位置无法表达的尾部媒体。
  if (includesTail) {
    for (let id: string | undefined = end.blockId; id; id = engine.getParent(id)) {
      if (engine.getBlock(id)?.type === 'list-item' && includesTail(id)) whole.add(id)
    }
  }
  if (start.blockId === end.blockId && !whole.size) return
  const owners = new Set<string>()
  const children = new Set<string>()
  let mixed = false
  for (const id of selectedBlockIds(engine, start, end)) {
    const parent = engine.getParent(id)
    const type = engine.getBlock(id)!.type
    if (parent && (owners.has(parent) || children.has(parent))) {
      children.add(id)
      if (type !== 'list' && type !== 'list-item') mixed = true
    } else if (type === 'list-item' && engine.getChildCount(id)) {
      owners.add(id)
      if (whole.has(id)) mixed = true
    }
  }
  if (!mixed || !owners.size) return
  const items = new Map<number, string>()
  const { lines, rows } = selectedBlockLines(engine, selection, (id, index) => {
    if (id === end.blockId && !end.offset && engine.getText(id, end.slot)!.length) return false
    if (owners.has(id)) items.set(index, id)
    return !children.has(id)
  }, options?.textStyles)
  if (!rows) return
  const font = documentFont(engine)
  return clipboardFor(document, lines, rows, (index, element, plain) => {
    const owner = items.get(index)
    if (owner) return copyChildren(engine, owner, element, font, plain, options, whole.has(owner) ? undefined : children, end)
  }, options?.textStyles, options?.session)
}
