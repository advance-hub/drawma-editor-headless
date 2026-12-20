import assert from 'node:assert/strict'
import test from 'node:test'
import {
  defaultSchema, DocumentEngine, DocumentError, SchemaRegistry,
  type BlockInvariant, type DocumentSnapshot, type InvariantNode, type Operation,
} from '../src/core/index.ts'

const gridDefinition = defaultSchema.require('table')
const gridInvariant = gridDefinition.invariants![0]
const gridDefinitions = ['page', 'table-row', 'table-cell'].map(type => defaultSchema.require(type))
const snapshot: DocumentSnapshot = {
  documentId: 'schema-incremental', schemaVersion: 1, rootId: 'root',
  blocks: {
    root: { type: 'page', attrs: {} },
    table: { type: 'table', attrs: { columns: 2 } },
    'row-a': { type: 'table-row', attrs: {} },
    'row-b': { type: 'table-row', attrs: {} },
    a1: { type: 'table-cell', attrs: {} }, a2: { type: 'table-cell', attrs: {} },
    b1: { type: 'table-cell', attrs: {} }, b2: { type: 'table-cell', attrs: {} },
  },
  children: { root: ['table'], table: ['row-a', 'row-b'], 'row-a': ['a1', 'a2'], 'row-b': ['b1', 'b2'] },
  texts: {},
}

const set = (id: string, patch: Extract<Operation, { kind: 'block.setAttrs' }>['patch']): Operation =>
  ({ kind: 'block.setAttrs', id, patch })
const remove = (id: string): Operation => ({ kind: 'block.delete', id })
const insertCell = (id: string, parent: string, before: string | null = null): Operation =>
  ({ kind: 'block.insert', parent, before, record: { id, type: 'table-cell', attrs: {} } })
const move = (id: string, parent: string, before: string | null = null): Operation => ({ kind: 'block.move', id, parent, before })

function recordInvariantAttrReads(rule: BlockInvariant, reads: Map<number, Set<string | null>>): BlockInvariant {
  const trace = (node: InvariantNode, depth: number): InvariantNode => {
    const read = (key: PropertyKey | null) => {
      if (typeof key === 'symbol') return
      let keys = reads.get(depth)
      if (!keys) reads.set(depth, keys = new Set())
      keys.add(typeof key === 'number' ? String(key) : key)
    }
    const attrs = new Proxy(node.block.attrs, {
      get(target, key, receiver) { read(key); return Reflect.get(target, key, receiver) },
      has(target, key) { read(key); return Reflect.has(target, key) },
      getOwnPropertyDescriptor(target, key) { read(key); return Reflect.getOwnPropertyDescriptor(target, key) },
      // 枚举也依赖当前不存在的属性，有限字段清单无法证明完整。
      ownKeys(target) { read(null); return Reflect.ownKeys(target) },
    })
    return Object.freeze({
      block: Object.freeze({ ...node.block, attrs }),
      get children() { return node.children.map(child => trace(child, depth + 1)) },
    })
  }
  return { ...rule, validate: node => rule.validate(trace(node, 0)) }
}

test('观察规则的实际属性访问，核对内置清单并报告扩展遗漏与枚举', () => {
  const inspect = (rule: BlockInvariant) => {
    const reads = new Map<number, Set<string | null>>()
    const monitored = recordInvariantAttrReads(rule, reads)
    const schema = new SchemaRegistry([...gridDefinitions, { ...gridDefinition, invariants: [monitored] }])
    new DocumentEngine(snapshot, { schema }).dispose()
    return [...reads].flatMap(([depth, keys]) => [...keys]
      .filter(key => key === null || !rule.attrDependencies?.some(dependency => dependency.depth === depth && dependency.keys.includes(key)))
      .map(key => ({ depth, key })))
  }
  assert.deepEqual(inspect(gridInvariant), [])
  const extension: BlockInvariant = {
    descendantDepth: 2,
    attrDependencies: [{ depth: 0, keys: ['columns'] }],
    validate: ({ block, children }) => {
      assert.equal(block.attrs.columns, 2)
      assert.deepEqual(Object.keys(children[0].block.attrs), [])
      assert.equal(Object.hasOwn(children[0].children[0].block.attrs, 'hidden'), false)
      return !('locked' in children[0].children[0].block.attrs)
    },
  }
  assert.deepEqual(inspect(extension), [{ depth: 1, key: null }, { depth: 2, key: 'hidden' }, { depth: 2, key: 'locked' }])
})

test('扩展漏报后代属性依赖时仍拒绝会破坏不变量的提交', () => {
  const schema = new SchemaRegistry([...gridDefinitions, {
    ...gridDefinition,
    invariants: [{
      descendantDepth: 2,
      attrDependencies: [{ depth: 0, keys: ['columns'] }],
      validate: ({ children }) => children.every(row => row.children.every(cell => cell.block.attrs.locked !== true)),
    }],
  }])
  const engine = new DocumentEngine(snapshot, { schema })
  const previous = engine.exportSnapshot()
  const invalid = { ...snapshot, blocks: {
    ...snapshot.blocks, a1: { ...snapshot.blocks.a1, attrs: { locked: true } },
  } }
  assert.throws(() => new DocumentEngine(invalid, { schema }), /结构不变量未满足/)
  assert.throws(() => engine.execute([set('a1', { set: { locked: true } })]), /结构不变量未满足/)
  assert.equal(engine.revision, 0)
  assert.deepEqual(engine.exportSnapshot(), previous)
})

test('内置表格按已知属性调度，扩展按实际影响深度在提交边界执行一次', t => {
  let captionCalls = 0
  const validate = t.mock.method(SchemaRegistry.prototype, 'validateInvariants')
  const schema = new SchemaRegistry([...gridDefinitions, {
    ...gridDefinition,
    invariants: [gridInvariant, {
      descendantDepth: 0,
      attrDependencies: [{ depth: 0, keys: ['caption'] }],
      validate: ({ block }) => { captionCalls++; return block.attrs.caption !== false },
    }],
  }])
  const engine = new DocumentEngine(snapshot, { schema })
  const tableRules = schema.require('table').invariants!
  const scheduled = () => validate.mock.calls.filter(call => call.arguments[3]).map(call => [...call.arguments[3]!])
  assert.strictEqual(tableRules[0], gridInvariant)
  assert.equal(captionCalls, 1)
  engine.execute([
    set('row-a', { set: { columns: 3, caption: false, rowSpan: 2 } }),
    set('a1', { unset: ['colSpan'], set: { columns: 3, caption: false } }),
    { kind: 'text.delta', id: 'a1', slot: 'body', delta: [{ insert: '文本' }] },
  ])
  assert.deepEqual(scheduled(), [])
  assert.equal(captionCalls, 1)
  engine.execute([set('table', { set: { columns: 2, color: 'red' } })])
  assert.deepEqual(scheduled(), [[tableRules[1]]])
  assert.equal(captionCalls, 2)
  engine.execute([
    set('table', { set: { columns: 3 } }), set('table', { set: { columns: 2 } }),
    set('a1', { set: { rowSpan: 1 } }), set('a2', { set: { colSpan: 1 } }),
  ])
  assert.deepEqual(scheduled().at(-1), tableRules)
  assert.equal(captionCalls, 3)
  engine.execute([set('a1', { unset: ['rowSpan'] }), set('table', { set: { caption: '表格' } })])
  assert.deepEqual(scheduled().at(-1), tableRules)
  assert.equal(captionCalls, 4)
  assert.throws(() => engine.execute([set('table', { set: { caption: false } })]), /结构不变量未满足/)
  assert.equal(engine.getAttr('table', 'caption'), '表格')
  assert.deepEqual(scheduled().at(-1), [tableRules[1]])
  assert.equal(captionCalls, 5)
})

test('字段依赖固定在已注册的规则上并受验证深度约束', () => {
  const keys = ['columns']
  const dependencies = [{ depth: 0, keys }]
  const createSchema = () => new SchemaRegistry([...gridDefinitions, {
    ...gridDefinition,
    invariants: [{ ...gridInvariant, attrDependencies: dependencies }],
  }])
  const schema = createSchema()
  keys.push('caption')
  dependencies.push({ depth: 3, keys: ['rowSpan'] })
  const registered = schema.require('table').invariants![0].attrDependencies
  assert.deepEqual(registered, [{ depth: 0, keys: ['columns'] }])
  assert.ok(Object.isFrozen(registered![0].keys))
  assert.throws(createSchema, /属性依赖深度非法/)
})

test('表格事务增量验证与全量快照验证一致，拒绝时保留原快照', () => {
  const editOnlySchema = new SchemaRegistry([...gridDefinitions, { ...gridDefinition, invariants: undefined }])
  const cases: { name: string; valid: boolean; operations: readonly Operation[] }[] = [
    { name: '单元格元数据', valid: true, operations: [set('a1', { set: { align: 'right', metadata: { note: '新' } } })] },
    { name: '多操作扩列', valid: true, operations: [set('table', { set: { columns: 3 } }), insertCell('a3', 'row-a'), insertCell('b3', 'row-b')] },
    { name: '只扩列不补齐', valid: false, operations: [set('table', { set: { columns: 3 } })] },
    { name: '跨行覆盖', valid: true, operations: [set('a1', { set: { rowSpan: 2 } }), remove('b1')] },
    { name: '跨行重叠', valid: false, operations: [set('a1', { set: { rowSpan: 2 } })] },
    { name: '横跨列', valid: true, operations: [set('b1', { set: { colSpan: 2 } }), remove('b2')] },
    { name: '横跨超列', valid: false, operations: [set('b2', { set: { colSpan: 2 } })] },
    { name: '行内重排', valid: true, operations: [move('a2', 'row-a', 'a1')] },
    { name: '跨行互换', valid: true, operations: [move('a2', 'row-b'), move('b2', 'row-a')] },
    { name: '跨行移动后结构崩坏', valid: false, operations: [move('a2', 'row-b')] },
    { name: '先改变跨度再移动带跨行单元格的行', valid: false, operations: [
      set('a1', { set: { rowSpan: 2 } }), remove('b1'), move('row-a', 'table'),
    ] },
  ]
  for (const { name, valid, operations } of cases) {
    const candidate = new DocumentEngine(snapshot)
    const editOnly = new DocumentEngine(snapshot, { schema: editOnlySchema })
    editOnly.execute(operations)
    const edited = editOnly.exportSnapshot()
    if (valid) {
      const validated = new DocumentEngine(edited)
      candidate.execute(operations)
      assert.deepEqual(candidate.exportSnapshot(), validated.exportSnapshot(), name)
    } else {
      assert.throws(() => new DocumentEngine(edited), /行未填满|重叠|跨度超出边界/, `${name}（完整校验）`)
      assert.throws(() => candidate.execute(operations), /行未填满|重叠|跨度超出边界/, `${name}（增量校验）`)
      assert.equal(candidate.revision, 0, name)
      assert.deepEqual(candidate.exportSnapshot(), new DocumentEngine(snapshot).exportSnapshot(), name)
    }
  }
})

test('固定种子的混合表格扩展事务在增量校验与完整快照重开间一致', () => {
  const bundle = { id: 'drawma.test.table-extensions', version: 1, digest: 'a'.repeat(64) }
  const definitions = (invariants?: readonly BlockInvariant[]) => [...gridDefinitions, { ...gridDefinition, invariants }]
  const schema = new SchemaRegistry(definitions([gridInvariant, {
    descendantDepth: 2,
    attrDependencies: [{ depth: 0, keys: ['capacity'] }],
    validate: ({ block, children }) => children.every(row => row.children.reduce(
      (total, cell) => total + Number(cell.block.attrs.weight ?? 0), 0,
    ) <= Number(block.attrs.capacity ?? 2)),
  }]), { bundle })
  // 保留数据形状和父子约束，生成候选快照后用独立打开路径判断完整不变量。
  const editOnlySchema = new SchemaRegistry(definitions(), { bundle })
  const source = { ...snapshot, schemaBundle: bundle }
  let seed = 0x1742ac9
  const next = (count: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return (seed >>> 8) % count
  }
  let accepted = 0
  let rejected = 0
  for (let index = 0; index < 96; index++) {
    const row = next(2) === 0 ? 'a' : 'b'
    const other = row === 'a' ? 'b' : 'a'
    const cell = `${row}${next(2) + 1}`
    const operations = [set(cell, { set: { weight: next(5) } })]
    switch (next(6)) {
      case 0: operations.push(set('table', { set: { capacity: next(6) } })); break
      case 1: operations.push(set(`${row}1`, { set: { colSpan: 2 } }), remove(`${row}2`)); break
      case 2: operations.push(set('a1', { set: { rowSpan: 2 } })); break
      case 3: operations.push(move(`${row}2`, `row-${other}`), move(`${other}2`, `row-${row}`)); break
      case 4: operations.push(set('table', { set: { columns: 3 } }), insertCell('a3', 'row-a'), insertCell('b3', 'row-b')); break
    }
    const editOnly = new DocumentEngine(source, { schema: editOnlySchema })
    editOnly.execute(operations)
    const edited = editOnly.exportSnapshot()
    editOnly.dispose()
    const candidate = new DocumentEngine(source, { schema })
    const previous = candidate.exportSnapshot()
    let full: DocumentEngine | undefined
    try { full = new DocumentEngine(edited, { schema }) }
    catch (error) { if (!(error instanceof DocumentError) || error.code !== 'schema') throw error }
    if (full) {
      accepted++
      candidate.execute(operations)
      assert.deepEqual(candidate.exportSnapshot(), full.exportSnapshot(), `样本 ${index}`)
      full.dispose()
    } else {
      rejected++
      assert.throws(() => candidate.execute(operations), { code: 'schema' }, `样本 ${index}`)
      assert.equal(candidate.revision, 0)
      assert.deepEqual(candidate.exportSnapshot(), previous)
    }
    candidate.dispose()
  }
  assert.ok(accepted > 0 && rejected > 0)
})
