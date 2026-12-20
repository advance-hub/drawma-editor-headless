import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '../src/index.ts'
import { clipboardMime } from '../src/browser/clipboard.ts'
import { createEditorRuntime, type BrowserRuntimeOptions } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const matrix = { 'text/plain': '1\t2\n3\t4' }
const original = 'abcdefghi'.split('')
type Formats = Record<string, string>

function mount(t: TestContext, options: BrowserRuntimeOptions = {}, merged = false) {
  const { window } = new JSDOM('<main></main><aside>outside</aside>')
  const host = window.document.querySelector('main')!
  const cells = original.filter(id => !merged || id !== 'b')
  const doc: DocumentSnapshot = {
    schemaVersion: 1, documentId: 'grid', rootId: 'root',
    blocks: {
      root: { type: 'page', attrs: {} }, table: { type: 'table', attrs: { columns: 3 } },
      ...Object.fromEntries(['R', 'S', 'T'].map(id => [id, { type: 'table-row', attrs: {} }])),
      ...Object.fromEntries(cells.map(id => [id, { type: 'table-cell', attrs: merged && id === 'a' ? { colSpan: 2 } : {} }])),
      tail: { type: 'paragraph', attrs: {} },
    },
    children: { root: ['table', 'tail'], table: ['R', 'S', 'T'], R: merged ? ['a', 'c'] : ['a', 'b', 'c'],
      S: ['d', 'e', 'f'], T: ['g', 'h', 'i'] },
    texts: Object.fromEntries(cells.map(id => [id, { body: [{ text: id }] }])),
  }
  const engine = new DocumentEngine(doc)
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  let next = 0
  const editor = createEditorRuntime(session.reader, host, {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    createBlockId: () => 'new' + ++next, onError: error => errors.push(error), ...options,
  })
  t.after(() => {
    editor.dispose()
    session.dispose()
    engine.dispose()
    window.close()
  })
  function dispatch(type: 'copy' | 'cut' | 'paste' | 'beforeinput', values: Formats = {}, write?: (mime: string, value: string) => void) {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    const data = { getData: (key: string) => values[key] ?? '',
      setData: write ?? ((key: string, value: string) => { values[key] = value }) }
    if (type === 'beforeinput') Object.assign(event, { inputType: 'insertFromPaste', dataTransfer: data })
    else Object.assign(event, { clipboardData: data })
    host.dispatchEvent(event)
    return values
  }
  function move(outside = false) {
    const slot = outside ? window.document.querySelector('aside')! : editor.getSlotElement('i')!
    window.getSelection()!.collapse(slot.firstChild!, 1)
  }
  function select() { assert.ok(editor.selectTableRectangle('e', 'a')) }
  const read = () => cells.map(id => engine.getText(id, 'body')!.plainText())
  return { engine, editor, errors, dispatch, move, select, read, window, host }
}

test('仅收到 deleteByCut 不能自行清除未写入剪贴板的普通矩形', t => {
  const { engine, read, select, window, host } = mount(t)
  select()
  const input = new window.InputEvent('beforeinput', { inputType: 'deleteByCut', cancelable: true, bubbles: true })
  host.dispatchEvent(input)
  assert.equal(engine.revision, 0)
  assert.deepEqual(read(), original)
  assert.ok(input.defaultPrevented)
})

for (const explicit of [true, false]) {
  test((explicit ? '显式选行' : '原生跨格') + '普通格仅复制时通知宿主，剪切不重复触发复制副作用', t => {
    const seen: string[] = []
    const { engine, editor, read, dispatch, errors } = mount(t, { clipboardTransfer: {
      block: () => undefined, prepare() {},
      copy(data, contents) {
        seen.push(data.getData('text/plain'))
        assert.equal(contents.text, 'a\tb\tc')
      },
    } })
    editor.setSelection({ anchor: point('c', 1), focus: point('a') })
    if (explicit) assert.ok(editor.selectTableRange('row', true))
    dispatch('copy')
    assert.deepEqual(seen, ['a\tb\tc'])
    dispatch('cut')
    assert.deepEqual(seen, ['a\tb\tc'])
    assert.deepEqual(errors, [])
    assert.equal(engine.revision, 1)
    assert.deepEqual(read(), ['', '', '', 'd', 'e', 'f', 'g', 'h', 'i'])
  })
}

for (const event of ['paste', 'beforeinput'] as const) {
  test(event + ' 遇到尚未通知的原生选区移动，不能覆盖旧框选区域', t => {
    const { engine, read, move, select, dispatch } = mount(t)
    for (const outside of [false, true]) {
      select()
      move(outside)
      dispatch(event, matrix)
      assert.deepEqual(read(), original)
      assert.equal(engine.revision, 0)
    }
  })
}

for (const moved of [true, false]) {
  test('剪切写入时' + (moved ? '选区变化' : '剪贴板未保留任何内容') + '不清空原格', t => {
    const { engine, read, move, select, dispatch, errors } = mount(t)
    select()
    const copy: Formats = {}
    dispatch('cut', copy, (key, value) => {
      if (moved) {
        copy[key] = value
        move()
      }
    })
    assert.equal(engine.revision, 0)
    assert.deepEqual(read(), original)
    assert.match(String(errors[0]), /剪切/)
  })

  test('原生反选跨格剪切遇到' + (moved ? '选区变化' : '静默写入失败') + '也保留正文', t => {
    const { engine, editor, read, move, dispatch, errors } = mount(t)
    editor.setSelection({ anchor: point('c', 1), focus: point('a') })
    const copy: Formats = {}
    dispatch('cut', copy, (key, value) => {
      if (moved) {
        copy[key] = value
        move()
      }
    })
    assert.equal(engine.revision, 0)
    assert.deepEqual(read(), original)
    assert.match(String(errors[0]), /剪切/)
  })
}

test('原生反选整行只写入标准纯文本仍能安全剪切并撤销', t => {
  const { editor, read, dispatch, errors } = mount(t)
  const selection = { anchor: point('c', 1), focus: point('a') }
  editor.setSelection(selection)
  const copy: Formats = {}
  dispatch('cut', copy, (key, value) => {
    if (key === 'text/plain') copy[key] = value
  })
  assert.equal(copy['text/plain'], 'a\tb\tc')
  assert.deepEqual(read(), ['', '', '', 'd', 'e', 'f', 'g', 'h', 'i'])
  editor.applyHistory('undo')
  assert.deepEqual(editor.selection, selection)
  assert.deepEqual(read(), original)
  assert.deepEqual(errors, [])
})

test('粘贴准备期间光标移走，延迟回调不能覆盖先前框选的格', t => {
  let commit: (() => void) | undefined
  const { engine, read, move, select, dispatch } = mount(t, { clipboardTransfer: {
    block: () => undefined, copy() {}, prepare(_data, edit, apply) { commit = () => apply(edit) },
  } })
  select()
  dispatch('paste', matrix)
  assert.ok(commit)
  move()
  assert.throws(commit, /选区/)
  assert.equal(engine.revision, 0)
  assert.deepEqual(read(), original)
})

test('电子表格同时提供展示文本和 TSV 时使用独立字段，保留引号、换行和空格', t => {
  const { editor, read, select, dispatch, errors } = mount(t)
  select()
  dispatch('paste', { 'text/plain': '1 2\n3 4', 'text/tab-separated-values': '"1\t2"\t"3""4"\r\n"5\n6"\t 7 ' })
  assert.deepEqual(read(), ['1\t2', '3"4', 'c', '5\n6', ' 7 ', 'f', 'g', 'h', 'i'])
  assert.deepEqual(errors, [])
  editor.applyHistory('undo')
  assert.deepEqual(read(), original)
})

test('不等宽 TSV 缺失的字段不覆盖原有值，显式空字段则清空', t => {
  const { editor, read, dispatch, errors } = mount(t)
  for (const empty of [false, true]) {
    editor.setSelection({ anchor: point('a'), focus: point('a') })
    dispatch('paste', { 'text/plain': '1\t2\n3' + (empty ? '\t' : '') })
    assert.deepEqual(read(), ['1', '2', 'c', '3', empty ? '' : 'e', 'f', 'g', 'h', 'i'])
    editor.applyHistory('undo')
    assert.deepEqual(read(), original)
  }
  assert.deepEqual(errors, [])
})

for (const mime of [clipboardMime, 'text/html', 'text/plain']) {
  test(mime + ' 反向框选剪切只清除框内正文，粘回和单步历史保留邻格及原网格', t => {
    const { engine, editor, read, select, dispatch, errors, window } = mount(t)
    select()
    window.getSelection()!.removeAllRanges()
    const data = dispatch('cut')
    assert.equal(data['text/plain'], 'a\tb\nd\te')
    assert.equal(JSON.parse(data[clipboardMime]).table.columns, 2)
    const blank = ['', '', 'c', '', '', 'f', 'g', 'h', 'i']
    assert.deepEqual(read(), blank)
    assert.equal(engine.revision, 1)
    select()
    dispatch('paste', { [mime]: data[mime] })
    assert.deepEqual(read(), original)
    assert.equal(engine.revision, 2)
    assert.deepEqual(engine.getChildren('S'), ['d', 'e', 'f'])
    editor.applyHistory('undo')
    assert.deepEqual(read(), blank)
    editor.applyHistory('undo')
    assert.deepEqual(read(), original)
    editor.applyHistory('redo')
    assert.deepEqual(read(), blank)
    editor.applyHistory('redo')
    assert.deepEqual(read(), original)
    assert.deepEqual(errors, [])
  })
}

test('合并来源可作为新表粘贴，填入已有表或截断合并格时不部分提交', t => {
  const { engine, editor, select, dispatch, errors } = mount(t, {}, true)
  assert.equal(editor.selectTableRectangle('c', 'e'), false)
  select()
  const data = dispatch('copy')
  assert.equal(data['text/plain'], 'a\t\nd\te')
  assert.match(data['text/html'], /colspan="2"/)
  assert.deepEqual(JSON.parse(data[clipboardMime]).table.spans, [[0, 1, 2]])
  dispatch('paste', matrix)
  assert.equal(engine.revision, 0)
  editor.setSelection({ anchor: point('d'), focus: point('d') })
  dispatch('paste', data)
  assert.equal(engine.revision, 0)
  assert.equal(errors.length, 2)
  for (const mime of [clipboardMime, 'text/html']) {
    editor.setSelection({ anchor: point('tail'), focus: point('tail') })
    dispatch('paste', { [mime]: data[mime] })
    const table = engine.getChildAt('root', 1)!
    const row = engine.getChildAt(table, 0)!
    assert.equal(engine.getChildCount(row), 1)
    assert.equal(engine.getAttr(engine.getChildAt(row, 0)!, 'colSpan'), 2)
    editor.applyHistory('undo')
    assert.deepEqual(engine.getChildren('root'), ['table', 'tail'])
  }
})

test('只读框选可复制，剪切和粘贴不写入，可编辑框选超界时整次取消', t => {
  const { engine, editor, read, dispatch, select, errors } = mount(t)
  select()
  dispatch('paste', { 'text/plain': '1\t2\t3' })
  assert.match(String(errors.shift()), /矩形/)
  editor.updateOptions({ readOnly: true })
  select()
  assert.equal(dispatch('copy')['text/plain'], 'a\tb\nd\te')
  dispatch('cut')
  dispatch('paste', matrix)
  assert.equal(engine.revision, 0)
  assert.deepEqual(read(), original)
})
