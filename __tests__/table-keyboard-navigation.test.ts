import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '../src/index.ts'
import { defaultSchema, SchemaRegistry } from '../src/core/index.ts'
import { createEditorRuntime } from '../src/browser/editor-runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const schema = new SchemaRegistry([
  ...['page', 'table', 'table-row', 'paragraph', 'list', 'list-item'].map(type => defaultSchema.require(type)),
  { ...defaultSchema.require('table-cell'), children: { allowed: ['paragraph', 'list'] } },
])
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const row = { type: 'table-row', attrs: {} }
const item = { type: 'list-item', attrs: {} }
const paragraph = { type: 'paragraph', attrs: {} }
const snapshot: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'navigation', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} }, p: paragraph, table: { type: 'table', attrs: { columns: 2 } },
    r1: row, r2: row, r3: row, a: { type: 'table-cell', attrs: { colSpan: 2, rowSpan: 2 } },
    b: { type: 'table-cell', attrs: {} }, c: { type: 'table-cell', attrs: {} },
    first: paragraph, last: paragraph, list: { type: 'list', attrs: {} }, x: item, y: item,
  },
  children: {
    page: ['p', 'table'], table: ['r1', 'r2', 'r3'], r1: ['a'], r3: ['b', 'c'], b: ['first'],
    c: ['last', 'list'], list: ['x', 'y'],
  },
  texts: { a: { body: [{ text: '合并' }] }, first: { body: [{ text: '首段' }] }, last: { body: [{ text: '末段' }] } },
}

function setup(t: TestContext) {
  const { window } = new JSDOM('<main tabindex="0"></main><input>')
  const host = window.document.querySelector('main')!
  const field = window.document.querySelector('input')!
  const engine = new DocumentEngine(snapshot, { schema })
  const session = DocumentSession.local(engine)
  let n = 0
  const errors: unknown[] = []
  const options = {
    execute: session.execute.bind(session), createBlockId: () => 'new' + ++n, tableTabAddsRow: true,
    undo: () => session.undo(), redo: () => session.redo(), onError: (error: unknown) => errors.push(error),
  }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close(); assert.deepEqual(errors, []) })
  host.focus()
  function select(anchor: string, focus = anchor) {
    const range = { anchor: point(anchor), focus: point(focus) }
    assert.ok(editor.setSelection(range))
    return range
  }
  function press(key = 'Tab', init: KeyboardEventInit = {}) {
    return !host.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  }
  return { engine, editor, field, options, select, press }
}

test('实际格双向切换跳过被完全覆盖的行，首格反向 Tab 放行，末格加行可撤销重做', t => {
  const { engine, editor, select, press } = setup(t)
  select('a')
  assert.equal(press('Tab', { shiftKey: true }), false)
  for (const [target, shiftKey] of [['first', false], ['last', false], ['first', true], ['a', true]] as const) {
    assert.ok(press('Tab', { shiftKey }))
    assert.deepEqual(editor.selection?.focus, point(target))
  }
  assert.equal(engine.revision, 0)
  const range = select('last')
  assert.ok(press())
  assert.deepEqual(engine.getChildren('table'), ['r1', 'r2', 'r3', 'new1'])
  assert.deepEqual(engine.getChildren('new1'), ['new2', 'new3'])
  assert.deepEqual(editor.selection?.focus, point('new2'))
  editor.applyHistory('undo')
  assert.deepEqual(engine.getChildren('table'), ['r1', 'r2', 'r3'])
  assert.deepEqual(editor.selection, range)
  editor.applyHistory('redo')
  assert.deepEqual(editor.selection?.focus, point('new2'))
  assert.equal(engine.getAttr('a', 'rowSpan'), 2)
})

for (const id of ['last', 'x', 'y']) {
  test('末格子块 ' + id + ' 中 Escape 后按 Tab 可离开，不追加行或改变列表层级', t => {
    const { engine, editor, select, press } = setup(t)
    const range = select(id)
    const escape = press('Escape')
    assert.equal(press(), false)
    assert.ok(escape)
    assert.equal(engine.revision, 0)
    assert.deepEqual(editor.selection, range)
    assert.ok(press())
    if (id === 'y') {
      assert.equal(engine.getParent(engine.getParent('y')!), 'x')
      assert.equal(engine.getChildCount('table'), 3)
    } else assert.equal(engine.getChildCount('table'), 4)
  })
}

test('只读、组合输入和禁用末格追加不写入表格', t => {
  const { engine, editor, options, select, press } = setup(t)
  select('last')
  assert.equal(press('Tab', { isComposing: true }), false)
  assert.equal(press('Tab', { ctrlKey: true }), false)
  editor.updateOptions({ ...options, tableTabAddsRow: false })
  assert.equal(press(), false)
  editor.updateOptions({ ...options, readOnly: true })
  assert.equal(press(), false)
  assert.equal(press('Tab', { shiftKey: true }), false)
  assert.equal(engine.revision, 0)
})

test('显式跨格选区的原生锚点在末格，Tab 仅退出选区，不误加行', t => {
  const { engine, editor, select, press } = setup(t)
  select('last')
  assert.ok(editor.selectTableRectangle('c', 'b'))
  press()
  assert.equal(engine.getChildCount('table'), 3)
  assert.equal(engine.revision, 0)
  assert.equal(editor.tableSelection, undefined)
})

test('从表外选到表内时不按单个焦点格导航', t => {
  const { engine, editor, select, press } = setup(t)
  const range = select('p', 'a')
  assert.equal(press(), false)
  assert.deepEqual(editor.selection, range)
  assert.equal(engine.revision, 0)
})

for (const change of ['切换执行器', '转移焦点', '改变选区', '远端写入']) {
  test('生成末行标识时' + change + '，放弃旧选区上的追加', t => {
    const { engine, editor, field, options, select, press } = setup(t)
    select('last')
    let n = 0
    editor.updateOptions({ ...options, createBlockId() {
      if (!n) {
        if (change === '切换执行器') editor.updateOptions({ ...options, execute: (...args) => options.execute(...args) })
        if (change === '转移焦点') field.focus()
        if (change === '改变选区') select('a')
        if (change === '远端写入') engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: '远端' }] }], { origin: 'remote' })
      }
      return 'cell' + ++n
    } })
    press()
    assert.equal(engine.getChildCount('table'), 3)
    assert.equal(n, 1)
    if (change === '转移焦点') assert.equal(field.ownerDocument.activeElement, field)
    if (change === '改变选区') assert.equal(editor.selection?.focus.blockId, 'a')
  })
}

test('追加末行提交后焦点已转移，不再覆盖新的选区', t => {
  const { engine, editor, field, options, select, press } = setup(t)
  select('last')
  editor.updateOptions({ ...options, execute(ops, opts) {
    const commit = options.execute(ops, opts)
    select('a')
    field.focus()
    return commit
  } })
  assert.ok(press())
  assert.equal(engine.getChildCount('table'), 4)
  assert.equal(field.ownerDocument.activeElement, field)
  assert.equal(editor.selection?.focus.blockId, 'a')
})
