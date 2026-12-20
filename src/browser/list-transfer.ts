import type { BlockRecord, DocumentReader, Operation, TextBuffer } from '../core/index.ts'
import type { TextBlockTarget } from './formatting.ts'

/** 兼容旧命令的布尔开关。只有宿主和文档合同都允许时才发出换父改型。 */
export type ListTransfer = boolean | 'retype'

// 独立预览使用本地会话。浏览器运行时在外部执行器上显式传入两项协商结果。
export function listTransfer(engine: DocumentReader, moveText = true, retainId = true): ListTransfer {
  return retainId && engine.schema.canRetypeWithParent('paragraph', 'list-item') ? 'retype' : moveText
}

function reparent(operations: Operation[], source: BlockRecord, target: BlockRecord, expectedParent: string,
  parent: string, before: string | null) {
  // 两步必须相邻，既不能单独把段落放进列表，也不能先在原父级下创建列表项。
  operations.push({ kind: 'block.retype', id: source.id, expectedType: source.type, type: target.type, attrs: target.attrs },
    { kind: 'block.move', id: source.id, expectedParent, parent, before })
}

function transferBody(operations: Operation[], source: string, target: BlockRecord, parent: string, before: string | null,
  text: TextBuffer, move: boolean, from = 0, to = text.length): void {
  const insert = { kind: 'block.insert', record: target, parent, before } as const
  if (!move) operations.push({ ...insert, initialText: text.slice(from, to) })
  else {
    operations.push(insert)
    if (to > from) operations.push({ kind: 'text.move', source: { blockId: source, slot: 'body', from: 0, to: to - from },
      destination: { blockId: target.id, slot: 'body', offset: 0 } })
  }
}

export function wrapListItem(operations: Operation[], source: BlockRecord, parent: string, list: string,
  createId: () => string, text: TextBuffer, transfer: ListTransfer, taskChecked?: boolean, from = 0, to = text.length): BlockRecord {
  const attrs = { ...source.attrs }
  if (taskChecked !== undefined) attrs.taskChecked = taskChecked
  if (source.type === 'heading') delete attrs.level
  const item = { id: transfer === 'retype' ? source.id : createId(), type: 'list-item', attrs }
  if (transfer === 'retype') reparent(operations, source, item, parent, list, null)
  else {
    transferBody(operations, source.id, item, list, null, text, transfer, from, to)
    operations.push({ kind: 'block.delete', id: source.id })
  }
  return item
}

export function unwrapListItem(engine: DocumentReader, operations: Operation[], id: string, list: string,
  parent: string, before: string | null, createId: () => string, transfer: ListTransfer,
  target: TextBlockTarget = { type: 'paragraph' }): string | undefined {
  const source = engine.getBlock(id)!
  const text = engine.getText(id, 'body')
  if (!text || transfer !== 'retype' && target.type !== 'paragraph') return
  // 复制或移动正文无法承接自定义附注等其他槽，拒绝整组转换以免删除原项时丢失数据。
  if (transfer !== 'retype' && Object.keys(engine.schema.require(source.type).slots ?? {}).length !== 1) return
  const allowed = engine.schema.require(engine.getBlock(parent)!.type).children?.allowed
  const attrs = { ...source.attrs }
  delete attrs.taskChecked
  if (target.type === 'heading') attrs.level = target.level
  const block = { id: transfer === 'retype' ? id : createId(), type: target.type, attrs }
  if (transfer !== 'retype') transferBody(operations, id, block, parent, before, text, transfer)
  // 文字块不能挂子块。先依次移出子树，再把原项放到第一个子块前。目标不支持时整次规划作废。
  let first: string | undefined
  for (const child of engine.iterateChildren(id)) {
    if (allowed && !allowed.includes(engine.getBlock(child)!.type)) return
    first ??= child
    operations.push({ kind: 'block.move', id: child, parent, before, expectedParent: id })
  }
  if (transfer === 'retype') reparent(operations, source, block, list, parent, first ?? before)
  else operations.push({ kind: 'block.delete', id })
  return block.id
}
