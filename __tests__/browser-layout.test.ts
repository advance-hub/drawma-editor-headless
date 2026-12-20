import assert from 'node:assert/strict'
import test from 'node:test'
import { LayoutIndex } from '../src/browser/layout-index.ts'

test('布局用高度前缀定位可见范围，测量与删除后恢复滚动锚点', () => {
  const index = new LayoutIndex([30, 40, 50, 40].map((height, rank) => ({ id: String(rank), estimatedHeight: height })))
  assert.equal(index.totalHeight, 160)
  assert.deepEqual(index.range(29, 70).map((entry) => [entry.id, entry.top]), [['0', 0], ['1', 30]])
  const anchor = index.captureAnchor(80)!
  assert.deepEqual(anchor, { id: '2', offsetInsideBlock: 10, viewportY: 0, layoutEpoch: 0, fallbackRank: 2 })
  assert.equal(index.measure('1', 60), true)
  assert.equal(index.position('2')?.top, 90)
  assert.equal(index.restoreAnchor(anchor), 100)
  assert.equal(index.position('1')?.measured, true)

  const epoch = index.invalidateMeasurements()
  assert.equal(index.position('1')?.height, 60)
  assert.equal(index.position('1')?.measured, false)
  assert.equal(index.measure('1', 10, epoch - 1), false)
  index.remove('2')
  assert.equal(index.restoreAnchor(anchor), 100)
  assert.equal(index.atOffset(index.totalHeight), undefined)
  assert.deepEqual(index.range(-10, 0), [])
})

test('布局索引与数组模型在混合测量、插入、移动、删除中保持一致', () => {
  const index = new LayoutIndex()
  const rows: Array<{ id: string; height: number }> = []
  let seed = 851631
  const rand = (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % bound
  }
  for (let i = 0; i < 2_000; i++) {
    const action = rows.length === 0 ? 0 : rand(8)
    if (action < 3) {
      const id = `b${i}`
      const height = 1 + rand(100)
      const before = rand(rows.length + 1)
      index.insertBefore({ id, estimatedHeight: height }, rows[before]?.id ?? null)
      rows.splice(before, 0, { id, height })
    } else if (action < 5) {
      const from = rand(rows.length)
      const [row] = rows.splice(from, 1)
      const before = rand(rows.length + 1)
      index.moveBefore(row.id, rows[before]?.id ?? null)
      rows.splice(before, 0, row)
    } else if (action === 5) {
      const [row] = rows.splice(rand(rows.length), 1)
      assert.equal(index.remove(row.id), true)
    } else {
      const row = rows[rand(rows.length)]
      row.height = 1 + rand(100)
      index.measure(row.id, row.height)
    }
    let top = 0
    const expected = rows.map(({ id, height }, rank) => {
      const value = [id, rank, top, height]
      top += height
      return value
    })
    assert.equal(index.totalHeight, top)
    assert.equal(index.size, rows.length)
    assert.deepEqual(index.range(0, top).map(({ id, rank, top, height }) => [id, rank, top, height]), expected)
    const rank = rand(rows.length)
    const match = rows[rank]
    if (match) {
      const position = index.position(match.id)!
      assert.deepEqual(index.at(rank), position)
      assert.deepEqual(index.atOffset(position.top), position)
    }
  }
})
