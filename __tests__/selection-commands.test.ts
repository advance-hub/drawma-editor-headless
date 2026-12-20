import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/editor-runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

function setup(t: TestContext, type = 'paragraph') {
  const { window } = new JSDOM('<main tabindex="0"></main><input>')
  const host = window.document.querySelector('main')!
  const field = window.document.querySelector('input')!
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'commands', rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} }, p: { type, attrs: {} } },
    children: { root: ['p'] }, texts: { p: { body: [{ text: '甲乙丙' }] } },
  })
  const session = DocumentSession.local(engine)
  const execute = session.execute.bind(session)
  const editor = createEditorRuntime(session.reader, host, { execute, undo: () => session.undo(), redo: () => session.redo() })
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  const point = (offset: number) => ({ blockId: 'p', slot: 'body', offset, assoc: 1 as const })
  const remote = () => engine.execute([{ kind: 'text.delta', id: 'p', slot: 'body', delta: [{ insert: '同步' }] }], { origin: 'remote' })
  const tab = (shiftKey = false) => {
    const event = new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    host.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
  }
  host.focus()
  editor.setSelection({ anchor: point(3), focus: point(1) })
  return { engine, editor, field, execute, remote, tab }
}

for (const change of ['撤权', '卸载', '切换写入端', '远端更新', '生成标识时更新']) {
  test('列表规划中' + change + '，拒绝使用旧位置写入', t => {
    const { engine, editor, execute, remote } = setup(t)
    let next = 0
    editor.updateOptions({
      execute,
      canMoveText: () => {
        if (change === '撤权') editor.updateOptions({ readOnly: true })
        if (change === '卸载') editor.dispose()
        if (change === '切换写入端') editor.updateOptions({ execute: () => assert.fail('不应切换写入端执行旧计划') })
        if (change === '远端更新') remote()
        return true
      },
      createBlockId: () => {
        if (!next && change === '生成标识时更新') remote()
        return 'new' + ++next
      },
    })
    assert.equal(editor.toggleList(true), false)
    assert.equal(engine.getBlock('p')?.type, 'paragraph')
    assert.equal(engine.getText('p', 'body')?.plainText(), change.endsWith('更新') ? '同步甲乙丙' : '甲乙丙')
    assert.equal(next, change === '生成标识时更新' ? 1 : 0)
  })
}

test('缩进提交回调收到远端更新后，不覆盖新选区或滚动', t => {
  const { engine, editor, field, execute, remote, tab } = setup(t, 'code')
  let mapped: typeof editor.selection
  let scrolls = 0
  editor.updateOptions({ execute: (operations, options) => {
    const commit = execute(operations, options)
    remote()
    field.focus()
    mapped = editor.selection
    editor.getSlotElement('p', 'body')!.scrollIntoView = () => { scrolls++ }
    return commit
  } })
  tab()
  assert.equal(engine.getText('p', 'body')?.plainText(), '同步  甲乙丙')
  assert.ok(mapped)
  assert.deepEqual(editor.selection, mapped)
  assert.equal(scrolls, 0)
  assert.equal(field.ownerDocument.activeElement, field)
})

test('无缩进时反向 Tab 不入历史，缩进、撤销、重做保留选区方向', t => {
  const { engine, editor, tab } = setup(t, 'code')
  const revision = engine.revision
  tab(true)
  assert.equal(engine.revision, revision)
  const offsets = () => [editor.selection?.anchor.offset, editor.selection?.focus.offset]
  tab()
  assert.deepEqual(offsets(), [5, 3])
  editor.applyHistory('undo')
  assert.deepEqual(offsets(), [3, 1])
  editor.applyHistory('redo')
  assert.deepEqual(offsets(), [5, 3])
})

test('反选切换有序列表和指定编号各一次撤销', t => {
  const { editor, engine } = setup(t)
  assert.ok(editor.toggleList(true))
  const list = engine.getParent(editor.selection!.focus.blockId)!
  assert.equal(engine.getBlock(list)?.type, 'list')
  assert.ok(editor.setListNumbering(9))
  assert.equal(engine.getBlock(list)?.attrs.start, 9)
  editor.applyHistory('undo')
  assert.equal(engine.getBlock(list)?.attrs.start, undefined)
  editor.applyHistory('undo')
  assert.equal(engine.getBlock('p')?.type, 'paragraph')
  assert.equal(editor.selection?.anchor.offset, 3)
  assert.equal(editor.selection?.focus.offset, 1)
})
