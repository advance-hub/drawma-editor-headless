import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const caret = (offset: number) => ({ anchor: point('a', offset), focus: point('a', offset) })
const paragraph = { type: 'paragraph', attrs: {} }

function mount(t: TestContext, text: string) {
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'mobile-delete', rootId: 'page',
    blocks: { page: { type: 'page', attrs: {} }, a: paragraph, b: paragraph, c: paragraph },
    children: { page: ['a', 'b', 'c'] },
    texts: {
      a: { body: [{ text }] }, b: { body: [{ text: '中间' }] },
      c: { body: [{ text: '结尾', marks: [{ type: 'bold' }] }] },
    },
  })
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  const editor = createEditorRuntime(session.reader, host, {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: error => errors.push(error),
  })
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  function input(inputType: string, target?: [string, number, string, number]) {
    const event = new window.InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
    if (target) {
      const [from, startOffset, to, endOffset] = target
      const range = new window.StaticRange({
        startContainer: editor.getSlotElement(from)!.firstChild!, startOffset,
        endContainer: editor.getSlotElement(to)!.firstChild!, endOffset,
      })
      Object.defineProperty(event, 'getTargetRanges', { value: () => [range] })
    }
    host.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
    assert.deepEqual(errors, [])
  }
  const before = engine.exportSnapshot()
  function history(selection: ReturnType<typeof caret>, cursor: number) {
    assert.equal(engine.revision, 1)
    const changed = engine.exportSnapshot()
    assert.deepEqual(editor.selection, caret(cursor))
    input('historyUndo')
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.deepEqual(editor.selection, selection)
    input('historyRedo')
    assert.deepEqual(engine.exportSnapshot(), changed)
    assert.deepEqual(editor.selection, caret(cursor))
  }
  const read = () => engine.getChildren('page').map(id => engine.getText(id, 'body')!.plainText())
  return { editor, engine, input, read, history }
}

for (const type of ['deleteContentBackward', 'deleteContentForward', 'deleteWordBackward', 'deleteWordForward']) {
  test(type + ' 无按键事件且光标在组合表情内部时删除完整字素', t => {
    const { editor, input, read, history } = mount(t, '前👩🏽‍💻后')
    const selection = caret(5)
    assert.ok(editor.setSelection(selection))
    input(type)
    assert.deepEqual(read(), ['前后', '中间', '结尾'])
    history(selection, 1)
  })
}

for (const type of ['deleteWordBackward', 'deleteHardLineBackward', 'deleteSoftLineBackward']) {
  test(type + ' 原生目标只包含组合音标时不能留下半个字素', t => {
    const { editor, input, read, history } = mount(t, '前e\u0301后')
    const selection = caret(3)
    assert.ok(editor.setSelection(selection))
    input(type, ['a', 2, 'a', 3])
    assert.deepEqual(read(), ['前后', '中间', '结尾'])
    history(selection, 1)
  })
}

for (const type of ['deleteWordForward', 'deleteHardLineForward']) {
  test(type + ' 忽略跨到下一段的原生范围，保留相邻段和折叠光标历史', t => {
    const { editor, input, read, history } = mount(t, '前abc')
    const selection = caret(1)
    assert.ok(editor.setSelection(selection))
    input(type, ['a', 1, 'b', 2])
    assert.deepEqual(read(), ['前', '中间', '结尾'])
    history(selection, 1)
  })
}

for (const type of ['deleteWordBackward', 'deleteHardLineBackward']) {
  test(type + ' 不接受光标前一位置留下的反方向范围', t => {
    const { editor, input, read, history } = mount(t, 'abc后')
    const selection = caret(3)
    assert.ok(editor.setSelection(selection))
    input(type, ['a', 3, 'a', 4])
    assert.deepEqual(read(), ['后', '中间', '结尾'])
    history(selection, 0)
  })
}

for (const type of ['deleteWordForward', 'deleteSoftLineForward', 'deleteEntireSoftLine']) {
  test(type + ' 保留浏览器提供的有效中文词界或折行位置', t => {
    const { editor, input, read, history } = mount(t, '甲乙丙丁')
    const selection = caret(type === 'deleteEntireSoftLine' ? 2 : 1)
    assert.ok(editor.setSelection(selection))
    input(type, ['a', 1, 'a', 3])
    assert.deepEqual(read(), ['甲丁', '中间', '结尾'])
    history(selection, 1)
  })
}

test('无视觉行信息时拒绝上一行留下的整行目标，不改内容和光标', t => {
  const { editor, engine, input, read } = mount(t, '第一行\n第二行')
  const selection = caret(6)
  assert.ok(editor.setSelection(selection))
  input('deleteEntireSoftLine', ['a', 0, 'a', 3])
  assert.deepEqual(read(), ['第一行\n第二行', '中间', '结尾'])
  assert.deepEqual(editor.selection, selection)
  assert.equal(engine.revision, 0)
})

test('无目标范围时从组合字素内部删到显式行尾，保留下一行和原始历史光标', t => {
  const { editor, input, read, history } = mount(t, '甲e\u0301乙\n丙')
  const selection = caret(2)
  assert.ok(editor.setSelection(selection))
  input('deleteHardLineForward')
  assert.deepEqual(read(), ['甲\n丙', '中间', '结尾'])
  history(selection, 1)
})

test('连续退格按字素删除汉字、带肤色的 ZWJ 表情和组合音标，撤销和重做保持分组', t => {
  const initial = '前e\u0301👩🏽‍💻汉'
  const { editor, input, read } = mount(t, initial)
  const selection = caret(initial.length)
  assert.ok(editor.setSelection(selection))
  for (const text of ['前e\u0301👩🏽‍💻', '前e\u0301', '前']) {
    input('deleteContentBackward')
    assert.equal(read()[0], text)
  }
  input('historyUndo')
  assert.equal(read()[0], initial)
  assert.deepEqual(editor.selection, selection)
  input('historyRedo')
  assert.equal(read()[0], '前')
  assert.deepEqual(editor.selection, caret(1))
})

for (const type of ['deleteContent', 'deleteWordForward', 'deleteHardLineBackward', 'deleteEntireSoftLine']) {
  test(type + ' 尊重跨段反选，单步撤销恢复方向，重做保留末段未选文字的样式', t => {
    const { editor, engine, input, read, history } = mount(t, '开头')
    const selection = { anchor: point('c', 1), focus: point('a', 1) }
    assert.ok(editor.setSelection(selection))
    input(type, ['b', 0, 'b', 1])
    assert.deepEqual(read(), ['开尾'])
    history(selection, 1)
    assert.deepEqual(engine.getText('a', 'body')?.toRuns(), [{ text: '开' }, { text: '尾', marks: [{ type: 'bold' }] }])
  })
}
