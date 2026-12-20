import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })

function mount(t: TestContext) {
  const { window } = new JSDOM('<main></main><aside>外部</aside>')
  const host = window.document.querySelector('main')!
  const paragraph = { type: 'paragraph', attrs: {} }
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'input-history', rootId: 'page',
    blocks: { page: { type: 'page', attrs: {} }, a: paragraph, b: paragraph, c: paragraph },
    children: { page: ['a', 'b', 'c'] },
    texts: { a: { body: [{ text: '早安' }] }, b: { body: [{ text: '湖畔' }] }, c: { body: [{ text: '傍晚' }] } },
  })
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  const options = { execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: (error: unknown) => errors.push(error) }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close(); assert.deepEqual(errors, []) })
  const read = (id = 'a') => engine.getText(id, 'body')?.plainText()
  const text = (id = 'a') => editor.getSlotElement(id)!.firstChild as Text
  const send = (inputType: string, data?: string, range?: StaticRange, phase: 'before' | 'native' | 'input' = 'before') => {
    const event = new window.InputEvent(phase === 'input' ? 'input' : 'beforeinput', {
      inputType, data, cancelable: phase === 'before', bubbles: true,
    })
    if (range) Object.defineProperty(event, 'getTargetRanges', { value: () => [range] })
    host.dispatchEvent(event)
    return event.defaultPrevented
  }
  const reverse = { anchor: point('c', 1), focus: point('a', 1) }
  const range = () => new window.StaticRange({
    startContainer: text(), startOffset: 1, endContainer: text('c'), endOffset: 1,
  })
  return { window, editor, engine, options, text, send, read, reverse, range, host }
}

test('自动更正的目标按文档顺序提供，撤销仍恢复跨三段的反选', t => {
  const { editor, engine, send, read, reverse, range } = mount(t)
  assert.ok(editor.setSelection(reverse))
  const before = engine.exportSnapshot()
  assert.ok(send('insertReplacementText', '上好', range()))
  assert.equal(read(), '早上好晚')
  const after = engine.exportSnapshot()
  assert.ok(send('historyUndo'))
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.deepEqual(editor.selection, reverse)
  assert.ok(send('historyRedo'))
  assert.deepEqual(engine.exportSnapshot(), after)
  assert.equal(editor.selection?.focus.offset, 3)
})

test('输入法更正邻近的词，撤销恢复更正前的光标而不选中目标词', t => {
  const { window, editor, text, send, read } = mount(t)
  const caret = { anchor: point('b', 2), focus: point('b', 2) }
  assert.ok(editor.setSelection(caret))
  assert.ok(send('insertReplacementText', '湖岸', new window.StaticRange({
    startContainer: text('b'), startOffset: 0, endContainer: text('b'), endOffset: 2,
  })))
  assert.equal(read('b'), '湖岸')
  assert.ok(send('historyUndo'))
  assert.equal(read('b'), '湖畔')
  assert.deepEqual(editor.selection, caret)
})

for (const type of ['insertText', 'insertReplacementText', 'insertParagraph', 'deleteContentBackward', 'deleteWordForward', '组字']) {
  test('原生选区已跨出编辑器，不消费上一个反选范围 ' + type, t => {
    const { editor, engine, window, host, send, text, reverse } = mount(t)
    assert.ok(editor.setSelection(reverse))
    const before = engine.exportSnapshot()
    window.getSelection()!.setBaseAndExtent(text('b'), 0, window.document.querySelector('aside')!.firstChild!, 1)
    if (type === '组字') {
      for (const event of ['compositionstart', 'compositionupdate', 'compositionend']) {
        host.dispatchEvent(new window.CompositionEvent(event, { data: '中', bubbles: true }))
      }
    } else assert.ok(send(type, '中'))
    assert.equal(engine.revision, 0)
    assert.deepEqual(engine.exportSnapshot(), before)
  })
}

test('自动更正目标落在编辑器外时不回退到当前反选范围', t => {
  const { editor, engine, window, send, reverse } = mount(t)
  assert.ok(editor.setSelection(reverse))
  const other = window.document.querySelector('aside')!.firstChild!
  assert.ok(send('insertReplacementText', '新', new window.StaticRange({
    startContainer: other, startOffset: 0, endContainer: other, endOffset: 2,
  })))
  assert.equal(engine.revision, 0)
})

test('系统临时移除原生选区时沿用有效光标，确认后仍可续写和撤销', t => {
  const { editor, read, window, send } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('a', 1) }))
  window.getSelection()!.removeAllRanges()
  assert.ok(send('insertText', '上'))
  assert.equal(read(), '早上安')
  assert.ok(send('historyUndo'))
  assert.equal(read(), '早安')
})

for (const phase of ['native', 'input'] as const) {
  test('移动键盘历史通知沿用编辑器撤销和重做，原生改写不产生新记录 ' + phase, t => {
    const { editor, engine, send, read, reverse, text } = mount(t)
    assert.ok(editor.setSelection(reverse))
    const before = engine.exportSnapshot()
    assert.ok(send('insertText', '晚'))
    assert.equal(read(), '早晚晚')
    const after = engine.exportSnapshot()
    if (phase === 'native') send('historyUndo', undefined, undefined, 'native')
    text().data = '浏览器暂存内容'
    send('historyUndo', undefined, undefined, 'input')
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.deepEqual(editor.selection, reverse)
    assert.equal(text().data, '早安')
    if (phase === 'native') send('historyRedo', undefined, undefined, 'native')
    send('historyRedo', undefined, undefined, 'input')
    assert.deepEqual(engine.exportSnapshot(), after)
    assert.equal(text().data, '早晚晚')
    assert.equal(engine.revision, 3)
  })
}

test('没有可撤销的命令时，系统历史不能把原生临时文字保存成新编辑', t => {
  const { editor, engine, text, send, read } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('a', 1) }))
  text().data = '旧内容'
  send('historyUndo', undefined, undefined, 'input')
  assert.equal(engine.revision, 0)
  assert.equal(text().data, read())
})

test('不可取消的撤销通知期间有新提交，不撤销后来的编辑', t => {
  const { editor, engine, send, read } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('a', 1) }))
  send('insertText', '上')
  send('historyUndo', undefined, undefined, 'native')
  engine.execute([{ kind: 'text.delta', id: 'b', slot: 'body', delta: [{ insert: '在' }] }], { origin: 'remote' })
  send('historyUndo', undefined, undefined, 'input')
  assert.equal(read(), '早上安')
  assert.equal(read('b'), '在湖畔')
  assert.equal(engine.revision, 2)
})

test('系统撤销前切至只读再恢复，迟到的 input 不能消费新权限或占用下次撤销', t => {
  const { editor, engine, options, send, read, text } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('a', 1) }))
  send('insertText', '上')
  send('historyUndo', undefined, undefined, 'native')
  editor.updateOptions({ ...options, readOnly: true })
  editor.updateOptions(options)
  text().data = '早安'
  send('historyUndo', undefined, undefined, 'input')
  assert.equal(text().data, '早上安')
  assert.equal(engine.revision, 1)
  assert.ok(send('historyUndo'))
  assert.equal(read(), '早安')
})

test('候选未确认时系统撤销不触碰正文历史，取消后可撤销上次输入', t => {
  const { editor, engine, host, window, send, read } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('a', 1) }))
  send('insertText', '上')
  host.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }))
  host.dispatchEvent(new window.CompositionEvent('compositionupdate', { bubbles: true, data: 'hao' }))
  send('historyUndo', undefined, undefined, 'native')
  send('historyUndo', undefined, undefined, 'input')
  assert.equal(engine.revision, 1)
  host.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '' }))
  assert.ok(send('historyUndo'))
  assert.equal(read(), '早安')
})
