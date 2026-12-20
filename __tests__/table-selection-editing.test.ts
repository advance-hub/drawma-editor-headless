import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { defaultSchema, SchemaRegistry } from '../src/core/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const cells = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
const row = { type: 'table-row', attrs: {} }
const paragraph = { type: 'paragraph', attrs: {} }
const text = (value: string) => ({ body: [{ text: value }] })

function mount(t: TestContext, mixed = false) {
  const { window } = new JSDOM('<main></main><aside>外部</aside>')
  const host = window.document.querySelector('main')!
  const schema = mixed ? new SchemaRegistry([
    defaultSchema.require('page'), defaultSchema.require('paragraph'), defaultSchema.require('table'),
    defaultSchema.require('table-row'), { ...defaultSchema.require('table-cell'), children: { allowed: ['paragraph'] } },
  ]) : defaultSchema
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'table-selection', rootId: 'page',
    blocks: {
      page: { type: 'page', attrs: {} }, grid: { type: 'table', attrs: { columns: 3 } }, one: row, two: row, three: row,
      ...Object.fromEntries(cells.map(id => [id, { type: 'table-cell', attrs: {} }])),
      a: { type: 'table-cell', attrs: { rowSpan: 2 } },
      ...(mixed && { p: paragraph, q: paragraph, r: paragraph }),
    },
    children: {
      page: ['grid'], grid: ['one', 'two', 'three'], one: ['a', 'b', 'c'], two: ['d', 'e'], three: ['f', 'g', 'h'],
      ...(mixed && { b: ['p'], e: ['q'], f: ['r'] }),
    },
    texts: {
      ...Object.fromEntries(cells.map(id => [id, text(id.repeat(2))])),
      ...(mixed && { p: text('甲甲'), q: text('乙乙'), r: text('丙丙') }),
    },
  }, { schema })
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  const options = {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: (error: unknown) => errors.push(error),
  }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  const read = (id: string) => engine.getText(id, 'body')?.plainText()
  function input(type: string, data?: string) {
    const shiftKey = type === 'Shift+Enter'
    const event = shiftKey || ['Delete', 'Backspace'].includes(type)
      ? new window.KeyboardEvent('keydown', { key: shiftKey ? 'Enter' : type, shiftKey, cancelable: true, bubbles: true })
      : new window.InputEvent('beforeinput', { inputType: type, data, cancelable: true, bubbles: true })
    host.dispatchEvent(event)
    assert.deepEqual(errors, [])
    return event.defaultPrevented
  }
  return { engine, editor, window, options, input, read }
}

for (const action of ['Backspace', 'deleteContentForward', 'insertText', 'insertParagraph']) {
  test(action + ' 在原生选区已离开矩形时不能覆盖旧选格或新光标', t => {
    const { engine, editor, input, window } = mount(t)
    const before = engine.exportSnapshot()
    assert.ok(editor.selectTableRectangle('e', 'b'))
    const target = editor.getSlotElement('g')!.firstChild!
    const native = window.getSelection()!
    native.collapse(target, 1)
    assert.ok(input(action, '改'))
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.equal(native.anchorNode, target)
    assert.equal(native.anchorOffset, 1)
    assert.equal(engine.revision, 0)
  })
}

test('原生选区已跨到宿主外时，不能从缓存的整表选区删除网格', t => {
  const { engine, editor, input, window } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('c'), focus: point('c') }))
  assert.ok(editor.selectTableRange('table', true))
  const outside = window.document.querySelector('aside')!.firstChild!
  window.getSelection()!.setBaseAndExtent(editor.getSlotElement('c')!.firstChild!, 0, outside, 1)
  assert.ok(input('Delete'))
  assert.equal(engine.revision, 0)
  assert.deepEqual(engine.getChildren('page'), ['grid'])
})

test('原生光标已离开旧矩形后拒绝合并，重新选区再合并和撤销均可用', t => {
  const { engine, editor, window } = mount(t)
  const before = engine.exportSnapshot()
  assert.ok(editor.selectTableRectangle('e', 'b'))
  window.getSelection()!.collapse(editor.getSlotElement('g')!.firstChild!, 1)
  assert.equal(editor.editTable('mergeSelection'), false)
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.ok(editor.selectTableRectangle('e', 'b'))
  assert.ok(editor.editTable('mergeSelection'))
  assert.equal(engine.getAttr('b', 'rowSpan'), 2)
  assert.equal(engine.getAttr('b', 'colSpan'), 2)
  editor.applyHistory('undo')
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('唯一表格规划补段时更换写入端，旧删除命令不提交', t => {
  const { engine, editor, options, input } = mount(t)
  editor.updateOptions({ ...options, createBlockId() {
    editor.updateOptions(options)
    return 'after'
  } })
  assert.ok(editor.setSelection({ anchor: point('a'), focus: point('a') }))
  assert.ok(editor.selectTableRange('table', true))
  assert.ok(input('Delete'))
  assert.deepEqual(engine.getChildren('page'), ['grid'])
  assert.equal(engine.revision, 0)
})

for (const action of ['deleteContentBackward', 'insertText']) {
  test(action + ' 反选混排单元格的两端时，处理选中子段及末格正文，保留后缀与反选历史', t => {
    const { engine, editor, read, input } = mount(t, true)
    const before = engine.exportSnapshot()
    const selection = { anchor: point('q', 1), focus: point('b', 1) }
    assert.ok(editor.setSelection(selection))
    assert.ok(input(action, '改'))
    assert.deepEqual(cells.map(read), ['aa', action === 'insertText' ? 'b改' : 'b', '', '', '', 'ff', 'gg', 'hh'])
    assert.equal(read('p'), '')
    assert.equal(read('q'), '乙')
    assert.equal(read('r'), '丙丙')
    const after = engine.exportSnapshot()
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.deepEqual(editor.selection, selection)
    editor.applyHistory('redo')
    assert.deepEqual(engine.exportSnapshot(), after)
  })
}

for (const action of ['insertText', 'insertParagraph', 'insertLineBreak', 'Shift+Enter']) {
  test('反选显式矩形后 ' + action + ' 在左上格替换全部已选内容，区外混排子树及跨度不变', t => {
    const { engine, editor, read, input } = mount(t, true)
    const before = engine.exportSnapshot()
    assert.ok(editor.selectTableRectangle('e', 'b'))
    assert.ok(input(action, '改'))
    assert.deepEqual(cells.map(read), ['aa', action === 'insertText' ? '改' : '\n', '', '', '', 'ff', 'gg', 'hh'])
    assert.deepEqual(['p', 'q', 'r'].map(read), [undefined, undefined, '丙丙'])
    assert.equal(engine.getAttr('a', 'rowSpan'), 2)
    assert.deepEqual(editor.selection?.focus, point('b', 1))
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.equal(editor.selection?.anchor.blockId, 'e')
    editor.applyHistory('redo')
    assert.deepEqual(editor.selection?.focus, point('b', 1))
    assert.deepEqual(engine.getChildren('e'), [])
  })
}

for (const [start, end, value] of [['b', 'e', 'b站'], ['e', 'b', '港口']] as const) {
  test('输入法确认矩形 ' + start + ' 到 ' + end + ' 时只在左上格写入完整候选，撤销和重做覆盖全部格', t => {
    const { engine, editor, window, read } = mount(t, true)
    const before = engine.exportSnapshot()
    assert.ok(editor.selectTableRectangle(start, end))
    const host = window.document.querySelector('main')!
    const slot = editor.getSlotElement(start)!
    const compose = (type: string, data: string) =>
      host.dispatchEvent(new window.CompositionEvent(type, { data, bubbles: true }))
    compose('compositionstart', start.repeat(2))
    compose('compositionupdate', value)
    slot.textContent = value
    window.getSelection()!.collapse(slot.firstChild!, value.length)
    assert.equal(engine.revision, 0)
    compose('compositionend', value)
    assert.deepEqual(cells.map(read), ['aa', value, '', '', '', 'ff', 'gg', 'hh'])
    assert.deepEqual(['p', 'q', 'r'].map(read), [undefined, undefined, '丙丙'])
    assert.equal(editor.getSlotElement('e')!.textContent, '')
    assert.deepEqual(editor.selection?.focus, point('b', value.length))
    assert.equal(engine.revision, 1)
    const after = engine.exportSnapshot()
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), before)
    editor.applyHistory('redo')
    assert.deepEqual(engine.exportSnapshot(), after)
  })
}

test('改选已有候选但正文未变化时，不清除其余选格', t => {
  const { engine, editor, window } = mount(t)
  const before = engine.exportSnapshot()
  assert.ok(editor.selectTableRectangle('e', 'b'))
  const host = window.document.querySelector('main')!
  for (const type of ['compositionstart', 'compositionupdate', 'compositionend']) {
    host.dispatchEvent(new window.CompositionEvent(type, { data: 'ee', bubbles: true }))
  }
  assert.equal(engine.revision, 0)
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('组字期间已点到其他格，迟到的候选不能更新旧矩形', t => {
  const { engine, editor, window } = mount(t)
  const before = engine.exportSnapshot()
  assert.ok(editor.selectTableRectangle('e', 'b'))
  const host = window.document.querySelector('main')!
  host.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }))
  editor.getSlotElement('e')!.textContent = '候选'
  editor.getSlotElement('g')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
  host.dispatchEvent(new window.CompositionEvent('compositionend', { data: '候选', bubbles: true }))
  assert.deepEqual(engine.exportSnapshot(), before)
  assert.equal(engine.revision, 0)
  assert.equal(editor.drainCompositionConflicts()[0]?.draft, '候选')
})

for (const placeholder of ['空槽', '裸 br']) {
  test('取消表格组字留下' + placeholder + '时保留原有四格，不写入撤销历史', t => {
    const { engine, editor, window } = mount(t)
    const before = engine.exportSnapshot()
    assert.ok(editor.selectTableRectangle('e', 'b'))
    const host = window.document.querySelector('main')!
    host.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }))
    const slot = editor.getSlotElement('e')!
    slot.replaceChildren()
    if (placeholder === '裸 br') slot.append(window.document.createElement('br'))
    host.dispatchEvent(new window.CompositionEvent('compositionend', { data: '', bubbles: true }))
    assert.deepEqual(engine.exportSnapshot(), before)
    assert.equal(editor.getSlotElement('e')!.textContent, 'ee')
    assert.equal(engine.revision, 0)
  })
}

test('拒绝切开合并格的矩形，只读时保留选区，恢复可写后从缓存清空选格并撤销', t => {
  const { engine, editor, window, options, input, read } = mount(t)
  assert.equal(editor.selectTableRectangle('d', 'f'), false)
  assert.ok(editor.selectTableRectangle('d', 'a'))
  assert.deepEqual(editor.tableSelection?.ids, ['a', 'b', 'd'])
  const before = engine.exportSnapshot()
  editor.updateOptions({ ...options, readOnly: true })
  input('deleteContentBackward')
  input('insertText', '改')
  assert.deepEqual(engine.exportSnapshot(), before)
  editor.updateOptions(options)
  window.getSelection()!.removeAllRanges()
  assert.ok(input('Delete'))
  assert.deepEqual(cells.map(read), ['', '', 'cc', '', 'ee', 'ff', 'gg', 'hh'])
  assert.equal(engine.getAttr('a', 'rowSpan'), 2)
  editor.applyHistory('undo')
  assert.deepEqual(engine.exportSnapshot(), before)
})
