import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const bold = [{ type: 'bold' }]

function mount(t: TestContext, paragraph = '北京', title = '标题') {
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'composition', rootId: 'page',
    blocks: { page: { type: 'page', attrs: {} }, p: { type: 'paragraph', attrs: {} }, h: { type: 'heading', attrs: { level: 2 } } },
    children: { page: ['p', 'h'] },
    texts: {
      p: { body: paragraph ? [{ text: paragraph, marks: bold }] : [] },
      h: { body: title ? [{ text: title }] : [] },
    },
  })
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  const options = {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: (error: unknown) => errors.push(error),
  }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => {
    editor.dispose()
    session.dispose()
    engine.dispose()
    window.close()
    assert.deepEqual(errors, [])
  })
  const slot = (id: string) => editor.getSlotElement(id)!
  const compose = (type: string, data = '') =>
    host.dispatchEvent(new window.CompositionEvent('composition' + type, { data, bubbles: true }))
  const input = (inputType: string, data: string | null = null) =>
    host.dispatchEvent(new window.InputEvent('beforeinput', { inputType, data, isComposing: true, bubbles: true }))
  const before = engine.exportSnapshot()
  function start(anchor: ReturnType<typeof point>, focus = anchor) {
    const selection = { anchor, focus }
    assert.ok(editor.setSelection(selection))
    compose('start', window.getSelection()!.toString())
    return selection
  }
  function history(selection: ReturnType<typeof start>) {
    const after = engine.exportSnapshot()
    const cursor = editor.selection
    assert.equal(engine.revision, 1)
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.deepEqual(editor.selection, selection)
    editor.applyHistory('redo')
    assert.deepEqual(engine.exportSnapshot(), after)
    assert.deepEqual(editor.selection, cursor)
  }
  return { engine, editor, options, before, slot, start, compose, input, history, window, host }
}

for (const first of ['beforeinput', 'input']) {
  for (const confirm of [true, false]) {
    test('移动键盘从 ' + first + ' 开始组字，' + (confirm ? '连续拼音按最终候选确认一次' : '取消后仍保留反选文字'), t => {
      const { engine, editor, window, host, slot, history, compose, input, before } = mount(t)
      const selection = { anchor: point('p', 2), focus: point('p', 1) }
      assert.ok(editor.setSelection(selection))
      const text = slot('p').querySelector('strong')!.firstChild as Text
      for (const data of confirm ? ['j', 'jing'] : ['j', 'jing', '']) {
        if (first === 'beforeinput') input('insertCompositionText', data)
        text.data = '北' + data
        window.getSelection()!.collapse(text, text.length)
        host.dispatchEvent(new window.InputEvent('input', { inputType: 'insertCompositionText', data,
          isComposing: true, bubbles: true }))
        assert.equal(engine.revision, 0)
      }
      compose('end', confirm ? '景' : '')
      assert.equal(slot('p').textContent, confirm ? '北景' : '北京')
      if (confirm) {
        assert.deepEqual(engine.getText('p', 'body')!.toRuns(), [{ text: '北景', marks: bold }])
        history(selection)
      } else {
        assert.deepEqual(engine.exportSnapshot(), before)
        assert.deepEqual(editor.selection, selection)
        assert.equal(engine.revision, 0)
      }
    })
  }
}

for (const confirm of [false, true]) {
  test('选区通知晚于首个原生候选，' + (confirm ? '确认可撤销' : '取消时仍修复原文'), t => {
    const { window, host, editor, engine, slot, before, compose } = mount(t, '北京的清晨')
    const old = point('h', 1)
    assert.ok(editor.setSelection({ anchor: old, focus: old }))
    const text = slot('p').querySelector('strong')!.firstChild as Text
    window.getSelection()!.setBaseAndExtent(text, 0, text, 2)
    for (const data of confirm ? ['hu'] : ['hu', '']) {
      text.data = data + '的清晨'
      window.getSelection()!.collapse(text, data.length)
      host.dispatchEvent(new window.InputEvent('input', { inputType: 'insertCompositionText',
        isComposing: true, data, bubbles: true }))
    }
    compose('end', confirm ? '湖畔' : '')
    if (confirm) {
      assert.equal(engine.getText('p', 'body')?.plainText(), '湖畔的清晨')
      assert.equal(editor.selection?.focus.offset, 2)
      editor.applyHistory('undo')
    } else assert.equal(engine.revision, 0)
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.equal(slot('p').textContent, '北京的清晨')
    assert.equal(slot('h').textContent, '标题')
  })
}

test('结束后无变化的迟到组字通知不会锁住下一次正常输入', t => {
  const { engine, window, host, start, compose } = mount(t)
  start(point('p', 1))
  compose('end', '京')
  host.dispatchEvent(new window.InputEvent('input', {
    inputType: 'insertCompositionText', isComposing: true, data: '京', bubbles: true,
  }))
  host.dispatchEvent(new window.InputEvent('beforeinput', {
    inputType: 'insertText', data: '市', bubbles: true, cancelable: true,
  }))
  assert.equal(engine.getText('p', 'body')?.plainText(), '北京市京')
  assert.equal(engine.revision, 2)
})

for (const [label, paragraph, title, anchor, focus, remaining, placeholder] of [
  ['反选部分正文', '一北京二', '标题', point('p', 3), point('p', 1), '一二', false],
  ['全选正文', '北京', '标题', point('p', 0), point('p', 2), '', true],
  ['空标题', '北京', '', point('h', 0), point('h', 0), '', true],
  ['末尾软换行', '北京\n', '标题', point('p', 3), point('p', 3), '北京\n', true],
  ['跨块到空标题', '北京', '', point('p', 1), point('h', 0), '', true],
] as const) {
  test('Chromium 清空候选并取消，恢复' + label + '和原选区且不增加历史', t => {
    const { engine, editor, before, slot, start, compose, input } = mount(t, paragraph, title)
    const selection = start(anchor, focus)
    const target = slot(focus.blockId)
    compose('update', 'tai')
    input('insertCompositionText', 'tai')
    target.textContent = 'tai'
    assert.equal(engine.revision, 0)
    compose('update')
    input('insertCompositionText', '')
    target.textContent = remaining
    if (placeholder) target.append(target.ownerDocument.createElement('br'))
    compose('end')
    assert.equal(engine.revision, 0)
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.equal(slot('p').textContent, paragraph)
    assert.equal(slot('h').textContent, title)
    assert.deepEqual(editor.selection, selection)
    assert.deepEqual(editor.drainCompositionConflicts(), [])
  })
}

for (const commit of [false, true]) {
  test('WebKit 删除整段候选并留下占位符，' + (commit ? '显式提交空值删除选区' : '取消后保留原文'), t => {
    const { engine, editor, before, slot, start, compose, input, history } = mount(t)
    const selection = start(point('p', 2), point('p', 0))
    compose('update', '台北')
    input('deleteCompositionText')
    slot('p').replaceChildren(slot('p').ownerDocument.createElement('br'))
    if (commit) input('insertFromComposition', '')
    compose('end')
    if (commit) {
      assert.equal(engine.getText('p', 'body')!.plainText(), '')
      history(selection)
    } else {
      assert.equal(engine.revision, 0)
      assert.deepEqual(engine.exportSnapshot(), before)
      assert.deepEqual(editor.selection, selection)
    }
  })
}

test('反向替换含相同前缀的中文，确认仅提交一次且撤销恢复原方向', t => {
  const { engine, editor, slot, start, compose, history } = mount(t, '一北京二')
  const selection = start(point('p', 3), point('p', 1))
  compose('update', 'bei')
  compose('update', '北站')
  slot('p').textContent = '一北站二'
  editor.applyHistory('undo')
  assert.equal(engine.revision, 0)
  compose('end', '北站')
  compose('end', '北站')
  assert.deepEqual(engine.getText('p', 'body')!.toRuns(), [{ text: '一北站二', marks: bold }])
  assert.deepEqual(editor.selection?.focus, point('p', 3))
  history(selection)
})

for (const deleting of [false, true]) {
  test('确认先于原生回写，' + (deleting ? '旧候选已删除' : '仍显示拼音') + '时保留最终选词', t => {
    const { engine, slot, start, compose, input, history } = mount(t, '去北京玩')
    const selection = start(point('p', 1), point('p', 3))
    compose('update', 'taibei')
    slot('p').textContent = '去taibei玩'
    if (deleting) {
      input('deleteCompositionText')
      slot('p').textContent = '去玩'
    }
    compose('end', '台北')
    assert.deepEqual(engine.getText('p', 'body')!.toRuns(), [{ text: '去台北玩', marks: bold }])
    assert.equal(slot('p').textContent, '去台北玩')
    history(selection)
  })
}

test('清空候选后切至只读，不记录占位符或删掉原选区的临时草稿', t => {
  const { engine, editor, before, slot, start, compose, options } = mount(t)
  start(point('p', 0), point('p', 2))
  compose('update', 'tai')
  compose('update')
  slot('p').replaceChildren(slot('p').ownerDocument.createElement('br'))
  editor.updateOptions({ ...options, readOnly: true })
  compose('end')
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.deepEqual(editor.drainCompositionConflicts(), [])
})

test('Android 重选已有词后改写光标前文字，撤销仍回到折叠光标', t => {
  const { engine, editor, slot, start, compose, history } = mount(t, '去北京玩')
  const selection = start(point('p', 3))
  compose('update', '北京')
  compose('end', '北京')
  assert.equal(engine.revision, 0)
  start(point('p', 3))
  compose('update', '南京')
  slot('p').textContent = '去南京玩'
  compose('end', '南京')
  assert.equal(engine.getText('p', 'body')!.plainText(), '去南京玩')
  assert.deepEqual(editor.selection?.focus, point('p', 3))
  history(selection)
})

for (const reverse of [false, true]) {
  test('跨段落与标题' + (reverse ? '反选' : '正选') + '，结束事件缺少数据时按焦点提取完整重复候选', t => {
    const { engine, editor, slot, start, compose, history } = mount(t, '去东边', '东站')
    const selection = reverse ? start(point('h', 0), point('p', 1)) : start(point('p', 1), point('h', 0))
    compose('update', '东北')
    slot(selection.focus.blockId).textContent = reverse ? '去东北东边' : '东北东站'
    compose('end')
    assert.deepEqual(engine.getChildren('page'), ['p'])
    assert.equal(engine.getText('p', 'body')!.plainText(), '去东北东站')
    assert.equal(slot('p').querySelector('strong')?.textContent, '去东北')
    assert.deepEqual(editor.selection?.focus, point('p', 3))
    history(selection)
  })
}

test('组字中切到只读，未投影的中文候选保留为草稿，迟到确认不写入', t => {
  const { engine, editor, before, start, compose, options } = mount(t)
  start(point('p', 2), point('p', 0))
  compose('update', '台北')
  editor.updateOptions({ ...options, readOnly: true })
  compose('end', '台北')
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.deepEqual(editor.drainCompositionConflicts().map(({ reason, draft }) => [reason, draft]), [['read-only', '台北']])
})

test('跨槽收到无法识别的原子占位符时，保留原文与未投影的候选草稿', t => {
  const { engine, editor, before, start, compose } = mount(t)
  start(point('p', 1), point('h', 1))
  compose('end', '新\ufffc')
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.deepEqual(editor.drainCompositionConflicts().map(({ reason, draft }) => [reason, draft]), [['invalid-input', '标新\ufffc题']])
})
