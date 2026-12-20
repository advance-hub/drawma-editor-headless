import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, type DocumentSnapshot } from '../src/index.ts'
import { defaultSchema, SchemaRegistry } from '../src/core/index.ts'
import { replaceRanges, replaceSelection } from '../src/browser/editing.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const item = { type: 'list-item', attrs: {} }
const text = (value: string) => ({ body: [{ text: value }] })
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const source: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'list-editing', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} }, root: { type: 'list', attrs: { task: true } },
    a: { type: 'list-item', attrs: { taskChecked: true } }, sub: { type: 'list', attrs: { ordered: true } },
    b: item, c: item, d: item,
  },
  children: { page: ['root'], root: ['a', 'd'], a: ['sub'], sub: ['b', 'c'] },
  texts: { a: text('甲乙'), b: text('子项'), c: text('保留'), d: text('尾项') },
}

function setup(t: TestContext, doc = source, schema?: SchemaRegistry) {
  const engine = new DocumentEngine(doc, { schema })
  const session = DocumentSession.local(engine)
  const read = (id: string) => engine.getText(id, 'body')?.plainText()
  let seq = 0
  const newId = () => 'new-' + ++seq
  t.after(() => { session.dispose(); engine.dispose() })
  return { engine, session, read, newId }
}

function mount(t: TestContext, doc = source, schema?: SchemaRegistry) {
  const { engine, session, read, newId } = setup(t, doc, schema)
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const errors: unknown[] = []
  const editor = createEditorRuntime(session.reader, host, {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: error => errors.push(error), createBlockId: newId,
  })
  t.after(() => { editor.dispose(); window.close() })
  function input(inputType: string, range?: StaticRange) {
    const event = new window.InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
    if (range) Object.defineProperty(event, 'getTargetRanges', { value: () => [range] })
    host.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
    assert.deepEqual(errors, [])
  }
  return { engine, read, editor, input, window, host, errors }
}

for (const complete of [false, true]) {
  test('反选父项至子列表' + (complete ? '结尾' : '中间') + '后回车续项，保留未选内容、待办状态和历史', t => {
    const { engine, editor, read, input } = mount(t)
    const before = engine.exportSnapshot()
    const selection = { anchor: complete ? point('c', 2) : point('b', 1), focus: point('a', 1) }
    assert.ok(editor.setSelection(selection))
    input('insertParagraph')
    assert.deepEqual(engine.getChildren('root'), ['a', 'new-1', 'd'])
    assert.deepEqual(['a', 'new-1', 'd'].map(read), ['甲', '', '尾项'])
    assert.deepEqual(engine.getChildren('a'), [])
    assert.deepEqual(engine.getChildren('new-1'), complete ? [] : ['sub'])
    assert.equal(engine.getAttr('a', 'taskChecked'), true)
    assert.equal(engine.getAttr('new-1', 'taskChecked'), false)
    assert.deepEqual(['b', 'c'].map(read), complete ? [undefined, undefined] : ['项', '保留'])
    const after = engine.exportSnapshot()
    assert.deepEqual(editor.selection?.focus, point('new-1', 0))
    input('historyUndo')
    assert.deepEqual(engine.exportSnapshot(), { ...before, retiredIds: ['new-1'] })
    assert.deepEqual(editor.selection, selection)
    input('historyRedo')
    assert.deepEqual(engine.exportSnapshot(), after)
    assert.deepEqual(editor.selection?.focus, point('new-1', 0))
  })
}

test('同级删除完全覆盖起点的混排子段和子列表，末项余文接在起点之后', t => {
  const schema = new SchemaRegistry([
    defaultSchema.require('page'), defaultSchema.require('paragraph'), defaultSchema.require('list'),
    { ...defaultSchema.require('list-item'), children: { allowed: ['paragraph', 'list'] } },
  ])
  const { engine, session, read, newId } = setup(t, {
    ...source, blocks: { ...source.blocks, p: { type: 'paragraph', attrs: {} } },
    children: { ...source.children, a: ['sub', 'p'] }, texts: { ...source.texts, p: text('选中段落') },
  }, schema)
  const before = engine.exportSnapshot()
  const selection = { anchor: point('a', 1), focus: point('d', 1) }
  const edit = replaceSelection(session.reader, selection, [], newId)
  session.execute(edit.operations)
  assert.deepEqual(engine.getChildren('a'), [])
  assert.deepEqual(engine.getChildren('root'), ['a'])
  assert.equal(read('a'), '甲项')
  assert.deepEqual(edit.cursor, point('a', 1))
  session.undo()
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('跨项输入多行时新待办均未完成，末项余文与光标在最后一行', t => {
  const { engine, session, read, newId } = setup(t, {
    ...source, children: { ...source.children, root: ['a', 'lead', 'd'] },
    blocks: { ...source.blocks, lead: source.blocks.a }, texts: { ...source.texts, lead: text('前文') },
  })
  const before = engine.exportSnapshot()
  const selection = { anchor: point('lead', 1), focus: point('d', 1) }
  const edit = replaceSelection(session.reader, selection, ['壹', '贰', '叁'].map(text => [{ text }]), newId)
  session.execute(edit.operations)
  assert.deepEqual(['lead', 'new-1', 'new-2'].map(read), ['前壹', '贰', '叁项'])
  assert.deepEqual(['lead', 'new-1', 'new-2'].map(id => engine.getAttr(id, 'taskChecked')), [true, false, false])
  assert.deepEqual(edit.cursor, point('new-2', 1))
  session.undo()
  assert.deepEqual(engine.exportSnapshot(), { ...before, retiredIds: ['new-1', 'new-2'] })
})

test('折叠光标按词删除不吞浏览器扩展到子项的文字，显式选区仍可删', t => {
  const { engine, editor, input, read, window } = mount(t)
  const range = new window.StaticRange({
    startContainer: editor.getSlotElement('a')!.firstChild!, startOffset: 2,
    endContainer: editor.getSlotElement('b')!.firstChild!, endOffset: 2,
  })
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  input('deleteWordForward', range)
  assert.equal(engine.revision, 0)
  assert.equal(read('b'), '子项')
  assert.ok(editor.setSelection({ anchor: point('b', 2), focus: point('a', 2) }))
  input('deleteWordForward', range)
  assert.deepEqual(engine.getChildren('sub'), ['c'])
  assert.equal(read('c'), '保留')
  input('historyUndo')
  assert.equal(read('b'), '子项')
})

for (const action of ['deleteContentForward', 'deleteContentBackward', 'insertParagraph']) {
  test(action + ' 不能把正文为空但有未选附注的自定义列表项作为空项移除', t => {
    const schema = new SchemaRegistry([
      defaultSchema.require('page'), defaultSchema.require('paragraph'), defaultSchema.require('list'),
      { type: 'list-item', slots: { body: {}, note: {} }, children: { allowed: ['list'] } },
    ])
    const { engine, editor, input } = mount(t, {
      ...source, texts: { ...source.texts, d: { note: [{ text: '附注' }] } },
    }, schema)
    assert.ok(editor.setSelection({ anchor: point('d', 0), focus: point('d', 0) }))
    input(action)
    assert.equal(engine.getText('d', 'note')?.plainText(), '附注')
    if (action !== 'insertParagraph') assert.equal(engine.revision, 0)
  })
}

test('跨同级选区删除到下一项正文中间时，下一级仍归未选完的末项', t => {
  const { engine, session, read, newId } = setup(t, {
    ...source, children: { ...source.children, d: ['last'], last: ['leaf'] },
    blocks: { ...source.blocks, last: source.blocks.sub, leaf: item }, texts: { ...source.texts, leaf: text('未选') },
  })
  const selection = { anchor: point('d', 1), focus: point('a', 1) }
  const edit = replaceSelection(session.reader, selection, [], newId)
  session.execute(edit.operations)
  assert.deepEqual(['a', 'd', 'leaf'].map(read), ['甲', '项', '未选'])
  assert.deepEqual(engine.getChildren('d'), ['last'])
})

test('多段选区回车时，不再搬动右侧选区已经删除的子列表', t => {
  const { engine, session, read, newId } = setup(t)
  const edit = replaceRanges(session.reader, [
    { anchor: point('a', 0), focus: point('a', 1) },
    { anchor: point('a', 2), focus: point('c', 2) },
  ], [[], []], newId)
  session.execute(edit.operations)
  assert.deepEqual(engine.getChildren('root'), ['a', 'new-1', 'd'])
  assert.deepEqual(['a', 'new-1', 'd'].map(read), ['', '乙', '尾项'])
  assert.equal(engine.getBlock('sub'), undefined)
  session.undo()
  assert.deepEqual(engine.getChildren('a'), ['sub'])
  assert.equal(read('a'), '甲乙')
})

test('两段选区在子项末尾相接时，不会连同后项未选的尾字一起删除', t => {
  const { engine, session, read, newId } = setup(t)
  const before = engine.exportSnapshot()
  const edit = replaceRanges(session.reader, [
    { anchor: point('a', 1), focus: point('b', 2) },
    { anchor: point('b', 2), focus: point('c', 1) },
  ], [[{ text: '新' }]], newId)
  session.execute(edit.operations)
  assert.deepEqual(engine.getChildren('sub'), ['c'])
  assert.deepEqual(['a', 'c', 'd'].map(read), ['甲新', '留', '尾项'])
  session.undo()
  assert.deepEqual(engine.exportSnapshot(), before)
})

test('拖动父项后半和全部子项到父项开头时，已删除的子树不再搬动', t => {
  const { engine, read, editor, input, window, host, errors } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 1), focus: point('c', 2) }))
  const data = new Map<string, string>()
  const transfer = {
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? '',
  }
  Object.defineProperty(window.document, 'caretPositionFromPoint', { value: (offset: number) =>
    ({ offsetNode: editor.getSlotElement('a')!.firstChild!, offset }) })
  function drag(type: string, clientX: number) {
    const event = new window.MouseEvent(type, { clientX, bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: transfer })
    host.dispatchEvent(event)
    assert.deepEqual(errors, [])
  }
  drag('dragstart', 1)
  drag('drop', 0)
  assert.deepEqual(engine.getChildren('root').map(read), ['乙', '子项', '保留甲', '尾项'])
  assert.equal(engine.getBlock('sub'), undefined)
  input('historyUndo')
  assert.deepEqual(engine.getChildren('a'), ['sub'])
  assert.equal(read('a'), '甲乙')
})
