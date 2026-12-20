import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DocumentEngine, DocumentError, SchemaRegistry, TextBuffer, type DocumentSnapshot, type Operation, type Point,
  type WriteView,
} from '../src/core/index.ts'
import { Overlay, OverlayMap, publishWrites } from '../src/core/overlay.ts'

function page(body: Record<string, string> = {}): DocumentSnapshot {
  return {
    schemaVersion: 1,
    documentId: 'doc',
    rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} },
      ...Object.fromEntries(Object.keys(body).map((id) => [id, { type: 'paragraph', attrs: {} }])),
    },
    children: { root: Object.keys(body) },
    texts: Object.fromEntries(Object.entries(body).map(([id, text]) => [id, { body: [{ text }] }])),
  }
}

function insert(id: string, parent = 'root', before: string | null = null, text = ''): Operation {
  return { kind: 'block.insert', record: { id, type: 'paragraph', attrs: {} }, parent, before, initialText: text ? [{ text }] : [] }
}

function point(blockId: string, offset: number, assoc: -1 | 1 = 1): Point {
  return { blockId, slot: 'body', offset, assoc }
}

function plain(engine: DocumentEngine, id: string): string | undefined {
  return engine.getText(id, 'body')?.plainText()
}

test('快照和操作边界验证 JSON、树、slot、UTF-16，已读值不可变', () => {
  const source = page({ a: 'A😀', 'a/body': 'B' })
  assert.throws(() => new DocumentEngine({ ...source, children: { root: ['a', 'a'] } }), /多个父块/)
  assert.throws(() => new DocumentEngine({ ...source, children: { root: [], a: ['a/body'], 'a/body': ['a'] } }), /不可达/)
  assert.throws(() => new DocumentEngine({ ...source, texts: { a: { wrong: [{ text: 'x' }] } } }), /slot/)
  assert.throws(() => new DocumentEngine(JSON.parse(JSON.stringify(source).replace('"blocks":{', '"blocks":{"__proto__":{},'))), /JSON 键/)
  assert.throws(() => new DocumentEngine({ ...source, texts: { a: { body: [{ text: '\ud800' }] } } }), /代理项/)

  const engine = new DocumentEngine(source)
  const current = engine.getText('a', 'body')
  const untouched = engine.getText('a/body', 'body')
  assert.equal(current?.length, 3)
  assert.throws(() => current?.slice(0, 2), /代理对/)
  assert.throws(() => engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ retain: 2 }, { delete: 1 }] }]), /代理对/)
  assert.throws(() => engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ retain: 1, attributes: { mystery: true } }] }]), /标记/)

  const attrs = { metadata: { color: 'black' } }
  const op: Operation = { kind: 'block.setAttrs', id: 'a', patch: { set: attrs } }
  const commit = engine.execute([op])
  attrs.metadata.color = 'red'
  assert.deepEqual(engine.getAttr('a', 'metadata'), { color: 'black' })
  assert.ok(Object.isFrozen(engine.getAttr('a', 'metadata')))
  assert.ok(Object.isFrozen(engine.getChildren('root')))
  assert.ok(Object.isFrozen(engine.exportSnapshot().blocks))
  assert.ok(Object.isFrozen(commit.ops[0]))
  assert.equal(engine.getText('a/body', 'body'), untouched)
})

test('文本 Delta 支持格式、原子、逆操作和局部位置变换', () => {
  const atom = { atomId: 'star-42', atomType: 'emoji', attrs: { label: '⭐' } }
  const engine = new DocumentEngine({
    ...page({ a: '' }),
    texts: { a: { body: [{ text: 'abc', marks: [{ type: 'bold' }] }, atom, { text: 'de' }] } },
  })
  const before = engine.getText('a', 'body')!
  const edit = engine.execute([{
    kind: 'text.delta',
    id: 'a',
    slot: 'body',
    delta: [
      { retain: 1, attributes: { bold: null, italic: true } },
      { delete: 2 },
      { insert: '😀', attributes: { link: { href: '/reference' } } },
      { retain: 1, attributes: { underline: true } },
    ],
  }], { captureInverse: true })
  const after = engine.getText('a', 'body')!
  assert.equal(after.plainText(), 'a😀\ufffcde')
  assert.equal(after.length, 6)
  assert.deepEqual(after.slice(3, 4), [{ ...atom, marks: [{ type: 'underline' }] }])
  assert.deepEqual([...after.iterateRuns(0, 1)], [{ text: 'a', marks: [{ type: 'italic' }] }])
  assert.deepEqual(edit.mapping.map(point('a', 2)), { kind: 'deleted', nearby: point('a', 3) })
  assert.deepEqual(edit.mapping.map(point('a', 1, -1)), { kind: 'mapped', point: point('a', 1, -1) })
  assert.deepEqual(edit.mapping.map(point('a', 1)), { kind: 'mapped', point: point('a', 3) })
  engine.execute(edit.inverse!, { origin: 'history' })
  assert.ok(engine.getText('a', 'body')!.equals(before))
  assert.ok(Object.isFrozen(after.toRuns()[2]))
  assert.throws(() => engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: atom }] }]), /重复内联原子/)
  assert.throws(() => engine.execute([{
    kind: 'text.delta', id: 'a', slot: 'body', delta: [{ retain: 1, attributes: { link: { href: 'javascript:unsafe' } } }],
  }]), /安全的 href/)
  assert.equal(TextBuffer.fromRuns([{ text: 'ab' }, { text: 'cd' }]).toRuns().length, 1)
})

test('分割和合并保留身份，删除和恢复在提交日志中显式表达', () => {
  const engine = new DocumentEngine(page({ a: 'abcdef', b: 'other' }))
  const leftRecord = engine.getBlock('a')
  const split = engine.execute([{ kind: 'block.split', id: 'a', slot: 'body', offset: 3, newId: 'c' }])
  assert.equal(engine.getBlock('a'), leftRecord)
  assert.deepEqual(engine.getChildren('root'), ['a', 'c', 'b'])
  assert.deepEqual(split.mapping.map(point('a', 3, -1)), { kind: 'mapped', point: point('a', 3, -1) })
  assert.deepEqual(split.mapping.map(point('a', 3)), { kind: 'mapped', point: point('c', 0) })
  assert.deepEqual(split.mapping.map(point('a', 5)), { kind: 'mapped', point: point('c', 2) })

  engine.execute([{ kind: 'block.setAttrs', id: 'c', patch: { set: { color: 'red' } } }])
  const merge = engine.execute([{ kind: 'block.merge', leftId: 'a', rightId: 'c', slot: 'body' }], { captureInverse: true })
  assert.equal(plain(engine, 'a'), 'abcdef')
  assert.deepEqual(merge.mapping.map(point('c', 2)), { kind: 'mapped', point: point('a', 5) })
  assert.throws(() => engine.execute([insert('c')]), /已使用/)
  const reopened = new DocumentEngine(engine.exportSnapshot())
  assert.throws(() => reopened.execute([insert('c')]), /已使用/)
  const restored = engine.execute(merge.inverse!, { origin: 'history' })
  assert.deepEqual(restored.mapping.map(point('a', 5)), { kind: 'mapped', point: point('c', 2) })
  assert.equal(engine.getAttr('c', 'color'), 'red')

  const deletion = engine.execute([{ kind: 'block.delete', id: 'c' }, { kind: 'block.delete', id: 'b' }], { captureInverse: true })
  assert.deepEqual(deletion.mapping.map(point('c', 1)), { kind: 'deleted', nearby: point('a', 3, -1) })
  assert.throws(() => engine.execute(deletion.inverse!), /历史或同步事务/)
  engine.execute(deletion.inverse!, { origin: 'history' })
  assert.deepEqual(engine.getChildren('root'), ['a', 'c', 'b'])
  assert.equal(plain(engine, 'c'), 'def')
})

test('扁平树打开与历史恢复仍检查根、直属子块和剩余深度', () => {
  const limits = { maxDepth: 0 }
  new DocumentEngine(page(), { limits }).dispose()
  assert.throws(() => new DocumentEngine(page({ a: '正文' }), { limits }), { code: 'limit' })
  const engine = new DocumentEngine({ ...page(), retiredIds: ['list', 'item', 'nested'] }, { limits: { maxDepth: 2 } })
  const restore = (id: string, type: string, parent: string) => engine.execute([{
    kind: 'block.restore', rootId: id, parent, before: null,
    blocks: [{ record: { id, type, attrs: {} }, children: [], texts: {} }],
  }], { origin: 'history' })
  restore('list', 'list', 'root')
  restore('item', 'list-item', 'list')
  assert.throws(() => restore('nested', 'list', 'item'), { code: 'limit' })
  assert.deepEqual(engine.getChildren('item'), [])
  assert.deepEqual(engine.exportSnapshot().retiredIds, ['nested'])
  engine.dispose()
})

test('移动拒绝成环、过期锚点和深度溢出，保留原记录和文本引用', () => {
  const engine = new DocumentEngine(page({ a: 'one', b: 'two' }), { limits: { maxDepth: 4 } })
  const recurrence: readonly Operation[] = [
    { kind: 'block.insert', record: { id: 'list', type: 'list', attrs: {} }, parent: 'root', before: null },
    { kind: 'block.insert', record: { id: 'item', type: 'list-item', attrs: {} }, parent: 'list', before: null },
    { kind: 'block.insert', record: { id: 'nested', type: 'list', attrs: {} }, parent: 'item', before: null },
    { kind: 'block.insert', record: { id: 'child', type: 'list-item', attrs: {} }, parent: 'nested', before: null },
  ]
  engine.execute(recurrence)
  const initial = engine.exportSnapshot()
  assert.throws(() => engine.execute([{ kind: 'block.move', id: 'list', parent: 'child', before: null }]), /后代/)
  assert.throws(() => engine.execute([{ kind: 'block.move', id: 'a', parent: 'root', before: 'nested' }]), /锚点/)
  assert.throws(() => engine.execute([{ kind: 'block.move', id: 'a', parent: 'root', before: null, expectedParent: 'other' }]), /原父级/)
  assert.throws(() => engine.execute([{
    kind: 'block.insert', record: { id: 'too-deep', type: 'list', attrs: {} }, parent: 'child', before: null,
  }]), /最大深度/)
  assert.deepEqual(engine.exportSnapshot(), initial)
  const record = engine.getBlock('a')
  const text = engine.getText('a', 'body')
  const moved = engine.execute([{ kind: 'block.move', id: 'a', parent: 'root', before: null }], { captureInverse: true })
  assert.deepEqual(engine.getChildren('root'), ['b', 'list', 'a'])
  assert.equal(engine.getBlock('a'), record)
  assert.equal(engine.getText('a', 'body'), text)
  assert.equal(engine.getParent('a'), 'root')
  engine.execute(moved.inverse!, { origin: 'history' })
  assert.deepEqual(engine.exportSnapshot(), initial)
})

test('表格网格在原子事务结束时验证跨行覆盖与重叠，失败不泄漏任一写入', () => {
  const engine = new DocumentEngine(page({ a: 'kept' }))
  const block = (id: string, type: string, parent: string, attrs = {}): Operation =>
    ({ kind: 'block.insert', record: { id, type, attrs }, parent, before: null })
  engine.execute([
    block('table', 'table', 'root', { columns: 3 }),
    block('row1', 'table-row', 'table'),
    block('row2', 'table-row', 'table'),
    block('left', 'table-cell', 'row1'),
    block('center', 'table-cell', 'row1', { rowSpan: 2 }),
    block('right', 'table-cell', 'row1'),
    block('lower-left', 'table-cell', 'row2'),
    block('lower-right', 'table-cell', 'row2'),
  ])
  const before = engine.exportSnapshot()
  const revision = engine.revision
  assert.throws(() => engine.execute([
    { kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: 'rejected' }] },
    { kind: 'block.setAttrs', id: 'lower-left', patch: { set: { colSpan: 2 } } },
  ]), /重叠/)
  assert.throws(() => engine.execute([{ kind: 'block.delete', id: 'row2' }]), /跨度超出边界/)
  assert.equal(engine.revision, revision)
  assert.deepEqual(engine.exportSnapshot(), before)

  const removal = engine.execute([{ kind: 'block.delete', id: 'table' }], { captureInverse: true })
  assert.equal(engine.getParent('lower-right'), undefined)
  engine.execute(removal.inverse!, { origin: 'history' })
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('观察阶段隔离异常和同步重入，WriteView 只提供真实局部变化', () => {
  const errors: unknown[] = []
  const engine = new DocumentEngine(page({ a: 'one', b: 'two' }), { onObserverError: (error) => {
    errors.push(error)
    throw new Error('error reporter')
  } })
  const calls: string[] = []
  let borrowed: WriteView | undefined
  engine.subscribe(() => {
    calls.push('notify')
    assert.equal(plain(engine, 'a'), 'one!')
    engine.execute([insert('nested')])
  })
  engine.subscribe((_commit, writes) => {
    borrowed = writes
    calls.push('invalidate')
    writes.forEachRecord(null, () => assert.fail('属性回到原值，没有记录写入'))
    writes.forEachChildren(() => assert.fail('没有顺序写入'))
    writes.forEachParent(() => assert.fail('没有父级写入'))
    const changes: unknown[] = []
    writes.forEachTextSlot((id, slot, before, after) => changes.push([id, slot, before?.plainText(), after?.plainText()]))
    assert.deepEqual(changes, [['a', 'body', 'one', 'one!']])
  }, { phase: 'invalidate' })
  engine.subscribe(() => calls.push('after-failure'))

  const original = engine.getBlock('b')
  const commit = engine.execute([
    { kind: 'block.setAttrs', id: 'b', patch: { set: { align: 'right' } } },
    { kind: 'block.setAttrs', id: 'b', patch: { unset: ['align'] } },
    { kind: 'text.delta', id: 'a', slot: 'body', delta: [{ retain: 3 }, { insert: '!' }] },
  ])
  assert.equal(commit.ops.length, 3)
  assert.equal(engine.getBlock('b'), original)
  assert.deepEqual(calls, ['invalidate', 'notify', 'after-failure'])
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof DocumentError)
  assert.equal(engine.revision, 1)
  assert.equal(engine.getBlock('nested'), undefined)
  assert.throws(() => borrowed?.forEachTextSlot(() => {}), /观察者调用期间/)
  assert.throws(() => engine.readonly(() => engine.execute([insert('readonly')])), /空闲/)
})

test('预备事务可以悄然校验和延迟发布，操作分组各自捕获逆操作', () => {
  const engine = new DocumentEngine(page({ a: 'a' }), { epoch: 'epoch-a' })
  const prep = engine.prepare([insert('b')], { expectedEpoch: 'epoch-a', expectedRevision: 0 })
  assert.equal(engine.getBlock('b'), undefined)
  assert.equal(engine.revision, 0)
  prep.publish()
  assert.equal(engine.getParent('b'), 'root')
  assert.throws(() => prep.publish(), /已经结束/)
  assert.throws(() => engine.prepare([insert('x')], { expectedEpoch: 'epoch-b' }), /基线/)
  const stale = engine.prepare([insert('stale')], { expectedRevision: 1 })
  engine.execute([insert('pending')])
  assert.throws(() => stale.publish(), /基线/)
  stale.dispose()
  const ops: readonly Operation[] = [
    { kind: 'block.delete', id: 'pending' },
    insert('replacement', 'root', null, 'canonical'),
    { kind: 'text.delta', id: 'replacement', slot: 'body', delta: [{ retain: 9 }, { insert: '!' }] },
  ]
  const result = engine.execute(ops, { inverseGroups: [2, 3] })
  assert.equal(plain(engine, 'replacement'), 'canonical!')
  engine.execute(result.inverseGroups![1], { origin: 'history' })
  assert.equal(plain(engine, 'replacement'), 'canonical')
  assert.deepEqual(engine.exportSnapshot().retiredIds, ['pending'])
  engine.dispose()
  assert.throws(() => engine.getBlock('a'), /不可读取/)
})

test('发布中途的可恢复故障回滚已经写入的值和索引', () => {
  const records = new Map([['first', 'before']])
  class FaultMap extends Map<string, string> {
    override set(key: string, value: string): this {
      if (value === 'fault') throw new Error('injected publish failure')
      return super.set(key, value)
    }
  }
  const index = new FaultMap([['last', 'before']])
  const recordWrites = new OverlayMap(records)
  const indexWrites = new OverlayMap(index)
  recordWrites.set('first', 'after')
  recordWrites.set('new', 'after')
  indexWrites.set('last', 'fault')
  assert.throws(() => publishWrites([...recordWrites.prepare(), ...indexWrites.prepare()]), /injected/)
  assert.deepEqual([...records], [['first', 'before']])
  assert.deepEqual([...index], [['last', 'before']])
})

test('读取事务基线时禁止重入写入和销毁，失败不消耗版本', () => {
  const engine = new DocumentEngine(page())
  for (const nested of [() => engine.execute([insert('other')]), () => engine.dispose()]) {
    assert.throws(() => engine.execute([insert('p')], {
      get expectedRevision() { nested(); return 0 },
    }), /空闲/)
    assert.equal(engine.revision, 0)
    assert.deepEqual(engine.getChildren('root'), [])
  }
  assert.equal(engine.execute([insert('p')]).localRevision, 1)
})

for (const brokenRollback of [false, true]) {
  test(`真实发布写后失败，${brokenRollback ? '回滚故障仍尝试所有键并关闭引擎' : '完整回滚后允许重试'}`, (t) => {
    const engine = new DocumentEngine(page({ p: 'abc' }))
    const backup = engine.exportSnapshot()
    const usage = engine.snapshotUsage
    const pending = engine.prepare([insert('q')])
    let observed = 0
    for (const phase of ['projection', 'invalidate', 'notify'] as const) {
      engine.subscribe(() => { observed++ }, { phase })
    }
    const failure = new Error('写后故障')
    const first = new Error('恢复 c 失败')
    const second = new Error('恢复 b 失败')
    const calls: string[] = []
    class FaultMap extends Map<string, number> {
      override set(key: string, value: number) {
        calls.push(key)
        if (brokenRollback && value === 1 && this.has(key) && key !== 'a') throw key === 'c' ? first : second
        super.set(key, value)
        if (value === 2 && key === 'c') throw failure
        return this
      }
    }
    // 在六个真实索引后追加两个受控批次，覆盖批次内与批次间的逆序恢复。
    const earlier = new FaultMap([['x', 0]])
    const later = new FaultMap([['a', 1], ['b', 1], ['c', 1]])
    const prepare = Overlay.prototype.prepare
    t.mock.method(Overlay.prototype, 'prepare', function(this: Overlay) {
      const x = new OverlayMap(earlier)
      const abc = new OverlayMap(later)
      x.set('x', 2)
      for (const key of later.keys()) abc.set(key, 2)
      return [...prepare.call(this), ...x.prepare(), ...abc.prepare()]
    }, { times: 1 })
    const ops: Operation[] = [{ kind: 'block.delete', id: 'p' }, insert('r', 'root', null, 'def')]
    const prepared = engine.prepare(ops)
    calls.length = 0
    assert.throws(() => prepared.publish(), (error) => {
      if (!brokenRollback) return error === failure
      assert.ok(error instanceof AggregateError)
      assert.equal(error.cause, failure)
      assert.deepEqual(error.errors, [failure, first, second])
      return true
    })
    assert.deepEqual(calls, ['x', 'a', 'b', 'c', 'c', 'b', 'a', 'x'])
    assert.equal(earlier.get('x'), 0)
    assert.equal(later.get('a'), 1)
    assert.equal(observed, 0)
    assert.equal(engine.revision, 0)
    assert.throws(() => prepared.publish(), /已经结束/)
    if (brokenRollback) {
      assert.throws(() => engine.exportSnapshot(), /不可读取/)
      assert.throws(() => engine.snapshotUsage, /不可读取/)
      assert.throws(() => engine.prepare(ops), /空闲/)
      assert.throws(() => pending.publish(), /空闲/)
      engine.dispose()
      const reopened = new DocumentEngine(backup)
      assert.equal(reopened.execute(ops).localRevision, 1)
      assert.equal(plain(reopened, 'r'), 'def')
    } else {
      assert.deepEqual(engine.exportSnapshot(), backup)
      assert.equal(engine.snapshotUsage, usage)
      assert.equal(engine.execute(ops).localRevision, 1)
      assert.equal(observed, 3)
      assert.deepEqual(engine.getChildren('root'), ['r'])
    }
  })
}

test('暂存索引返回最近一次写入值，反复增删和同值压缩只计算净变化', () => {
  const base = new Map([['a', 1], ['b', 2]])
  const overlay = new OverlayMap(base)
  for (const [id, next, previous, size] of [
    ['a', 3, 1, 2], ['a', undefined, 3, 1], ['a', undefined, undefined, 1],
    ['a', 1, undefined, 2], ['c', 0, undefined, 3], ['c', 4, 0, 3],
    ['c', undefined, 4, 2], ['b', 5, 2, 2],
  ] as const) {
    assert.equal(overlay.set(id, next), previous)
    assert.equal(overlay.size, size)
  }
  overlay.compact((before, after) => before % 3 === after % 3)
  assert.equal(overlay.size, 2)
  assert.equal(overlay.get('b'), 2)
  assert.deepEqual(overlay.prepare(), [])
})

test('同一事务先改后删和先插后删，按分组恢复临时状态并精确限制活跃块数', t => {
  const engine = new DocumentEngine(page({ a: '旧' }), { limits: { maxBlocks: 3, maxRetiredIds: 2 } })
  t.after(() => engine.dispose())
  const initial = engine.exportSnapshot()
  const commit = engine.execute([
    { kind: 'block.setAttrs', id: 'a', patch: { set: { align: 'right' } } },
    { kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: '新' }] },
    insert('temp', 'root', 'a', '临时'),
    { kind: 'block.delete', id: 'a' },
    { kind: 'block.delete', id: 'temp' },
  ], { inverseGroups: [3, 5] })
  assert.deepEqual(engine.getChildren('root'), [])
  assert.deepEqual(engine.exportSnapshot().retiredIds, ['a', 'temp'])
  engine.execute(commit.inverseGroups![1], { origin: 'history' })
  assert.deepEqual(engine.getChildren('root'), ['temp', 'a'])
  assert.equal(plain(engine, 'a'), '新旧')
  assert.equal(plain(engine, 'temp'), '临时')
  assert.equal(engine.getAttr('a', 'align'), 'right')
  assert.throws(() => engine.execute([insert('overflow')]), { code: 'limit' })
  engine.execute(commit.inverseGroups![0], { origin: 'history' })
  assert.deepEqual(engine.exportSnapshot(), { ...initial, retiredIds: ['temp'] })
  const reopened = new DocumentEngine(engine.exportSnapshot())
  t.after(() => reopened.dispose())
  assert.deepEqual(engine.snapshotUsage, reopened.snapshotUsage)
})

test('准备发布后同键改写和撤回不改变已经准备的批次', () => {
  const base = new Map([['a', 1], ['b', 2]])
  const changes = new OverlayMap(base)
  changes.set('a', 3)
  changes.set('b', undefined)
  changes.set('c', 4)
  const prepared = changes.prepare()
  changes.set('a', 5)
  changes.set('b', 2)
  changes.set('c', undefined)
  changes.set('d', 6)
  publishWrites(prepared)
  assert.deepEqual([...base], [['a', 3], ['c', 4]])
})

test('批量删除写后抛错时只回滚已尝试的键，并逆序恢复先前索引', () => {
  const calls: string[] = []
  class FaultMap extends Map<string, number> {
    override set(key: string, value: number) {
      calls.push(key)
      return super.set(key, value)
    }
    override delete(key: string) {
      calls.push(key)
      const deleted = super.delete(key)
      if (key === 'fault') throw new Error('写后故障')
      return deleted
    }
  }
  const first = new FaultMap([['a', 1]])
  const second = new FaultMap([['b', 2], ['fault', 3], ['untouched', 4]])
  const records = new OverlayMap(first)
  const index = new OverlayMap(second)
  records.set('a', 5)
  records.set('new', 6)
  index.set('b', 7)
  index.set('fault', undefined)
  index.set('untouched', 8)
  calls.length = 0
  assert.throws(() => publishWrites([...records.prepare(), ...index.prepare()]), /写后故障/)
  assert.deepEqual(calls, ['a', 'new', 'b', 'fault', 'fault', 'b', 'new', 'a'])
  assert.deepEqual([...first], [['a', 1]])
  assert.equal(second.get('b'), 2)
  assert.equal(second.get('fault'), 3)
  assert.equal(second.get('untouched'), 4)
})

test('普通文本修改不重新遍历宽父级，恢复原值时保留多 slot 缓冲区引用', () => {
  let traversed = 0
  const registry = new SchemaRegistry([
    { type: 'page', children: { allowed: ['paragraph'], validate: (children) => { traversed += children.length } } },
    { type: 'paragraph', slots: { body: {}, summary: {} } },
  ])
  const blocks = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`p${index}`, 'hello']))
  const engine = new DocumentEngine(page(blocks), { schema: registry })
  assert.equal(traversed, 2_000)
  traversed = 0
  const reference = engine.getText('p1000', 'body')
  const children = engine.getChildren('root')
  engine.execute([
    { kind: 'text.delta', id: 'p1000', slot: 'body', delta: [{ insert: 'x' }] },
    { kind: 'text.delta', id: 'p1000', slot: 'body', delta: [{ delete: 1 }] },
    { kind: 'text.delta', id: 'p1000', slot: 'summary', delta: [{ insert: 'summary' }] },
  ])
  assert.equal(traversed, 0)
  assert.equal(engine.getText('p1000', 'body'), reference)
  assert.equal(engine.getChildren('root'), children)
  assert.equal(engine.getText('p1000', 'summary')?.plainText(), 'summary')
})
