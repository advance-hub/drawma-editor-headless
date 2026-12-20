import assert from 'node:assert/strict'
import test from 'node:test'
import { DocumentEngine, type DocumentSnapshot } from '../src/core/index.ts'
import { OrderedSequence, sequencePageSize, sequencePromotionSize, type SequenceLocation } from '../src/core/order.ts'

test('连续插入跨越分页阈值，宽列表仅重建命中页，保留旧视图与所有排名', () => {
  for (const size of [0, 11, sequencePromotionSize - 1, sequencePromotionSize, 4097]) {
    const original = Array.from({ length: size }, (_, i) => 'b' + i)
    for (const rank of new Set([0, Math.min(127, size), Math.min(128, size), size >>> 1, size])) {
      const positions = new Map<string, SequenceLocation>()
      let updates = 0
      const locate = (id: string, location: SequenceLocation | undefined) => {
        updates++
        positions.set(id, location!)
      }
      const sequence = OrderedSequence.from(original, locate)
      const view = sequence.toArray()
      const ids = Array.from({ length: 273 }, (_, i) => 'new' + i)
      const expected = original.slice()
      expected.splice(rank, 0, ...ids)
      updates = 0
      const next = sequence.insertMany(rank, ids, locate)
      ids[0] = '外部修改'
      assert.equal(sequence.toArray(), view)
      assert.deepEqual(view, original)
      assert.deepEqual(next.toArray(), expected)
      if (size >= sequencePromotionSize) assert.ok(updates <= sequencePageSize + ids.length)
      for (const [i, id] of expected.entries()) assert.equal(next.rank(id, positions.get(id)), i)
    }
  }
})

const insert = (id: string, before: string | null = null) => ({
  kind: 'block.insert', parent: 'root', before, record: { id, type: 'paragraph', attrs: {} }, initialText: [{ text: id }],
} as const)

function emptyPage(): DocumentEngine {
  return new DocumentEngine({ schemaVersion: 1, documentId: 'test', rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} } }, children: {}, texts: {} })
}

test('连续兄弟块与逐项提交的快照及预算相同，分组边界独立，后续操作能引用新锚点', () => {
  const engine = emptyPage()
  const reference = emptyPage()
  const ops = [
    insert('x'), insert('y'), insert('a', 'y'), insert('b', 'y'), insert('c', 'y'), insert('d', 'y'),
    insert('e', 'b'), insert('f', 'b'), { kind: 'text.delta', id: 'e', slot: 'body', delta: [{ insert: '!' }] },
    { kind: 'block.move', id: 'd', parent: 'root', before: 'a' },
  ] as const
  for (const op of ops) reference.execute([op])
  let notifications = 0
  engine.subscribe((_commit, writes) => writes.forEachChildren(() => notifications++))
  const prep = engine.prepare(ops, { inverseGroups: [4, 4, 6, ops.length], captureInverse: true })
  assert.equal(engine.getChildCount('root'), 0)
  const commit = prep.publish()
  assert.equal(notifications, 1)
  assert.deepEqual(commit.ops, ops)
  assert.deepEqual(engine.exportSnapshot(), reference.exportSnapshot())
  assert.deepEqual(engine.snapshotUsage, reference.snapshotUsage)
  assert.deepEqual(engine.getChildren('root'), ['x', 'd', 'a', 'e', 'f', 'b', 'c', 'y'])
  const groups = commit.inverseGroups!
  assert.deepEqual(groups[1], [])
  assert.deepEqual(groups[2], [{ kind: 'block.delete', id: 'd' }, { kind: 'block.delete', id: 'c' }])
  assert.deepEqual(commit.inverse, [...groups].reverse().flat())
  engine.execute(groups[3], { origin: 'history' })
  assert.deepEqual(engine.getChildren('root'), ['x', 'a', 'b', 'c', 'd', 'y'])
  engine.execute(groups[2], { origin: 'history' })
  assert.deepEqual(engine.getChildren('root'), ['x', 'a', 'b', 'y'])
  engine.execute(groups[0], { origin: 'history' })
  assert.equal(engine.getChildCount('root'), 0)
})

test('批内重复 ID、非法子类型、错误锚点和后续失败均不能发布局部结果', () => {
  const engine = emptyPage()
  engine.execute([insert('anchor')])
  const view = engine.getChildren('root')
  const before = engine.exportSnapshot()
  const usage = engine.snapshotUsage
  const batch = Array.from({ length: 1050 }, (_, i) => insert('id-' + i, 'anchor'))
  assert.throws(() => engine.execute([...batch, insert('id-0', 'anchor')]), /已使用/)
  assert.throws(() => engine.execute([...batch, { ...insert('bad', 'anchor'),
    record: { id: 'bad', type: 'list-item', attrs: {} } }]), /不允许子块/)
  assert.throws(() => engine.execute([insert('a', 'missing'), insert('a', 'missing')]), /锚点/)
  assert.throws(() => engine.execute([...batch, insert('bad', 'missing')]), /锚点/)
  assert.equal(engine.revision, 1)
  assert.equal(engine.getChildren('root'), view)
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.deepEqual(engine.snapshotUsage, usage)
  const commit = engine.execute(batch, { captureInverse: true })
  assert.equal(engine.getChildRank('root', 'anchor'), batch.length)
  assert.equal(engine.getChildAt('root', 1024), 'id-1024')
  const undo = engine.execute(commit.inverse!, { origin: 'history', captureInverse: true })
  assert.deepEqual(engine.getChildren('root'), view)
  engine.execute(undo.inverse!, { origin: 'history' })
  assert.equal(engine.getChildRank('root', 'id-1024'), 1024)
})

test('宽顺序页只更新局部定位信息，跨页区间与数组参考结果相同', () => {
  const ids = Array.from({ length: 8_192 }, (_, index) => `b${index}`)
  const locations = new Map<string, SequenceLocation>()
  let updates = 0
  const locate = (id: string, location: SequenceLocation | undefined) => {
    updates++
    if (location) locations.set(id, location)
    else locations.delete(id)
  }
  const original = OrderedSequence.from(ids, locate)
  const oldPointer = locations.get('b4096')
  updates = 0
  let sequence = original.insert(4_095, 'new', locate)
  const expected = ids.slice()
  expected.splice(4_095, 0, 'new')
  assert.ok(updates <= sequencePageSize + 1, `插入时更新 ${updates} 个定位条目`)
  assert.equal(sequence.rank('new', locations.get('new')), 4_095)
  assert.equal(sequence.rank('b4096', locations.get('b4096')), 4_097)
  assert.equal(original.rank('b4096', oldPointer), 4_096)
  assert.deepEqual([...sequence.iterate(4_093, 7)], expected.slice(4_093, 4_100))

  updates = 0
  sequence = sequence.move(127, 8_100, locate)
  expected.splice(8_100, 0, expected.splice(127, 1)[0])
  assert.ok(updates <= sequencePageSize * 2 + 2, `移动时更新 ${updates} 个定位条目`)
  assert.equal(sequence.at(8_100), 'b127')
  assert.equal(sequence.rank('b127', locations.get('b127')), 8_100)
  assert.deepEqual(sequence.toArray(), expected)
  assert.deepEqual(original.toArray(), ids)
  assert.ok(Object.isFrozen(sequence.toArray()))
})

test('列表增长时一次建立页定位，收缩后回到短数组并释放定位', () => {
  const expected = Array.from({ length: sequencePromotionSize - 1 }, (_, index) => `b${index}`)
  const locations = new Map<string, SequenceLocation>()
  const locate = (id: string, location: SequenceLocation | undefined) => {
    if (location) locations.set(id, location)
    else locations.delete(id)
  }
  let sequence = OrderedSequence.from(expected, locate)
  assert.equal(locations.size, 0)
  sequence = sequence.insert(127, 'promoted', locate)
  expected.splice(127, 0, 'promoted')
  assert.equal(locations.size, sequence.length)

  let seed = 977
  while (expected.length > 200) {
    seed = Math.imul(seed, 16_807) >>> 0
    const rank = seed % expected.length
    const [removed] = expected.splice(rank, 1)
    sequence = sequence.remove(rank, locate)
    assert.equal(sequence.rank(removed, locations.get(removed)), undefined)
    assert.equal(locations.has(removed), false)
    assert.equal(sequence.at(rank), expected[rank])
    const checkRank = (rank + 53) % expected.length
    assert.equal(sequence.rank(expected[checkRank], locations.get(expected[checkRank])), checkRank)
  }
  assert.equal(locations.size, 0)
  assert.deepEqual(sequence.toArray(), expected)
})

test('事务回滚和跨父移动原子更新宽列表的 rank、父级和只读子块顺序', () => {
  const left = Array.from({ length: sequencePromotionSize + 64 }, (_, index) => `left${index}`)
  const right = Array.from({ length: sequencePromotionSize + 64 }, (_, index) => `right${index}`)
  const snapshot: DocumentSnapshot = {
    schemaVersion: 1,
    documentId: 'wide',
    rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} },
      left: { type: 'list', attrs: {} },
      right: { type: 'list', attrs: {} },
      ...Object.fromEntries([...left, ...right].map((id) => [id, { type: 'list-item', attrs: {} }])),
    },
    children: { root: ['left', 'right'], left, right },
    texts: {},
  }
  const engine = new DocumentEngine(snapshot)
  const leftView = engine.getChildren('left')
  const rightView = engine.getChildren('right')
  const move = { kind: 'block.move', id: 'left127', parent: 'right', before: 'right128' } as const
  assert.throws(() => engine.execute([move, { ...move, before: 'left128' }]), /锚点/)
  assert.equal(engine.getChildren('left'), leftView)
  assert.equal(engine.getChildren('right'), rightView)
  assert.equal(engine.getChildRank('left', 'left127'), 127)
  assert.equal(engine.getChildRank('right', 'left127'), undefined)

  let notifications = 0
  engine.subscribe((_commit, writes) => writes.forEachChildren(() => notifications++))
  engine.execute([move, { kind: 'block.move', id: 'left127', parent: 'left', before: 'left128' }])
  assert.equal(engine.getChildren('left'), leftView)
  assert.equal(engine.getChildren('right'), rightView)
  assert.equal(notifications, 0)
  const commit = engine.execute([move], { captureInverse: true })
  assert.equal(notifications, 2)
  assert.equal(engine.getChildCount('left'), left.length - 1)
  assert.equal(engine.getChildRank('left', 'left127'), undefined)
  assert.equal(engine.getChildRank('right', 'left127'), 128)
  assert.equal(engine.getParent('left127'), 'right')
  assert.deepEqual([...engine.iterateChildren('right', 126, 5)], ['right126', 'right127', 'left127', 'right128', 'right129'])
  engine.execute(commit.inverse!, { origin: 'history' })
  assert.deepEqual(engine.getChildren('left'), leftView)
  assert.deepEqual(engine.getChildren('right'), rightView)
  assert.equal(engine.getChildAt('left', 127), 'left127')
  const reopened = new DocumentEngine(engine.exportSnapshot())
  assert.equal(reopened.getChildRank('left', 'left127'), 127)
})
