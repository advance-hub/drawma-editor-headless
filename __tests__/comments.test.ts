import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { AnnotationStore, CommentPlugin, type AnnotationState } from '../src/comments.ts'
import { DocumentEngine, type DocumentSnapshot } from '../src/core/index.ts'
import { createEditor, HistoryPlugin } from '../src/editor/index.ts'
import { DocumentSession } from '../src/session.ts'

const document: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'notes', rootId: 'root',
  blocks: { root: { type: 'page', attrs: {} }, a: { type: 'paragraph', attrs: {} }, b: { type: 'paragraph', attrs: {} } },
  children: { root: ['a', 'b'] },
  texts: { a: { body: [{ text: 'ABCDE' }] }, b: { body: [{ text: '🐈' }] } },
}
const range = (from: number, to: number, blockId = 'a') => ({ blockId, slot: 'body', from, to })
const initial = { id: 'thread', author: 'Ada', content: 'Check this', range: range(1, 4) }

async function open(t: TestContext, store = new AnnotationStore()) {
  const engine = new DocumentEngine(document)
  const session = DocumentSession.local(engine)
  const editor = await createEditor({ session, plugins: [HistoryPlugin(), CommentPlugin({ store })] })
  t.after(() => { editor.destroy(); session.dispose(); engine.dispose() })
  return { store, session, engine, editor, anchor: () => store.getState().threads[0].anchor }
}

test('本地评论的创建、回复、选中和解决独立于正文、修订号和文档撤销栈', async t => {
  const { store, editor } = await open(t)
  const start = editor.reader.exportSnapshot()
  const updates: AnnotationState[] = []
  const stop = store.subscribe(state => updates.push(state))
  const source = range(1, 4)
  const thread = store.create({ ...initial, range: source })
  source.from = 3
  assert.deepEqual(thread.anchor.segments, [range(1, 4)])
  store.reply(thread.id, { author: 'Lin', content: 'OK' })
  store.select(thread.id)
  store.select(thread.id)
  store.resolve(thread.id)
  store.resolve(thread.id)
  assert.equal(updates.length, 4)
  assert.equal(updates[0].threads[0].replies.length, 0)
  assert.deepEqual(updates[1].threads[0].replies, [{ author: 'Lin', content: 'OK' }])
  assert.equal(updates[2].selectedId, thread.id)
  assert.equal(updates[3].threads[0].status, 'resolved')
  assert.ok([updates[3], updates[3].threads, updates[3].threads[0], updates[3].threads[0].replies[0],
    thread.anchor, thread.anchor.segments, thread.anchor.segments[0]].every(Object.isFrozen))
  stop()
  store.select(undefined)
  assert.equal(store.getState().selectedId, undefined)
  assert.equal(updates.length, 4)
  assert.deepEqual(editor.reader.exportSnapshot(), start)
  assert.equal(editor.reader.revision, 0)
  assert.equal(editor.getState().canUndo, false)
})

test('评论拒绝空范围、跨越代理对边界、非法输入和重复标识，失败不发布状态', async t => {
  const { store } = await open(t)
  const empty = store.getState()
  for (const target of [range(1, 1), range(-1, 1), range(0, 6), range(0, 1, 'b'), range(0, 1, 'missing')]) {
    assert.throws(() => store.create({ ...initial, range: target }), /范围/)
  }
  assert.throws(() => store.create({ ...initial, content: ' ' }))
  assert.throws(() => store.create({ ...initial, author: '\uD800' }))
  assert.throws(() => store.reply('unknown', initial))
  assert.throws(() => store.select('unknown'))
  assert.equal(store.getState(), empty)
  store.create({ ...initial, range: range(0, 2, 'b') })
  const state = store.getState()
  assert.throws(() => store.create(initial), /标识已存在/)
  assert.equal(store.getState(), state)
})

test('只吸收范围内部的输入，分块和撤销后保持原字符的分段，移动文本可转移到另一块', async t => {
  const { store, session, editor, anchor } = await open(t)
  store.create(initial)
  const unaffected = store.getState()
  session.execute([{ kind: 'text.delta', id: 'b', slot: 'body', delta: [{ insert: 'Z' }] }])
  assert.equal(store.getState(), unaffected)
  session.execute([{ kind: 'text.delta', id: 'a', slot: 'body',
    delta: [{ retain: 1 }, { insert: '<' }, { retain: 2 }, { insert: '+' }, { retain: 1 }, { insert: '>' }] }])
  assert.deepEqual(anchor().segments, [range(2, 6)])
  session.execute([{ kind: 'block.split', id: 'a', slot: 'body', offset: 4, newId: 'right' }])
  assert.deepEqual(anchor().segments, [range(2, 4), range(0, 2, 'right')])
  editor.commands.undo()
  assert.deepEqual(anchor().segments, [range(2, 6)])
  store.create({ ...initial, id: 'destination', range: range(1, 3, 'b') })
  session.execute([{ kind: 'text.move', source: range(2, 6), destination: { blockId: 'b', slot: 'body', offset: 1 } }])
  assert.deepEqual(anchor().segments, [range(1, 5, 'b')])
  assert.deepEqual(store.getState().threads[1].anchor.segments, [range(5, 7, 'b')])
})

test('部分删除保留存活范围，整段替换、删块时脱离且撤销不将旧评论挂到新正文', async t => {
  const { store, session, editor, anchor } = await open(t)
  store.create(initial)
  session.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ delete: 2 }] }])
  assert.deepEqual(anchor().segments, [range(0, 2)])
  session.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ delete: 2 }, { insert: 'NEW' }] }])
  assert.deepEqual(anchor(), { status: 'detached', reason: 'deleted', segments: [] })
  editor.commands.undo()
  assert.equal(anchor().status, 'detached')
  store.create({ ...initial, id: 'another', range: range(0, 2, 'b') })
  session.execute([{ kind: 'block.delete', id: 'b' }])
  assert.equal(store.getState().threads[1].anchor.status, 'detached')
  assert.equal(store.getState().threads[1].content, initial.content)
})

test('同一评论库不能跨编辑器并用或串到新实例，重连同一会话但缺失修订时显式脱离', async t => {
  const { store, editor, session, engine, anchor } = await open(t)
  const plugins = [CommentPlugin({ store })]
  store.create(initial)
  await assert.rejects(createEditor({ session, plugins }), /已绑定/)
  editor.destroy()
  assert.throws(() => store.resolve(initial.id), /未连接/)
  await assert.rejects(createEditor({ document, plugins }), /其他文档实例/)
  const resumed = await createEditor({ session, plugins })
  assert.deepEqual(anchor().segments, [initial.range])
  resumed.destroy()
  engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: 'gap' }] }], { origin: 'remote' })
  const reopened = await createEditor({ session, plugins })
  reopened.destroy()
  assert.deepEqual(anchor(), { status: 'detached', reason: 'unresolvable', segments: [] })
})

test('评论订阅者异常不影响其他订阅，通知期间的正文提交会继续刷新锚点', async t => {
  const errors: unknown[] = []
  const { store, session, anchor } = await open(t, new AnnotationStore({ onError: error => errors.push(error) }))
  const failure = new Error('observer')
  const states: AnnotationState[] = []
  store.subscribe(() => { throw failure })
  store.subscribe(state => {
    states.push(state)
    if (states.length === 1) session.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: '!' }] }])
  })
  store.create(initial)
  assert.deepEqual(errors, [failure, failure])
  assert.deepEqual(states.map(state => state.threads[0].anchor.segments), [[range(1, 4)], [range(2, 5)]])
  assert.deepEqual(anchor().segments, [range(2, 5)])
})
