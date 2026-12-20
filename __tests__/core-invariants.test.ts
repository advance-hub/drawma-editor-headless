import assert from 'node:assert/strict'
import test from 'node:test'
import {
  defaultSchema, DocumentEngine, DocumentError, PositionMapping, readDocument, SchemaRegistry, TextBuffer,
  type DocumentSnapshot, type InvariantNode, type MapStep, type MappedPoint, type Point,
} from '../src/core/index.ts'
import { createProjectionDependency, ReactiveDocument } from '../src/reactive/index.ts'

test('只读槽遍历支持提前退出，拦截嵌套写入，回调抛错后释放读锁', t => {
  const engine = new DocumentEngine(table)
  t.after(() => engine.dispose())
  const reader = readDocument(engine)
  const edit = () => engine.execute([{ kind: 'text.delta', id: 'cell-a', slot: 'body', delta: [{ insert: '新增' }] }])
  let calls = 0
  assert.equal(reader.visitTextBuffers!((id, slot, buffer) => {
    assert.equal(buffer, reader.getText(id, slot))
    assert.throws(edit, /空闲/)
    calls++
    return false
  }), false)
  assert.equal(calls, 1)
  assert.throws(() => reader.visitTextBuffers!(() => { throw new Error('回调异常') }), /回调异常/)
  edit()
  const seen = new Set<string>()
  assert.equal(reader.visitTextBuffers!((id, slot, buffer) => {
    seen.add(id)
    assert.equal(slot, 'body')
    assert.equal(buffer.plainText(), id === 'cell-a' ? '新增' : '')
    return true
  }), true)
  assert.deepEqual(seen, new Set(['cell-a', 'cell-b', 'cell-c', 'cell-d']))
})

const table: DocumentSnapshot = {
  documentId: 'grid',
  schemaVersion: 1,
  rootId: 'root',
  blocks: {
    root: { type: 'page', attrs: {} },
    table: { type: 'table', attrs: { columns: 2 } },
    'row-1': { type: 'table-row', attrs: {} },
    'row-2': { type: 'table-row', attrs: {} },
    'cell-a': { type: 'table-cell', attrs: {} },
    'cell-b': { type: 'table-cell', attrs: {} },
    'cell-c': { type: 'table-cell', attrs: {} },
    'cell-d': { type: 'table-cell', attrs: {} },
  },
  children: { root: ['table'], table: ['row-1', 'row-2'], 'row-1': ['cell-a', 'cell-b'], 'row-2': ['cell-c', 'cell-d'] },
  texts: {},
}

const paragraph: DocumentSnapshot = {
  documentId: 'doc',
  schemaVersion: 1,
  rootId: 'root',
  blocks: { root: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
  children: { root: ['p'] },
  texts: { p: { body: [{ text: '原文' }] } },
}

test('复用默认定义的自定义 Schema 仍拒绝不完整或重叠网格，合法批量调整可以发布', () => {
  const schema = new SchemaRegistry(['page', 'table', 'table-row', 'table-cell'].map(type => defaultSchema.require(type)))
  const { 'cell-d': _removed, ...blocks } = table.blocks
  assert.throws(() => new DocumentEngine({
    ...table, blocks, children: { ...table.children, 'row-2': ['cell-c'] },
  }, { schema }), /行未填满/)
  const engine = new DocumentEngine(table, { schema })
  const span = { kind: 'block.setAttrs', id: 'cell-a', patch: { set: { rowSpan: 2 } } } as const
  assert.throws(() => engine.execute([span]), /单元格重叠或超出列数/)
  assert.deepEqual(engine.getChildren('row-2'), ['cell-c', 'cell-d'])
  assert.equal(engine.getAttr('cell-a', 'rowSpan'), undefined)
  assert.equal(engine.revision, 0)
  engine.execute([span, { kind: 'block.delete', id: 'cell-c' }])
  assert.deepEqual(engine.getChildren('row-2'), ['cell-d'])
  assert.equal(engine.getAttr('cell-a', 'rowSpan'), 2)
})

test('领域不变量只接触声明深度的后代和受影响的容器', () => {
  let calls = 0
  let borrowed: InvariantNode | undefined
  const schema = new SchemaRegistry([
    defaultSchema.require('page'),
    { ...defaultSchema.require('paragraph'), children: { allowed: ['paragraph'] }, invariants: [{
      descendantDepth: 1,
      validate: node => {
        calls++
        borrowed = node
        return node.children.every(child => child.children.length === 0 && child.block.attrs.invalid !== true)
      },
    }] },
  ])
  const engine = new DocumentEngine({
    ...paragraph,
    blocks: {
      ...paragraph.blocks,
      child: { type: 'paragraph', attrs: {} },
      remote: { type: 'paragraph', attrs: {} },
    },
    children: { root: ['p', 'remote'], p: ['child'] },
  }, { schema })
  calls = 0
  assert.throws(() => engine.execute([{ kind: 'block.setAttrs', id: 'child', patch: { set: { invalid: true } } }]),
    /结构不变量未满足/)
  assert.equal(calls, 2)
  assert.throws(() => borrowed!.children, /只在 Schema 验证阶段有效/)
  calls = 0
  engine.execute([{ kind: 'text.delta', id: 'remote', slot: 'body', delta: [{ insert: '更改' }] }])
  assert.equal(calls, 0)
})

test('多个投影先维护，再与正文读键统一刷新，观察者得到同一版本', () => {
  const engine = new DocumentEngine(paragraph)
  const reactive = new ReactiveDocument(readDocument(engine))
  const lengthKey = createProjectionDependency(engine)
  const upperKey = createProjectionDependency(readDocument(engine))
  let textLength = 2
  let label = '原文'
  let evaluations = 0
  const full = reactive.computed(reader => {
    evaluations++
    lengthKey.read()
    upperKey.read()
    return [reader.getText('p', 'body')!.plainText(), textLength, label]
  })
  const notified: unknown[] = []
  const externalReads: unknown[] = []
  const stop = full.subscribe(() => notified.push(full.get()))
  engine.subscribe(() => {
    textLength = engine.getText('p', 'body')!.length
    lengthKey.invalidate()
  }, { phase: 'projection' })
  engine.subscribe(() => {
    label = engine.getAttr('p', 'align')?.toString() ?? engine.getText('p', 'body')!.plainText().toUpperCase()
    upperKey.invalidate()
  }, { phase: 'projection' })
  engine.subscribe(() => externalReads.push(full.get()))
  engine.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: 'a' }] }])
  engine.execute([{ kind: 'block.setAttrs', id: 'p', patch: { set: { align: 'center' } } }])
  assert.deepEqual(notified, [['a原文', 3, 'A原文'], ['a原文', 3, 'center']])
  assert.deepEqual(externalReads, notified)
  assert.equal(evaluations, 3)
  stop()
  reactive.dispose()
})

test('投影失败会隔离，错误回调在有效投影及对外通知之后运行', () => {
  const events: string[] = []
  const engine = new DocumentEngine(paragraph, { onObserverError: error => events.push((error as Error).message) })
  engine.subscribe(() => { throw new Error('projection error') }, { phase: 'projection' })
  engine.subscribe(() => events.push('projection'), { phase: 'projection' })
  engine.subscribe(() => events.push('invalidate'), { phase: 'invalidate' })
  engine.subscribe(() => events.push('notify'))
  engine.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: '新' }] }])
  assert.equal(engine.getText('p', 'body')?.plainText(), '新原文')
  assert.deepEqual(events, ['projection', 'invalidate', 'notify', 'projection error'])
})

test('文本写入只与事务基线比较一次，且所有消费者复用最终变化', () => {
  const engine = new DocumentEngine(paragraph)
  let comparisons = 0
  const equals = TextBuffer.prototype.equals
  TextBuffer.prototype.equals = function (other: TextBuffer): boolean {
    comparisons++
    return equals.call(this, other)
  }
  const received: string[] = []
  for (const phase of ['projection', 'invalidate', 'notify'] as const) {
    engine.subscribe((_commit, writes) => writes.forEachTextSlot((_id, _slot, before, after) => {
      received.push(`${before?.plainText()} → ${after?.plainText()}`)
    }), { phase })
  }
  try {
    engine.execute([
      { kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: 'x' }] },
      { kind: 'text.delta', id: 'p', slot: 'body', delta: [{ delete: 1 }, { insert: '前' }] },
    ])
    assert.equal(comparisons, 1)
    assert.deepEqual(received, Array(3).fill('原文 → 前原文'))
  } finally {
    TextBuffer.prototype.equals = equals
  }
})

test('同 epoch、同修订的不同引擎拒绝另一世代的编辑', () => {
  const first = new DocumentEngine(paragraph, { epoch: 'durable' })
  const second = new DocumentEngine(paragraph, { epoch: 'durable' })
  assert.notEqual(first.engineGeneration, second.engineGeneration)
  assert.throws(() => second.execute([], {
    expectedEpoch: first.epoch, expectedRevision: first.revision, expectedEngineGeneration: first.engineGeneration,
  }), error => error instanceof DocumentError && error.code === 'conflict')
})

test('大量映射按块查询仍保持 split、merge、删除 fallback 的原始步骤顺序', () => {
  const text = (id: string): MapStep => ({ kind: 'text', id, slot: 'body', edits: [{ at: 0, deleted: 0, inserted: 3 }] })
  const steps: MapStep[] = [
    ...Array.from({ length: 100 }, (_, i) => text(`irrelevant-${i}`)),
    text('fallback'),
    { kind: 'split', from: 'p', to: 'right', slot: 'body', at: 2 },
    text('right'),
    { kind: 'merge', from: 'right', into: 'left', slot: 'body', prefixLength: 4 },
    { kind: 'delete', id: 'left', fallback: { blockId: 'fallback', slot: 'body', offset: 2, assoc: 1 } },
    text('fallback'),
  ]
  const mapping = new PositionMapping(steps)
  const oneStep = steps.map(step => new PositionMapping([step]))
  function reference(point: Point): MappedPoint {
    let current = point
    let deleted = false
    for (const apply of oneStep) {
      const result = apply.map(current)
      if (result.kind === 'unresolvable') return result
      if (result.kind === 'mapped') current = result.point
      else {
        if (!result.nearby) return result
        current = result.nearby
        deleted = true
      }
    }
    return deleted ? { kind: 'deleted', nearby: current } : { kind: 'mapped', point: current }
  }
  for (const blockId of ['p', 'right', 'fallback', 'irrelevant-98', 'untouched']) {
    for (const assoc of [-1, 1] as const) {
      for (let offset = 0; offset < 16; offset++) {
        const point = { blockId, slot: 'body', offset, assoc }
        assert.deepEqual(mapping.map(point), reference(point))
      }
    }
  }
})
