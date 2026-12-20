import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '../src/index.ts'
import { SchemaRegistry } from '../src/core/index.ts'
import { createEditorRuntime } from '../src/browser/editor-runtime.ts'
import { changeListDepth } from '../src/browser/list-editing.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const item = { type: 'list-item', attrs: {} }
const list = { type: 'list', attrs: { ordered: true, start: 5 } }
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const sample: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'indent', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} }, top: list, a: item, b: item, c: item, empty: item,
    tasks: { type: 'list', attrs: { task: true } }, x: { type: 'list-item', attrs: { taskChecked: true } },
    y: item, nested: list, z: item, more: list, tail: item,
  },
  children: {
    page: ['top'], top: ['a', 'b', 'c', 'empty'], b: ['tasks', 'more'], tasks: ['x', 'y'],
    x: ['nested'], nested: ['z'], more: ['tail'],
  },
  texts: Object.fromEntries(['a', 'b', 'c', 'x', 'y', 'z', 'tail'].map(id => [id, { body: [{ text: id }] }])),
}

function setup(t: TestContext) {
  const { window } = new JSDOM('<main tabindex="0"></main><input>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine(sample)
  const session = DocumentSession.local(engine)
  let next = 0
  const options = {
    tabIndentsBlocks: true, execute: session.execute.bind(session), createBlockId: () => 'new' + ++next,
    undo: () => session.undo(), redo: () => session.redo(),
  }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  host.focus()
  function select(anchor: ReturnType<typeof point>, focus: ReturnType<typeof point>) {
    const selection = { anchor, focus }
    assert.ok(editor.setSelection(selection))
    return selection
  }
  function press(key = 'Tab', init: KeyboardEventInit = {}) {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    host.dispatchEvent(event)
    return event.defaultPrevented
  }
  function checkHistory(selection: ReturnType<typeof select>) {
    const after = engine.exportSnapshot()
    const range = editor.selection
    editor.applyHistory('undo')
    // 撤销新增的容器和段落时会注销它们的 ID，内容和原有节点应完整恢复。
    const { retiredIds, ...restored } = engine.exportSnapshot()
    assert.deepEqual([...(retiredIds ?? [])].sort(), Object.keys(after.blocks).filter(id => !before.blocks[id]).sort())
    assert.deepEqual(restored, before)
    assert.deepEqual(editor.selection, selection)
    editor.applyHistory('redo')
    assert.deepEqual(engine.exportSnapshot(), after)
    assert.deepEqual(editor.selection, range)
  }
  const before = engine.exportSnapshot()
  return { editor, engine, options, select, press, checkHistory }
}

for (const reverse of [false, true]) {
  test((reverse ? '反选' : '正选') + '止于下一非空项行首时，Tab 与紧接的 Shift+Tab 只移动范围内的子树', t => {
    const { engine, editor, select, press, checkHistory } = setup(t)
    const selection = reverse ? select(point('c'), point('b')) : select(point('b'), point('c'))
    assert.ok(press())
    assert.deepEqual(engine.getChildren('top'), ['a', 'c', 'empty'])
    assert.deepEqual(engine.getChildren(engine.getParent('b')!), ['b'])
    assert.deepEqual(engine.getChildren('b'), ['tasks', 'more'])
    assert.deepEqual(editor.selection, selection)
    checkHistory(selection)
    assert.ok(press('Tab', { shiftKey: true }))
    assert.deepEqual(engine.getChildren('top'), ['a', 'b', 'c', 'empty'])
    assert.deepEqual(editor.selection, selection)
  })
}

test('退出顶层列表只映射参与转换的条目，下一项行首和起始编号不变', t => {
  const { engine, editor, select, press, checkHistory } = setup(t)
  const selection = select(point('c'), point('b'))
  assert.ok(press('Tab', { shiftKey: true }))
  const id = editor.selection!.focus.blockId
  assert.equal(engine.getBlock(id)?.type, 'paragraph')
  assert.equal(engine.getText(id, 'body')!.plainText(), 'b')
  assert.deepEqual(editor.selection!.anchor, point('c'))
  const rest = engine.getParent('c')!
  assert.deepEqual(engine.getChildren(rest), ['c', 'empty'])
  assert.equal(engine.getAttr(rest, 'start'), 7)
  assert.deepEqual(engine.getChildren('page').slice(1), [id, 'tasks', 'more', rest])
  checkHistory(selection)
})

test('从同级前项选到另一项的孙级，Tab 按直属条目成组缩进并保留待办状态', t => {
  const { engine, editor, select, press } = setup(t)
  engine.execute([{ kind: 'block.insert', parent: 'top', before: 'b', record: { id: 'added', ...item } }])
  const selection = select(point('z', 1), point('added'))
  assert.ok(press())
  const sub = engine.getParent('b')!
  assert.deepEqual(engine.getChildren('a'), [sub])
  assert.deepEqual(engine.getChildren(sub), ['added', 'b'])
  assert.deepEqual(engine.getChildren('tasks'), ['x', 'y'])
  assert.equal(engine.getAttr('x', 'taskChecked'), true)
  assert.deepEqual(editor.selection, selection)
})

test('从顶层项选到自己的孙项后 Shift+Tab，原选区的孙项端点不丢失', t => {
  const { engine, editor, select, press, checkHistory } = setup(t)
  const selection = select(point('z', 1), point('b'))
  assert.ok(press('Tab', { shiftKey: true }))
  assert.equal(engine.getBlock(editor.selection!.focus.blockId)?.type, 'paragraph')
  assert.deepEqual(editor.selection?.anchor, point('z', 1))
  assert.equal(engine.getParent('tasks'), 'page')
  assert.equal(engine.getParent('z'), 'nested')
  checkHistory(selection)
})

test('排序仍拒绝跨层，列表切换仍按完整的同级条目退出列表', t => {
  const { engine, editor, select, checkHistory } = setup(t)
  select(point('z', 1), point('b'))
  assert.equal(editor.moveListItems(1), false)
  const selection = select(point('c', 1), point('b'))
  assert.ok(editor.toggleList(true))
  for (const p of [editor.selection!.anchor, editor.selection!.focus]) {
    assert.equal(engine.getBlock(p.blockId)?.type, 'paragraph')
  }
  checkHistory(selection)
})

test('跨层提升待办项以后，未选的尾项和后续列表跟在最后一个提升项下', t => {
  const { engine, editor, select, press, checkHistory } = setup(t)
  const selection = select(point('x'), point('z', 1))
  assert.ok(press('Tab', { shiftKey: true }))
  assert.deepEqual(engine.getChildren('top'), ['a', 'b', 'x', 'c', 'empty'])
  assert.equal(engine.getAttr('x', 'taskChecked'), undefined)
  const remainder = engine.getParent('y')!
  assert.deepEqual(engine.getChildren('x'), ['nested', remainder, 'more'])
  assert.equal(engine.getAttr(remainder, 'task'), true)
  assert.deepEqual(engine.getChildren('nested'), ['z'])
  assert.deepEqual(editor.selection, selection)
  checkHistory(selection)
})

test('选到非空后项行首时提升，后项保留在子层，仍然能撤销', t => {
  const { engine, editor, select, press, checkHistory } = setup(t)
  const selection = select(point('y'), point('x'))
  assert.ok(press('Tab', { shiftKey: true }))
  assert.deepEqual(engine.getChildren('top'), ['a', 'b', 'x', 'c', 'empty'])
  assert.equal(engine.getParent(engine.getParent('y')!), 'x')
  assert.deepEqual(editor.selection, selection)
  checkHistory(selection)
})

test('末尾空项仍能随选区一起缩进，跨未选父项的选区不局部提交', t => {
  const { engine, editor, select, press, checkHistory } = setup(t)
  select(point('y'), point('c', 1))
  assert.equal(press(), false)
  assert.equal(press('Tab', { shiftKey: true }), false)
  assert.equal(engine.revision, 0)
  const selection = select(point('empty'), point('c'))
  assert.ok(press())
  assert.deepEqual(engine.getChildren('more'), ['tail', 'c', 'empty'])
  assert.deepEqual(editor.selection, selection)
  checkHistory(selection)
})

test('启用块缩进时，含首项的多选保留焦点和方向，Escape 后的 Tab、只读及组合输入仍放行', t => {
  const { engine, editor, options, select, press } = setup(t)
  for (const id of ['a', 'b', 'z']) {
    const selection = select(point(id, 1), point('a'))
    assert.ok(press())
    assert.deepEqual(editor.selection, selection)
    assert.ok(press('Escape'))
    assert.equal(press(), false)
    assert.equal(press('Tab', { isComposing: true }), false)
    assert.equal(press('Tab', { altKey: true }), false)
  }
  editor.updateOptions({ ...options, tabIndentsBlocks: false })
  assert.equal(press(), false)
  editor.updateOptions({ ...options, readOnly: true })
  assert.equal(press(), false)
  assert.equal(engine.revision, 0)
})

test('附注无法转为普通段落时，Shift+Tab 拒绝整次转换', t => {
  const schema = new SchemaRegistry([
    { type: 'page', children: { allowed: ['list', 'paragraph'] } }, { type: 'paragraph', slots: { body: {} } },
    { type: 'list', children: { allowed: ['list-item'] } },
    { type: 'list-item', slots: { body: {}, note: {} }, children: { allowed: ['list'] } },
  ])
  const engine = new DocumentEngine({
    ...sample, texts: { ...sample.texts, b: { body: [{ text: '乙' }], note: [{ text: '附注' }] } },
  }, { schema })
  t.after(() => engine.dispose())
  const selection = { anchor: point('a'), focus: point('b', 1) }
  let next = 0
  for (const moveText of [true, false]) {
    assert.equal(changeListDepth(engine, selection, -1, () => 'new' + ++next, moveText), undefined)
  }
})
