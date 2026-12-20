import { DocumentError, type BlockRecord, type DocumentSnapshot, type JsonObject, type JsonValue, type Operation, type RestorableBlock } from './types.ts'

interface JsonBudget {
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxBytes: number
}

export const maxJsonDepth = 24
const defaultBudget = { maxDepth: maxJsonDepth, maxNodes: 200_000, maxBytes: 8_000_000 }
const reservedKeys = new Set(['__proto__', 'prototype', 'constructor'])

export interface JsonUsage {
  readonly nodes: number
  /** 与 cloneJson 一致的保守字节计费。 */
  readonly bytes: number
  /** 规范 JSON.stringify 的实际 UTF-8 字节数。 */
  readonly utf8Bytes: number
}

export interface JsonFootprint extends JsonUsage {
  readonly depth: number
}

const nodeBytes = 3
// 固定外壳只含 ASCII。数组分隔符和动态值在复制时加入，避免对整棵子树再做一次序列化。
const restoreShell = JSON.stringify({ record: { id: '', type: '', attrs: {} }, children: [], texts: {} }).length
const emptyObjectBytes = 2
const bodyExtra = JSON.stringify({ body: [{ text: '' }] }).length - emptyObjectBytes
const restoreContentBytes = new WeakMap<readonly unknown[], number>()

/** 仅为引擎生成的冻结数组提供去掉方括号后的精确字节数。 */
export function restoredContentBytes(blocks: readonly RestorableBlock[]): number | undefined {
  return restoreContentBytes.get(blocks)
}

const expandingJsonCharacter = /[\x00-\x1f"\\\u0080-\uffff]/

function chargedStringBytes(value: string, available = Infinity): number {
  let bytes = 0
  // 控制字符可能采用六字节转义，UTF-16 代理对按两个代码单元计费。
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f) bytes += 6
    else if (code <= 0x7f) bytes += code === 34 || code === 92 ? 2 : 1
    else bytes += code < 0x800 ? 2 : 3
    if (bytes > available) throw new DocumentError('limit', 'JSON 数据超过字节预算')
  }
  return bytes
}

/** 对已验证字符串一次计算两种口径。短转义与代理对的实际字节数少于预算。 */
function measureExpandedString(value: string, nodes: number, punctuation: number): JsonFootprint {
  let bytes = 0
  let excess = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f) {
      bytes += 6
      if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) excess += 4
    } else if (code <= 0x7f) bytes += code === 34 || code === 92 ? 2 : 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 6; excess += 2; index++ }
    else bytes += 3
  }
  return { nodes, bytes: nodeBytes + bytes, utf8Bytes: punctuation + bytes - excess, depth: 0 }
}

export function emptyJsonContainer(): { nodes: number; bytes: number; utf8Bytes: number; depth: number } {
  return { nodes: 1, bytes: nodeBytes, utf8Bytes: 2, depth: 0 }
}

function measureString(value: string, nodes: number, punctuation: number): JsonFootprint {
  if (!expandingJsonCharacter.test(value)) {
    return { nodes, bytes: nodeBytes + value.length, utf8Bytes: punctuation + value.length, depth: 0 }
  }
  return measureExpandedString(value, nodes, punctuation)
}

/** 属性名、冒号和预留的逗号；不包含属性值或顶层容器。 */
export function jsonProperty(key: string): JsonUsage {
  return measureString(key, 0, 4)
}

/** 计算已验证且规范化后的 JSON，供增量快照预算复用。 */
export function measureJson(value: unknown): JsonFootprint {
  if (typeof value === 'string') return measureString(value, 1, 2)
  if (value === null || typeof value !== 'object') {
    const length = String(value).length
    return { nodes: 1, bytes: nodeBytes + length, utf8Bytes: length, depth: 0 }
  }
  const size = emptyJsonContainer()
  const add = (child: unknown, key?: string) => {
    const measured = measureJson(child)
    size.nodes += measured.nodes
    size.bytes += measured.bytes
    size.utf8Bytes += measured.utf8Bytes
    size.depth = Math.max(size.depth, measured.depth + 1)
    if (key === undefined) size.utf8Bytes++
    else {
      const property = jsonProperty(key)
      size.bytes += property.bytes
      size.utf8Bytes += property.utf8Bytes
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) add(item)
    if (value.length) size.utf8Bytes--
  } else {
    const keys = Object.keys(value)
    for (const key of keys) add((value as JsonObject)[key], key)
    if (keys.length) size.utf8Bytes--
  }
  return size
}

export function assertKey(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || !value.isWellFormed() || reservedKeys.has(value)) {
    throw new DocumentError('invalid-data', `非法${label}`)
  }
}

export function assertObject(value: unknown, label: string): asserts value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DocumentError('invalid-data', `${label}必须是 JSON 对象`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new DocumentError('invalid-data', `${label}必须是普通对象`)
  }
}

export function assertArray(value: unknown, label: string): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) throw new DocumentError('invalid-data', `${label}必须是数组`)
}

export function cloneJson<T>(input: T, budget: Partial<JsonBudget> = {}): T {
  return copyJson(input, budget, 'json') as T
}

/** 仅限 Transaction.applyGroup 产生的逆操作，外部提交和回放输入均走 cloneJson。 */
export function copyInverseGroups(input: readonly (readonly Operation[])[], budget: Partial<JsonBudget>) {
  return copyJson(input, budget, 'inverse') as typeof input
}

type IndexedInput = Omit<DocumentSnapshot, 'blocks' | 'children' | 'texts'> & {
  blocks: Map<string, BlockRecord>
  children: ReadonlyMap<string, readonly string[]>
  texts: ReadonlyMap<string, DocumentSnapshot['texts'][string]>
}

/** 仅供打开快照使用。索引归引擎独占，值和普通 JSON 副本一样深冻结。 */
export function copySnapshotInput(input: DocumentSnapshot, budget: Partial<JsonBudget>): IndexedInput {
  return copyJson(input, budget, 'snapshot') as IndexedInput
}

function copyJson(input: unknown, budget: Partial<JsonBudget>, mode: 'json' | 'snapshot' | 'inverse'): unknown {
  const { maxDepth, maxNodes, maxBytes } = { ...defaultBudget, ...budget }
  let nodes = 0
  let bytes = 0

  function charge(value: string) {
    // 先按最小字节数拒绝超限输入，普通 ASCII 长段落无需逐字符计费。
    const available = maxBytes - bytes
    if (value.length > available) throw new DocumentError('limit', 'JSON 数据超过字节预算')
    bytes += expandingJsonCharacter.test(value) ? chargedStringBytes(value, available) : value.length
  }

  function read(object: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    if (!descriptor || !('value' in descriptor)) {
      throw new DocumentError('invalid-data', 'JSON 中不允许访问器或稀疏数组')
    }
    return descriptor.value
  }

  function field(object: object, key: string, depth: number): JsonValue {
    bytes += nodeBytes
    charge(key)
    // 分组数组、操作数组、操作对象依次在第 0、1、2 层，不能匹配用户属性里的同名字段。
    if (mode === 'inverse' && depth === 2 && key === 'blocks' && 'kind' in object && object.kind === 'block.restore') {
      return restoreBlocks((object as Extract<Operation, { kind: 'block.restore' }>).blocks, depth + 1)
    }
    return visit(read(object, key), depth + 1)
  }

  function chargeNode(depth: number) {
    if (depth > maxDepth || ++nodes > maxNodes || (bytes += nodeBytes) > maxBytes) {
      throw new DocumentError('limit', 'JSON 数据超过深度、节点或字节预算')
    }
  }

  // 恢复块的固定键均为 ASCII，与 field 对键和子节点的计费相同。
  function fixedField(key: string, depth: number) {
    bytes += nodeBytes + key.length
    chargeNode(depth)
  }

  let contentBytes = 0
  function restoreString(value: string) {
    if (value.length > maxBytes - bytes) throw new DocumentError('limit', 'JSON 数据超过字节预算')
    // 节点已由 chargeNode 计费，双引号已包含在固定结构或子 ID 数组中。
    const size = measureString(value, 0, 0)
    bytes += size.bytes - nodeBytes
    contentBytes += size.utf8Bytes
    if (bytes > maxBytes) throw new DocumentError('limit', 'JSON 数据超过字节预算')
  }

  function restoreTexts(block: RestorableBlock, depth: number): JsonValue {
    const { texts } = block
    const keys = Object.keys(texts)
    if (!keys.length) {
      fixedField('texts', depth + 1)
      return Object.freeze({})
    }
    // 单个无标记正文片段只需重建普通对象外壳，保留原始字符串校验与计费。
    const body = texts.body
    if (keys.length === 1 && body?.length === 1 && 'text' in body[0] && !body[0].marks) {
      fixedField('texts', depth + 1)
      fixedField('body', depth + 2)
      chargeNode(depth + 3)
      fixedField('text', depth + 4)
      const text = body[0].text
      if (!text.isWellFormed()) throw new DocumentError('invalid-data', 'JSON 字符串包含未配对的 UTF-16 代理项')
      restoreString(text)
      contentBytes += bodyExtra
      return Object.freeze({ body: Object.freeze([Object.freeze({ text })]) })
    }
    const copy = field(block, 'texts', depth)
    contentBytes += measureJson(copy).utf8Bytes - emptyObjectBytes
    return copy
  }

  function restoreBlocks(blocks: readonly RestorableBlock[], depth: number): JsonValue {
    chargeNode(depth)
    if (blocks.length > maxNodes - nodes) throw new DocumentError('limit', 'JSON 数组超过节点预算')
    const result = new Array<JsonValue>(blocks.length)
    contentBytes = blocks.length * restoreShell + Math.max(0, blocks.length - 1)
    for (let i = 0; i < blocks.length; i++) {
      const { record, children } = blocks[i]
      chargeNode(depth + 1)
      // 记录与孩子 ID 在建树时已校验。只共享深冻结的空属性记录和顺序数组。
      fixedField('record', depth + 2)
      fixedField('id', depth + 3)
      restoreString(record.id)
      fixedField('type', depth + 3)
      restoreString(record.type)
      let frozen: Readonly<BlockRecord> = record
      if (Object.keys(record.attrs).length) {
        const attrs = field(record, 'attrs', depth + 2) as JsonObject
        contentBytes += measureJson(attrs).utf8Bytes - emptyObjectBytes
        frozen = Object.freeze({ id: record.id, type: record.type, attrs })
      } else fixedField('attrs', depth + 3)
      fixedField('children', depth + 2)
      // 每个 ID 一对引号，相邻项之间一个逗号。
      if (children.length) contentBytes += children.length * 3 - 1
      for (const child of children) {
        chargeNode(depth + 3)
        restoreString(child)
      }
      result[i] = Object.freeze({ record: frozen, children, texts: restoreTexts(blocks[i], depth + 1) })
    }
    restoreContentBytes.set(result, contentBytes)
    return Object.freeze(result)
  }

  function visit(value: unknown, depth: number): JsonValue {
    chargeNode(depth)
    if (typeof value === 'string') {
      if (!value.isWellFormed()) throw new DocumentError('invalid-data', 'JSON 字符串包含未配对的 UTF-16 代理项')
      charge(value)
      return value
    }
    if (value === null || typeof value === 'boolean') {
      charge(String(value))
      return value
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      charge(String(value))
      return value === 0 ? 0 : value
    }
    if (Array.isArray(value)) {
      const length = value.length
      if (length > maxNodes - nodes) throw new DocumentError('limit', 'JSON 数组超过节点预算')
      if (length === 1) return Object.freeze([visit(read(value, '0'), depth + 1)])
      const items = new Array<JsonValue>(length)
      for (let index = 0; index < length; index++) items[index] = visit(read(value, String(index)), depth + 1)
      return Object.freeze(items)
    }
    assertObject(value, '输入')
    const keys = Object.keys(value)
    // 常见形状直接构造，只有键名和顺序完全相同时使用。字段仍按通用路径计费和校验。
    if (keys.length === 0) return Object.freeze({})
    if (keys.length === 1) {
      if (keys[0] === 'text') return Object.freeze({ text: field(value, 'text', depth) })
      if (keys[0] === 'body') return Object.freeze({ body: field(value, 'body', depth) })
    } else if (keys.length === 2 && keys[0] === 'type' && keys[1] === 'attrs') {
      return Object.freeze({ type: field(value, 'type', depth), attrs: field(value, 'attrs', depth) })
    }
    const result: Record<string, JsonValue> = {}
    for (const key of keys) {
      assertKey(key, 'JSON 键')
      const child = field(value, key, depth)
      // 大字典直接写入副本，遇到继承属性时仍用自有数据属性遮蔽，避免触发原型上的 setter。
      if (key in result) Object.defineProperty(result, key, { value: child, enumerable: true })
      else result[key] = child
    }
    return Object.freeze(result)
  }

  if (mode !== 'snapshot') return visit(input, 0)
  chargeNode(0)
  assertObject(input, '文档快照')
  const snapshot: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(input)) {
    assertKey(key, 'JSON 键')
    if (key !== 'blocks' && key !== 'texts' && key !== 'children') {
      snapshot[key] = field(input, key, 0)
      continue
    }
    bytes += nodeBytes
    charge(key)
    const entries = read(input, key)
    chargeNode(1)
    assertObject(entries, '快照集合')
    const index = new Map<string, unknown>()
    for (const id of Object.keys(entries)) {
      assertKey(id, 'JSON 键')
      const value = field(entries, id, 1)
      if (key === 'blocks') {
        // 块 ID 只取集合键，不接收记录里伪造的 ID。完整隔离输入后再执行自定义校验。
        assertObject(value, '块记录')
        const record = value as JsonObject
        index.set(id, Object.freeze({ id, type: record.type, attrs: record.attrs }))
      } else index.set(id, value)
    }
    snapshot[key] = index
  }
  return snapshot
}

export function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length && left.every((value, index) => equalJson(value, right[index]))
  }
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) =>
    Object.hasOwn(right, key) &&
    equalJson((left as JsonObject)[key], (right as JsonObject)[key]))
}
