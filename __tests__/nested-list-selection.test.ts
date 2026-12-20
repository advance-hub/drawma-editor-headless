import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '../src/index.ts'
import { SchemaRegistry } from '../src/core/index.ts'
import { replaceSelection } from '../src/browser/editing.ts'

const list = { type: 'list', attrs: { ordered: false } }
const item = { type: 'list-item', attrs: {} }
const text = (value: string) => ({ body: [{ text: value }] })
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const source: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'nested', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} }, root: list, a: item, sub: list, b: item,
    inner: list, c: item, last: list, d: item, after: item,
  },
  children: { page: ['root'], root: ['a', 'after'], a: ['sub'], sub: ['b'], b: ['inner'], inner: ['c'], c: ['last'], last: ['d'] },
  texts: { a: text('甲甲'), b: text('乙乙'), c: text('丙丙'), d: text('丁丁'), after: text('保留') },
}

function setup(t: TestContext, doc = source, schema?: SchemaRegistry) {
  const engine = new DocumentEngine(doc, { schema })
  const session = DocumentSession.local(engine)
  t.after(() => { session.dispose(); engine.dispose() })
  function replace(anchor: ReturnType<typeof point>, focus: ReturnType<typeof point>, value?: string) {
    const before = { anchor, focus }
    const edit = replaceSelection(session.reader, before, value ? [[{ text: value }]] : [], () => assert.fail('无需创建新块'))
    session.execute(edit.operations, { selectionBefore: before, selectionAfter: { anchor: edit.cursor, focus: edit.cursor } })
    return edit
  }
  const read = (id: string) => engine.getText(id, 'body')?.plainText()
  return { engine, session, replace, read }
}

for (const reverse of [true, false]) {
  test((reverse ? '反向' : '正向') + '跨四级全选删除仅保留首项输入位置，单步撤销恢复方向与完整子树', t => {
    const { engine, session, replace, read } = setup(t)
    const before = engine.exportSnapshot()
    const [anchor, focus] = reverse ? [point('d', 2), point('a')] : [point('a'), point('d', 2)]
    const edit = replace(anchor, focus)
    assert.deepEqual(engine.getChildren('a'), [])
    assert.deepEqual(engine.getChildren('root'), ['a', 'after'])
    assert.equal(read('a'), '')
    assert.equal(read('after'), '保留')
    assert.deepEqual(edit.cursor, point('a'))
    assert.deepEqual(edit.operations.map(op => op.kind), ['text.delta', 'block.delete'])
    const undo = session.undo()
    assert.equal(undo.kind, 'applied')
    assert.deepEqual(undo.selection, { anchor, focus })
    assert.deepEqual(engine.exportSnapshot(), before)
    const redo = session.redo()
    assert.equal(redo.kind, 'applied')
    assert.deepEqual(redo.selection, { anchor: point('a'), focus: point('a') })
    assert.equal(engine.getBlock('sub'), undefined)
    replace(point('a'), point('a'), '继续')
    assert.equal(read('a'), '继续')
  })
}

test('跨级替换保留首尾未选文字和末端层级，不残留中间父项正文', t => {
  const { engine, replace, read } = setup(t)
  const { cursor } = replace(point('a', 1), point('d', 1), '新')
  assert.deepEqual(['a', 'b', 'c', 'd', 'after'].map(read), ['甲新', '', '', '丁', '保留'])
  assert.deepEqual(engine.getChildren('last'), ['d'])
  assert.deepEqual(cursor, point('a', 2))
})

test('删至末项结束时保留其后未选中的同级项和下级', t => {
  const { engine, replace, read } = setup(t, {
    ...source, blocks: { ...source.blocks, keep: item, next: list, leaf: item },
    children: { ...source.children, last: ['d', 'keep'], keep: ['next'], next: ['leaf'] },
    texts: { ...source.texts, keep: text('后项'), leaf: text('子项') },
  })
  replace(point('d', 2), point('a', 1))
  assert.deepEqual(engine.getChildren('last'), ['keep'])
  assert.deepEqual(['a', 'b', 'c', 'keep', 'leaf'].map(read), ['甲', '', '', '后项', '子项'])
})

test('末项文字选满但未选子列表时保留子树，子项起点不删除正文', t => {
  const { engine, replace, read, session } = setup(t)
  replace(point('a'), point('c', 2))
  assert.deepEqual(['a', 'b', 'c', 'd'].map(read), ['', '', '', '丁丁'])
  assert.deepEqual(engine.getChildren('c'), ['last'])
  session.undo()
  replace(point('a'), point('c'))
  assert.deepEqual(['a', 'b', 'c', 'd'].map(read), ['', '', '丙丙', '丁丁'])
})

test('自定义列表项的正文之后仍有未选槽时，保留末项和附注', t => {
  const schema = new SchemaRegistry([
    { type: 'page', children: { allowed: ['list'] } },
    { type: 'list', children: { allowed: ['list-item'] } },
    { type: 'list-item', slots: { body: {}, note: {} }, children: { allowed: ['list'] } },
  ])
  const { engine, replace, read } = setup(t, {
    ...source, texts: { ...source.texts, d: { ...text('丁丁'), note: [{ text: '附注' }] } },
  }, schema)
  replace(point('a'), point('d', 2))
  assert.equal(engine.getText('d', 'note')?.plainText(), '附注')
  assert.deepEqual(['a', 'b', 'c', 'd'].map(read), ['', '', '', ''])
})

test('跨分支删除包含起点下的子列表，公共父项、终点后缀和未选子树保留', t => {
  const { engine, replace, read } = setup(t, {
    ...source, blocks: { ...source.blocks, other: item, right: list, end: item, tail: item },
    children: { ...source.children, sub: ['b', 'other'], other: ['right'], right: ['end', 'tail'] },
    texts: { ...source.texts, other: text('中间'), end: text('末尾'), tail: text('未选') },
  })
  replace(point('end', 1), point('b', 1))
  assert.deepEqual(engine.getChildren('b'), [])
  assert.deepEqual(['a', 'b', 'other', 'end', 'tail'].map(read), ['甲甲', '乙', '', '尾', '未选'])
  assert.deepEqual(engine.getChildren('right'), ['end', 'tail'])
})
