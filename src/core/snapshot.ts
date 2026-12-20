import { assertArray, assertKey, assertObject, copySnapshotInput } from './json.ts'
import { emptyChildren, type Authority } from './overlay.ts'
import { OrderedSequence, type SequenceLocation } from './order.ts'
import { defaultSchema, sameSchemaBundle, validateSchemaBundle, type SchemaRegistry } from './schema.ts'
import { TextBuffer, type MarkPool } from './text.ts'
import { DocumentError, type BlockRecord, type DocumentSnapshot, type RichTextSlice } from './types.ts'

export interface DocumentLimits {
  readonly maxDepth: number
  readonly maxBlocks: number
  readonly maxRetiredIds: number
  readonly maxTextLength: number
  readonly maxOperations: number
  readonly maxTransactionBytes: number
  readonly maxSnapshotNodes: number
  readonly maxSnapshotBytes: number
}

export const defaultLimits: DocumentLimits = Object.freeze({
  maxDepth: 128,
  maxBlocks: 250_000,
  maxRetiredIds: 1_000_000,
  maxTextLength: 4_000_000,
  maxOperations: 10_000,
  maxTransactionBytes: 16_000_000,
  maxSnapshotNodes: 12_000_000,
  maxSnapshotBytes: 768_000_000,
})

export function freezeRecord(record: BlockRecord, schema: SchemaRegistry): BlockRecord {
  assertObject(record, '块记录')
  const result = Object.freeze({ id: record.id, type: record.type, attrs: record.attrs })
  schema.validateRecord(result)
  return result
}

export function checkLength(text: TextBuffer, limits: DocumentLimits) {
  if (text.length > limits.maxTextLength) throw new DocumentError('limit', '文本超出单 slot 长度上限')
}

export function readTexts(
  block: BlockRecord,
  input: Readonly<Record<string, RichTextSlice>>,
  schema: SchemaRegistry,
  pool: MarkPool,
  limits: DocumentLimits,
): ReadonlyMap<string, TextBuffer> {
  assertObject(input, '文本 slots')
  const result = new Map<string, TextBuffer>()
  const slots = schema.require(block.type).slots ?? {}
  for (const slot of Object.keys(input)) {
    if (!Object.hasOwn(slots, slot)) throw new DocumentError('schema', `块 ${block.id} 不支持文本 slot ${slot}`)
    const text = TextBuffer.fromValidatedRuns(input[slot], pool)
    checkLength(text, limits)
    schema.validateText(block, slot, text)
    result.set(slot, text)
  }
  for (const slot of Object.keys(slots)) {
    if (result.has(slot)) continue
    schema.validateText(block, slot, TextBuffer.empty)
    result.set(slot, TextBuffer.empty)
  }
  return result
}

export function indexTree(
  records: ReadonlyMap<string, BlockRecord>,
  children: ReadonlyMap<string, readonly string[]>,
  rootId: string,
  maxDepth: number,
): Map<string, string> {
  if (!records.has(rootId)) throw new DocumentError('schema', '文档缺少根块')
  const parents = new Map<string, string>()
  for (const [parent, ids] of children) {
    assertArray(ids, '子块顺序')
    if (!records.has(parent)) throw new DocumentError('schema', `父块 ${parent} 不存在`)
    for (const id of ids) {
      if (!records.has(id) || id === rootId || parents.has(id)) {
        throw new DocumentError('schema', `子块 ${id} 不存在、使用了根 ID 或拥有多个父块`)
      }
      parents.set(id, parent)
    }
  }

  // 已逐项排除重复、缺失和根 ID，根直接覆盖全部子块时无需再把每个叶子压栈。
  const direct = children.get(rootId)?.length ?? 0
  if (direct === records.size - 1) {
    if (maxDepth < (direct ? 1 : 0)) throw new DocumentError('limit', '文档结构超出最大深度')
    return parents
  }
  let visited = 0
  const stack = [{ id: rootId, depth: 0 }]
  while (stack.length) {
    const { id, depth } = stack.pop()!
    if (depth > maxDepth) throw new DocumentError('limit', '文档结构超出最大深度')
    visited++
    for (const child of children.get(id) ?? emptyChildren) stack.push({ id: child, depth: depth + 1 })
  }
  if (visited !== records.size) throw new DocumentError('schema', '文档包含成环或不可达块')
  return parents
}

export function openSnapshot(input: DocumentSnapshot, schema: SchemaRegistry, pool: MarkPool, limits: DocumentLimits,
  base = defaultSchema) {
  const snapshot = copySnapshotInput(input, { maxNodes: limits.maxSnapshotNodes, maxBytes: limits.maxSnapshotBytes })
  assertKey(snapshot.documentId, '文档 ID')
  assertKey(snapshot.rootId, '根块 ID')
  if (snapshot.schemaVersion !== schema.version) throw new DocumentError('schema', '文档 Schema 版本不兼容')
  if (snapshot.schemaBundle !== undefined) validateSchemaBundle(snapshot.schemaBundle, schema.version)
  // 旧版内置快照仅在读入时补齐身份。协同提交和自定义注册表不享受此兼容路径。
  const legacy = schema === base && schema.version === 1 && snapshot.schemaBundle === undefined
  if (!legacy && !sameSchemaBundle(snapshot.schemaBundle, schema.bundle)) throw new DocumentError('schema', '文档 Schema 发布标识不匹配')
  if (!snapshot.blocks || !snapshot.children || !snapshot.texts) throw new DocumentError('invalid-data', '快照缺少块、顺序或文本集合')

  const records = snapshot.blocks
  if (records.size > limits.maxBlocks) throw new DocumentError('limit', '文档块数超出上限')
  for (const record of records.values()) schema.validateRecord(record)
  if (records.get(snapshot.rootId)?.type !== schema.rootType) throw new DocumentError('schema', '文档根块类型非法')
  const children = snapshot.children
  const parents = indexTree(records, children, snapshot.rootId, limits.maxDepth)
  const texts = new Map<string, ReadonlyMap<string, TextBuffer>>()
  for (const id of snapshot.texts.keys()) {
    if (!records.has(id)) throw new DocumentError('schema', `块 ${id} 的文本缺少所属块`)
  }
  const blockOf = (id: string) => records.get(id)
  const childrenOf = (id: string) => children.get(id) ?? emptyChildren
  for (const record of records.values()) {
    const { id } = record
    if (record.type === schema.rootType && id !== snapshot.rootId) throw new DocumentError('schema', '根块类型只能作为根使用')
    schema.validateChildren(record, childrenOf(id), blockOf)
    schema.validateInvariants(record, childrenOf, blockOf)
    const source = snapshot.texts.get(id)
    const slots = readTexts(record, source === undefined ? {} : source, schema, pool, limits)
    if (slots.size) texts.set(id, slots)
  }
  const retired = new Map<string, true>()
  if (snapshot.retiredIds !== undefined) assertArray(snapshot.retiredIds, '退役 ID 集合')
  for (const id of snapshot.retiredIds ?? []) {
    assertKey(id, '退役块 ID')
    if (records.has(id) || retired.has(id)) throw new DocumentError('schema', `重复或仍在使用的退役 ID ${id}`)
    if (retired.size >= limits.maxRetiredIds) throw new DocumentError('limit', '退役块 ID 超出上限')
    retired.set(id, true)
  }
  const sequences = new Map<string, OrderedSequence>()
  const locations = new Map<string, SequenceLocation>()
  for (const [id, ids] of children) {
    if (ids.length) sequences.set(id, OrderedSequence.from(ids, (key, location) => {
      if (location) locations.set(key, location)
    }))
  }
  return {
    documentId: snapshot.documentId,
    rootId: snapshot.rootId,
    state: { records, children: sequences, parents, locations, texts, retired } satisfies Authority,
  }
}

export function snapshotTexts(slots: ReadonlyMap<string, TextBuffer>): Readonly<Record<string, RichTextSlice>> {
  const result: Record<string, RichTextSlice> = Object.create(null)
  for (const [slot, text] of slots) if (text.length) result[slot] = text.toRuns()
  return Object.freeze(result)
}

export function snapshotOf(documentId: string, rootId: string, schema: SchemaRegistry, state: Authority): DocumentSnapshot {
  const result = snapshotChunks(documentId, rootId, schema, state, Infinity).next()
  if (!result.done) throw new Error('同步快照意外暂停')
  return result.value
}

export function* snapshotChunks(documentId: string, rootId: string, schema: SchemaRegistry, state: Authority,
  batch: number): Generator<void, DocumentSnapshot> {
  const blocks: Record<string, DocumentSnapshot['blocks'][string]> = Object.create(null)
  const children: Record<string, readonly string[]> = Object.create(null)
  const texts: Record<string, ReturnType<typeof snapshotTexts>> = Object.create(null)
  const retiredIds: string[] = []
  let remaining = batch
  for (const { id, type, attrs } of state.records.values()) {
    blocks[id] = Object.freeze({ type, attrs })
    if (--remaining === 0) { remaining = batch; yield }
  }
  for (const [id, sequence] of state.children) {
    children[id] = sequence.toArray()
    if (--remaining === 0) { remaining = batch; yield }
  }
  for (const [id, slots] of state.texts) {
    const published = snapshotTexts(slots)
    if (Object.keys(published).length) texts[id] = published
    if (--remaining === 0) { remaining = batch; yield }
  }
  for (const id of state.retired.keys()) {
    retiredIds.push(id)
    if (--remaining === 0) { remaining = batch; yield }
  }
  const snapshot = { schemaVersion: schema.version, ...(schema.bundle ? { schemaBundle: schema.bundle } : {}), documentId,
    rootId, blocks: Object.freeze(blocks), children: Object.freeze(children), texts: Object.freeze(texts) }
  return Object.freeze(retiredIds.length ? { ...snapshot, retiredIds: Object.freeze(retiredIds.sort()) } : snapshot)
}
