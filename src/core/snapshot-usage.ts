import { emptyJsonContainer, jsonProperty, maxJsonDepth, measureJson, type JsonFootprint, type JsonUsage } from './json.ts'
import type { Authority, Overlay } from './overlay.ts'
import type { SchemaRegistry } from './schema.ts'
import type { DocumentLimits } from './snapshot.ts'
import type { TextBuffer } from './text.ts'
import { DocumentError, type BlockRecord } from './types.ts'

export interface SnapshotBudget {
  readonly usage: JsonUsage
  readonly textBlocks: number
}

type UsageTotal = { -readonly [Key in keyof JsonUsage]: JsonUsage[Key] }
type Direction = 1 | -1

const emptyContainer = emptyJsonContainer()
const bodyProperty = jsonProperty('body')
const retiredProperty = jsonProperty('retiredIds')

function add(total: UsageTotal, item: JsonUsage, direction: Direction): void {
  total.nodes += direction * item.nodes
  total.bytes += direction * item.bytes
  total.utf8Bytes += direction * item.utf8Bytes
}

function addEntry(total: UsageTotal, key: string, item: JsonUsage, direction: Direction): void {
  add(total, jsonProperty(key), direction)
  add(total, item, direction)
}

function addArrayItem(total: UsageTotal, value: string, direction: Direction): void {
  add(total, measureJson(value), direction)
  total.utf8Bytes += direction
}

function createRecordSizer() {
  // 同一批连续段落或单元格只复用空属性的计量，不能跨类型或复用块 ID。
  let empty: { type: string; size: JsonFootprint } | undefined
  return ({ type, attrs }: BlockRecord): JsonFootprint => {
    if (Object.keys(attrs).length) return measureJson({ type, attrs })
    if (empty?.type !== type) empty = { type, size: measureJson({ type, attrs }) }
    return empty.size
  }
}

function textSlotsSize(slots: ReadonlyMap<string, TextBuffer>): JsonFootprint | undefined {
  const body = slots.size === 1 && slots.get('body')
  if (body) {
    if (!body.length) return undefined
    const measured = body.measureSnapshot()
    return {
      nodes: emptyContainer.nodes + measured.nodes,
      bytes: emptyContainer.bytes + bodyProperty.bytes + measured.bytes,
      utf8Bytes: emptyContainer.utf8Bytes + bodyProperty.utf8Bytes + measured.utf8Bytes - 1,
      depth: measured.depth + 1,
    }
  }
  const size = emptyJsonContainer()
  for (const [slot, text] of slots) {
    if (!text.length) continue
    const measured = text.measureSnapshot()
    addEntry(size, slot, measured, 1)
    size.depth = Math.max(size.depth, measured.depth + 1)
  }
  if (!size.depth) return undefined
  size.utf8Bytes--
  return size
}

function verifyDepth(entry: JsonFootprint): void {
  // 记录对象和块的文本集合在快照中都处于第二层。
  if (entry.depth + 2 > maxJsonDepth) throw new DocumentError('limit', '文档快照超出 JSON 深度预算')
}

function checked(usage: UsageTotal, textBlocks: number, limits: DocumentLimits): SnapshotBudget {
  if (usage.nodes > limits.maxSnapshotNodes || usage.bytes > limits.maxSnapshotBytes) {
    throw new DocumentError('limit', '文档快照超出节点或字节预算')
  }
  return { usage: Object.freeze(usage), textBlocks }
}

function addChildArray(total: UsageTotal, parent: string, direction: Direction): void {
  // 数组始终含至少一项。子块 ID 会各自计入逗号，此处移除最后一个。
  addEntry(total, parent, emptyContainer, direction)
  total.utf8Bytes -= direction
}

function addRetiredArray(total: UsageTotal, direction: Direction): void {
  add(total, retiredProperty, direction)
  add(total, emptyContainer, direction)
  total.utf8Bytes -= direction
}

export function initialSnapshotBudget(documentId: string, rootId: string, schema: SchemaRegistry, state: Authority,
  limits: DocumentLimits): SnapshotBudget {
  const { nodes, bytes, utf8Bytes } = measureJson({
    schemaVersion: schema.version, ...(schema.bundle ? { schemaBundle: schema.bundle } : {}),
    documentId, rootId, blocks: {}, children: {}, texts: {},
  })
  const total = { nodes, bytes, utf8Bytes }
  let textBlocks = 0
  const recordSize = createRecordSizer()
  for (const [id, record] of state.records) addEntry(total, id, recordSize(record), 1)
  for (const parent of state.children.keys()) addChildArray(total, parent, 1)
  for (const id of state.parents.keys()) addArrayItem(total, id, 1)
  for (const [id, slots] of state.texts) {
    const size = textSlotsSize(slots)
    if (size) {
      addEntry(total, id, size, 1)
      textBlocks++
    }
  }
  // 每个非空对象的末项没有逗号。根对象始终非空。
  total.utf8Bytes -= Number(state.records.size > 0) + Number(state.children.size > 0) + Number(textBlocks > 0)
  if (state.retired.size) {
    addRetiredArray(total, 1)
    for (const id of state.retired.keys()) addArrayItem(total, id, 1)
  }
  return checked(total, textBlocks, limits)
}

export function advanceSnapshotBudget(current: SnapshotBudget, state: Authority, overlay: Overlay, limits: DocumentLimits): SnapshotBudget {
  const total = { ...current.usage }
  let textBlocks = current.textBlocks
  const recordSize = createRecordSizer()
  overlay.records.forEach((id, before, after) => {
    if (before) addEntry(total, id, recordSize(before), -1)
    if (after) {
      const size = recordSize(after)
      verifyDepth(size)
      addEntry(total, id, size, 1)
    }
  })
  overlay.children.forEach((id, before, after) => {
    if (before && !after) addChildArray(total, id, -1)
    if (!before && after) addChildArray(total, id, 1)
  })
  // 只换父级或顺序不改变子块 ID 的快照开销。
  overlay.parents.forEach((id, before, after) => {
    if (before && !after) addArrayItem(total, id, -1)
    if (!before && after) addArrayItem(total, id, 1)
  })
  overlay.texts.forEach((id, before, after) => {
    const removed = before && textSlotsSize(before)
    const added = after && textSlotsSize(after)
    if (removed) {
      addEntry(total, id, removed, -1)
      textBlocks--
    }
    if (added) {
      verifyDepth(added)
      addEntry(total, id, added, 1)
      textBlocks++
    }
  })
  overlay.retired.forEach((id, before, after) => {
    if (before) addArrayItem(total, id, -1)
    if (after) addArrayItem(total, id, 1)
  })
  total.utf8Bytes += Number(state.children.size > 0) - Number(overlay.children.size > 0)
  total.utf8Bytes += Number(current.textBlocks > 0) - Number(textBlocks > 0)
  if (state.retired.size && !overlay.retired.size) addRetiredArray(total, -1)
  if (!state.retired.size && overlay.retired.size) addRetiredArray(total, 1)
  return checked(total, textBlocks, limits)
}
