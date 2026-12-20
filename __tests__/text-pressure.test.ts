import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DocumentEngine, DocumentError, TextBuffer, type DocumentSnapshot } from '../src/core/index.ts'

const page: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'long-text', rootId: 'root',
  blocks: { root: { type: 'page', attrs: {} }, block: { type: 'paragraph', attrs: {} } },
  children: { root: ['block'] },
  texts: {},
}

test('逆向读取与正向前缀逐片一致，覆盖短段、代理对、原子和树的左右分支', () => {
  const atom = { atomId: 'icon', atomType: 'emoji', attrs: { label: '🐟' } }
  for (const count of [0, 1, 32, 2048, 4101]) {
    const runs = Array.from({ length: count }, (_, i) => i === 31 ? atom :
      { text: '甲😺乙', marks: [{ type: i % 2 ? 'bold' : 'italic' }] })
    const buffer = TextBuffer.fromRuns(runs)
    if (count) assert.throws(() => [...buffer.iterateRunsBefore(2)], /代理对/)
    for (const to of new Set([0, 1, 3, 4, 123, 124, 125, 126, 4097, 8193, buffer.length - 1, buffer.length])) {
      if (to < 0 || to > buffer.length) continue
      assert.deepEqual([...buffer.iterateRunsBefore(to)], [...buffer.iterateRuns(0, to)].reverse())
    }
  }
})

test('百万字符槽的局部替换复用远处片段，交换格式仍合并相邻同格式文本', () => {
  const original = 'x'.repeat(1_000_000)
  const before = TextBuffer.fromRuns([{ text: original }])
  const chunks = [...before.iterateRuns()]
  const offset = 503_111
  const after = before.apply([{ retain: offset }, { delete: 1 }, { insert: 'y' }])
  const afterChunks = [...after.iterateRuns()]

  assert.ok(chunks.length > 100)
  assert.ok(chunks.every((chunk) => 'text' in chunk && chunk.text.length <= 4_096))
  assert.equal(afterChunks[0], chunks[0])
  assert.equal(afterChunks.at(-1), chunks.at(-1))
  assert.deepEqual(after.slice(offset - 1, offset + 2), [{ text: 'xyx' }])
  assert.deepEqual(after.toRuns(), [{ text: original.slice(0, offset) + 'y' + original.slice(offset + 1) }])
  assert.deepEqual(before.toRuns(), [{ text: original }])

  const noOp = before.apply([{ retain: offset }, { delete: 1 }, { insert: 'x' }])
  assert.equal(noOp, before)
})

test('分块与分割保留代理对、内联原子和富文本语义', () => {
  const marks = [{ type: 'bold' }]
  const text = 'a'.repeat(4_095) + '😀' + 'z'.repeat(4_107)
  const atom = { atomId: 'star', atomType: 'emoji', attrs: { label: '⭐' } }
  const before = TextBuffer.fromRuns([{ text, marks }, atom, { text: 'suffix', marks }])

  assert.equal(before.length, text.length + 1 + 'suffix'.length)
  assert.ok([...before.iterateRuns()].every((item) => !('text' in item) || item.text.isWellFormed()))
  assert.throws(() => before.assertBoundary(4_096), DocumentError)
  assert.deepEqual(before.slice(4_095, 4_097), [{ text: '😀', marks }])
  assert.deepEqual(before.slice(text.length, text.length + 1), [atom])
  assert.deepEqual(before.toRuns(), [{ text, marks }, atom, { text: 'suffix', marks }])

  const [left, right] = before.split(4_097)
  assert.equal(left.length, 4_097)
  assert.equal(right.length, before.length - 4_097)
  assert.ok(left.concat(right).equals(before))
  assert.throws(() => before.split(4_096), DocumentError)
})

test('大量反复中段操作限制相邻块碎片并保持单 Run 交换格式', () => {
  const length = 80_000
  let text = 'm'.repeat(length)
  let buffer = TextBuffer.fromRuns([{ text }])
  for (let round = 0; round < 400; round++) {
    const offset = (round * 13_823) % length
    const insert = round % 2 ? 'm' : 'q'
    text = text.slice(0, offset) + insert + text.slice(offset + 1)
    const prefix = offset === 0 ? [] : [{ retain: offset }]
    buffer = buffer.apply([...prefix, { delete: 1 }, { insert }])
  }
  assert.equal(buffer.length, length)
  assert.deepEqual(buffer.toRuns(), [{ text }])
  const lengths = [...buffer.iterateRuns()].map(run => {
    assert.ok('text' in run)
    return run.text.length
  })
  assert.ok(lengths.length < 2 + 2 * Math.ceil(length / 4_096))
  assert.ok(lengths.every((length, index) => index === 0 || lengths[index - 1]! + length > 4_096))
})

test('默认 Schema 校验无需合并全文，跨块片段格式及逆操作保持紧凑', (t) => {
  const text = 'a'.repeat(18_000)
  const engine = new DocumentEngine({ ...page, texts: { block: { body: [{ text }] } } })
  const toRuns = t.mock.method(TextBuffer.prototype, 'toRuns')
  const commit = engine.execute([{
    kind: 'text.delta', id: 'block', slot: 'body', delta: [{ retain: 1_000 }, { retain: 12_000, attributes: { bold: true } }],
  }], { captureInverse: true })
  assert.equal(toRuns.mock.callCount(), 0)
  assert.deepEqual(commit.inverse, [{
    kind: 'text.delta', id: 'block', slot: 'body', delta: [{ retain: 1_000 }, { retain: 12_000, attributes: { bold: null } }],
  }])
  assert.deepEqual(engine.getText('block', 'body')?.slice(4_090, 4_102), [{ text: 'a'.repeat(12), marks: [{ type: 'bold' }] }])
  engine.execute(commit.inverse!, { origin: 'history' })
  assert.deepEqual(engine.getText('block', 'body')?.toRuns(), [{ text }])
})

test('跨片段重复原子和混合区间的非法链接仍拒绝事务', () => {
  const atom = { atomId: 'same', atomType: 'emoji', attrs: {} }
  const engine = new DocumentEngine({ ...page, texts: { block: { body: [{ text: 'x'.repeat(9_000) }, atom] } } })
  const previous = engine.getText('block', 'body')
  assert.throws(() => engine.execute([{
    kind: 'text.delta', id: 'block', slot: 'body', delta: [{ insert: atom }],
  }]), /重复内联原子/u)
  assert.throws(() => engine.execute([{
    kind: 'text.delta', id: 'block', slot: 'body',
    delta: [{ retain: 5_000 }, { retain: 1, attributes: { link: { href: 'javascript:alert(1)' } } }],
  }]), /安全的 href/u)
  assert.equal(engine.getText('block', 'body'), previous)
})
