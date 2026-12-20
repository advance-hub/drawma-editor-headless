import assert from 'node:assert/strict'
import test from 'node:test'
import { DocumentEngine, DocumentSession } from '@drawma/editor-headless'
import { DocumentHistory } from '@drawma/editor-headless/history'

function engine() {
  return new DocumentEngine({
    schemaVersion: 1, documentId: 'local', rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} } },
    children: { root: ['p'] }, texts: { p: { body: [{ text: 'A' }] } },
  })
}

const insert = (text: string) => [{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: text }] }] as const

test('独立会话拒绝对未经映射的历史执行撤销，仍允许新一轮本地编辑', t => {
  const doc = engine()
  const session = DocumentSession.local(doc)
  t.after(() => { session.dispose(); doc.dispose() })
  assert.equal('collaborative' in DocumentSession, false)
  session.execute(insert('B'), { group: 'typing' })
  doc.execute(insert('C'), { origin: 'remote' })
  assert.equal(session.undo().kind, 'conflict')
  assert.equal(doc.getText('p', 'body')!.plainText(), 'CBA')
  session.execute(insert('D'), { group: 'typing' })
  assert.equal(session.undo().kind, 'applied')
  assert.equal(doc.getText('p', 'body')!.plainText(), 'CBA')
  assert.ok(session.discardHistoryConflict('undo'))
  assert.equal(session.undo().kind, 'empty')
  assert.equal(session.redo().kind, 'applied')
  assert.equal(doc.getText('p', 'body')!.plainText(), 'DCBA')
})

test('没有映射策略时，历史两端都不能跨外部修改重放', t => {
  const doc = engine()
  const history = new DocumentHistory(doc)
  t.after(() => { history.dispose(); doc.dispose() })
  history.execute(insert('B'))
  history.execute(insert('C'))
  assert.equal(history.undo().kind, 'applied')
  doc.execute(insert('D'), { origin: 'remote' })
  const version = doc.revision
  assert.equal(history.undo().kind, 'conflict')
  assert.equal(history.redo().kind, 'conflict')
  assert.equal(doc.revision, version)
  assert.equal(doc.getText('p', 'body')!.plainText(), 'DBA')
})

test('宿主可为两个历史栈分别映射安全修改，并拒绝无法处理的写入', t => {
  const doc = engine()
  let mappings = 0
  const history = new DocumentHistory(doc, {
    mapExternal(_reader, commit) {
      mappings++
      const safe = commit.ops.every(op => op.kind === 'block.setAttrs' && op.id === 'root')
      return change => safe ? change : '无法映射正文'
    },
  })
  t.after(() => { history.dispose(); doc.dispose() })
  history.execute(insert('B'))
  history.execute(insert('C'))
  assert.equal(history.undo().kind, 'applied')
  doc.execute([{ kind: 'block.setAttrs', id: 'root', patch: { set: { title: 'root' } } }], { origin: 'remote' })
  assert.equal(mappings, 2)
  assert.equal(history.undo().kind, 'applied')
  assert.equal(doc.getText('p', 'body')!.plainText(), 'A')
  assert.equal(history.redo().kind, 'applied')
  assert.equal(history.redo().kind, 'applied')
  assert.equal(doc.getAttr('root', 'title'), 'root')
  doc.execute(insert('D'), { origin: 'remote' })
  assert.deepEqual(history.undo(), { kind: 'conflict', reason: '无法映射正文' })
  assert.equal(doc.getText('p', 'body')!.plainText(), 'DCBA')
})
