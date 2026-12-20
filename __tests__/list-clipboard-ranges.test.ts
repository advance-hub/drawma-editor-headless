import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession, SchemaRegistry, type DocumentSnapshot } from '../src/index.ts'
import { pasteBlocks } from '../src/browser/block-paste.ts'
import { replaceSelection } from '../src/browser/editing.ts'
import { clipboardMime } from '../src/browser/clipboard.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const point = (blockId: string, offset = 0) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const item = { type: 'list-item', attrs: {} }
const list = { type: 'list', attrs: { ordered: false } }
const source: DocumentSnapshot = {
  schemaVersion: 1, documentId: 'nested-clipboard', rootId: 'page',
  blocks: {
    page: { type: 'page', attrs: {} }, main: list, a: item, e: item,
    sub: { type: 'list', attrs: { ordered: true, start: 4 } }, b: item, d: item,
    tasks: { type: 'list', attrs: { task: true } }, c: { type: 'list-item', attrs: { taskChecked: true } },
    tail: { type: 'paragraph', attrs: {} },
  },
  children: { page: ['main', 'tail'], main: ['a', 'e'], a: ['sub'], sub: ['b', 'd'], b: ['tasks'], tasks: ['c'] },
  texts: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(id => [id, { body: [{ text: id.repeat(2) }] }])),
}

function mount(t: TestContext, doc = source) {
  const { window } = new JSDOM('<main></main>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine(doc)
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  let next = 0
  const editor = createEditorRuntime(session.reader, host, {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    createBlockId: () => 'new' + ++next, onError: error => errors.push(error),
  })
  t.after(() => {
    editor.dispose()
    session.dispose()
    engine.dispose()
    window.close()
    assert.deepEqual(errors, [])
  })
  function dispatch(type: 'copy' | 'cut' | 'paste', data: Record<string, string> = {}) {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: {
      getData: (key: string) => data[key] ?? '',
      setData: (key: string, value: string) => { data[key] = value },
    } })
    host.dispatchEvent(event)
    assert.ok(event.defaultPrevented)
    return data
  }
  const read = (id: string) => engine.getText(id, 'body')!.plainText()
  function rows(id: string): string[] {
    return engine.getChildren(id).flatMap(item => [read(item), ...engine.getChildren(item).flatMap(rows).map(s => '>' + s)])
  }
  return { engine, editor, dispatch, read, rows }
}

for (const reverse of [false, true]) {
  test((reverse ? '反向' : '正向') + '跨层部分选中保留层级，复制边界不附带未选正文或多余空项', t => {
    const { editor, dispatch, engine, rows } = mount(t)
    const select = (a: ReturnType<typeof point>, b: ReturnType<typeof point>) =>
      editor.setSelection(reverse ? { anchor: b, focus: a } : { anchor: a, focus: b })
    select(point('a', 1), point('c', 1))
    const part = dispatch('copy')
    assert.equal(part['text/plain'], 'a\nbb\nc')
    assert.match(part['text/html'], /<ul>.*<ol start="4">.*<ul data-list-type="task">.*checked/)
    assert.deepEqual(JSON.parse(part[clipboardMime]).listRows.map((row: { depth: number }) => row.depth), [0, 1, 2])
    select(point('tail'), point('tail'))
    dispatch('paste', part)
    assert.deepEqual(rows(engine.getChildAt('page', 1)!), ['a', '>bb', '>>c'])
    select(point('a'), point('e'))
    const whole = dispatch('copy')
    assert.equal(whole['text/plain'], 'aa\nbb\ncc\ndd')
    assert.equal(whole['text/html'].match(/<li\b/g)?.length, 4)
    select(point('a', 2), point('d', 2))
    const inner = dispatch('copy')
    assert.equal(inner['text/plain'], 'bb\ncc\ndd')
    assert.match(inner['text/html'], /^<ol start="4">/)
    select(point('b'), point('b', 1))
    assert.doesNotMatch(dispatch('copy')['text/html'], /<ol/)
    select(point('d', 2), point('e'))
    assert.equal(dispatch('copy')['text/plain'], '\n')
  })
}

for (const mime of [clipboardMime, 'text/html']) {
  test(mime + ' 反选父项至末层并原位粘贴仍保留编号、勾选、光标与单步撤销', t => {
    const { editor, dispatch, engine, rows } = mount(t)
    const selection = { anchor: point('d', 2), focus: point('a') }
    editor.setSelection(selection)
    const before = rows('main')
    const data = dispatch('copy')
    dispatch('paste', { [mime]: data[mime] })
    assert.equal(engine.revision, 1)
    assert.deepEqual(rows('main'), before)
    const sub = engine.getChildAt('a', 0)!
    assert.equal(engine.getAttr(sub, 'start'), 4)
    const tasks = engine.getChildAt(engine.getChildAt(sub, 0)!, 0)!
    assert.equal(engine.getAttr(engine.getChildAt(tasks, 0)!, 'taskChecked'), true)
    assert.deepEqual(editor.selection?.focus, point(engine.getChildAt(sub, 1)!, 2))
    editor.applyHistory('undo')
    assert.deepEqual(editor.selection, selection)
    assert.deepEqual(engine.getChildren('a'), ['sub'])
    editor.applyHistory('redo')
    assert.deepEqual(rows('main'), before)
  })
}

for (const action of ['copy', 'cut'] as const) {
  test(action + ' 至第三层后原位粘贴，末层之后的同级编号项仍在原父项下', t => {
    const { editor, dispatch, engine, rows } = mount(t)
    const before = rows('main')
    const selection = { anchor: point('c', 2), focus: point('a') }
    editor.setSelection(selection)
    const data = dispatch(action)
    assert.equal(data['text/plain'], 'aa\nbb\ncc')
    if (action === 'cut') assert.deepEqual(rows('main'), ['', '>dd', 'ee'])
    dispatch('paste', action === 'cut' ? data : { 'text/html': data['text/html'] })
    assert.deepEqual(engine.getChildren('main'), ['a', 'e'])
    assert.deepEqual(engine.getChildren('a'), ['sub'])
    assert.equal(engine.getAttr('sub', 'start'), 4)
    assert.equal(engine.getChildRank('sub', 'd'), 1)
    assert.deepEqual(rows('main'), before)
    const tasks = engine.getChildAt(engine.getChildAt('sub', 0)!, 0)!
    assert.equal(engine.getAttr(engine.getChildAt(tasks, 0)!, 'taskChecked'), true)
    assert.deepEqual(editor.selection?.focus, point(engine.getChildAt(tasks, 0)!, 2))
    editor.applyHistory('undo')
    if (action === 'cut') {
      assert.deepEqual(rows('main'), ['', '>dd', 'ee'])
      editor.applyHistory('undo')
    }
    assert.deepEqual(editor.selection, selection)
    assert.deepEqual(engine.getChildren('sub'), ['b', 'd'])
    editor.applyHistory('redo')
    if (action === 'cut') editor.applyHistory('redo')
    assert.deepEqual(rows('main'), before)
  })
}

test('外部子列表类型或起始编号不一致时独立插在保留分支之前，未选后缀不覆盖', t => {
  const { editor, dispatch, engine, rows } = mount(t)
  for (const tag of ['ul', 'ol start="9"']) {
    editor.setSelection({ anchor: point('a'), focus: point('b', 1) })
    dispatch('paste', { 'text/html': '<ul><li>甲<' + tag + '><li>子</li></' + tag.slice(0, 2) + '></li></ul>' })
    assert.deepEqual(engine.getChildren('main'), ['a', 'e'])
    assert.deepEqual(rows('main'), ['甲', '>子', '>b', '>>cc', '>dd', 'ee'])
    const [inserted, kept] = engine.getChildren('a')
    assert.equal(kept, 'sub')
    assert.equal(engine.getAttr(inserted, 'ordered'), tag !== 'ul')
    if (tag !== 'ul') assert.equal(engine.getAttr(inserted, 'start'), 9)
    assert.equal(engine.getAttr('sub', 'start'), 4)
    assert.deepEqual(engine.getChildren('sub'), ['b', 'd'])
    editor.applyHistory('undo')
    assert.deepEqual(rows('main'), ['aa', '>bb', '>>cc', '>dd', 'ee'])
  }
})

test('跨层剪切后在空首项粘贴恢复原结构，纯文本只包含正文', t => {
  const { editor, dispatch, rows } = mount(t)
  const before = rows('main')
  editor.setSelection({ anchor: point('d', 2), focus: point('a') })
  const data = dispatch('cut')
  assert.equal(data['text/plain'], 'aa\nbb\ncc\ndd')
  assert.deepEqual(rows('main'), ['', 'ee'])
  dispatch('paste', data)
  assert.deepEqual(rows('main'), before)
  editor.applyHistory('undo')
  assert.deepEqual(rows('main'), ['', 'ee'])
  editor.applyHistory('undo')
  assert.deepEqual(rows('main'), before)
})

test('跨层粘贴部分替换，剪裁首尾且不覆盖末项后缀和同级未选项', t => {
  const { editor, dispatch, engine, rows, read } = mount(t)
  editor.setSelection({ anchor: point('a', 1), focus: point('c', 1) })
  dispatch('paste', { 'text/html': '<ul><li>甲<ol><li>子</li></ol></li></ul>' })
  assert.deepEqual(rows('main'), ['a', '甲', '>子', '', '>', '>>c', '>dd', 'ee'])
  assert.equal(read('c'), 'c')
  assert.equal(read('d'), 'dd')
  assert.deepEqual(engine.getChildren('b'), ['tasks'])
  editor.applyHistory('undo')
  assert.deepEqual(rows('main'), ['aa', '>bb', '>>cc', '>dd', 'ee'])
})

test('从内层到外层粘贴异类列表，跳过已删除的兄弟，保留前后正文和后续段落', t => {
  const { editor, dispatch, engine, rows, read } = mount(t)
  editor.setSelection({ anchor: point('e', 1), focus: point('b', 1) })
  dispatch('paste', { 'text/html': '<ul><li>新<ul><li>子</li></ul></li></ul>' })
  assert.deepEqual(rows('main'), ['aa', '>b', '>新', '>>子', 'e'])
  assert.equal(read('e'), 'e')
  assert.deepEqual(engine.getChildren('page'), ['main', 'tail'])
  editor.applyHistory('undo')
  assert.deepEqual(rows('main'), ['aa', '>bb', '>>cc', '>dd', 'ee'])
})

test('外部列表带布局容器和缩进换行时保留层级，不把排版空白或脚本当成正文', t => {
  const { editor, dispatch, engine, rows } = mount(t)
  editor.setSelection({ anchor: point('e'), focus: point('e', 2) })
  const html = '<div><section><ul><li>甲\n  <ol start="7"><li><strong>乙</strong><script>bad()</script></li></ol>\n</li></ul></section></div>'
  dispatch('paste', { 'text/html': html })
  assert.deepEqual(rows('main').slice(-2), ['甲', '>乙'])
  const ordered = engine.getChildAt('e', 0)!
  assert.equal(engine.getAttr(ordered, 'start'), 7)
  assert.deepEqual(engine.getText(engine.getChildAt(ordered, 0)!, 'body')?.toRuns(), [{ text: '乙', marks: [{ type: 'bold' }] }])
  editor.applyHistory('undo')
  dispatch('paste', { 'text/html': '<div><ul><li>甲</li></ul>尾文</div>' })
  assert.equal(rows('main').slice(-2).join(''), '甲尾文')
  assert.equal(engine.getChildCount('e'), 0)
})

test('跨层粘贴 Markdown 保留列表，普通纯文本逐行拆分，撤销还原原选区', t => {
  const { editor, dispatch, rows } = mount(t)
  const selection = { anchor: point('a'), focus: point('d', 2) }
  editor.setSelection(selection)
  dispatch('paste', { 'text/plain': '- 甲\n  - 子\n- 乙' })
  assert.deepEqual(rows('main'), ['甲', '>子', '乙', 'ee'])
  editor.applyHistory('undo')
  assert.deepEqual(editor.selection, selection)
  dispatch('paste', { 'text/plain': '甲\r\n乙' })
  assert.deepEqual(rows('main'), ['甲', '乙', 'ee'])
  editor.applyHistory('undo')
  assert.deepEqual(rows('main'), ['aa', '>bb', '>>cc', '>dd', 'ee'])
})

test('异类列表只替换自定义条目正文时不能删除未选中的附注', t => {
  const schema = new SchemaRegistry([
    { type: 'page', children: { allowed: ['list'] } },
    { type: 'list', children: { allowed: ['list-item'] } },
    { type: 'list-item', slots: { body: {}, note: {} }, children: { allowed: ['list'] } },
  ])
  const engine = new DocumentEngine({
    schemaVersion: 1, documentId: 'notes', rootId: 'page',
    blocks: { page: { type: 'page', attrs: {} }, main: list, a: item },
    children: { page: ['main'], main: ['a'] },
    texts: { a: { body: [{ text: '正文' }], note: [{ text: '附注' }] } },
  }, { schema })
  t.after(() => engine.dispose())
  const selection = { anchor: point('a'), focus: point('a', 2) }
  let index = 0
  const next = () => 'added' + ++index
  const lines = [[{ text: '新' }]]
  const edit = pasteBlocks(engine, selection.anchor, selection.focus, [{ depth: 0, list: { start: 4 } }], lines, next)
    ?? replaceSelection(engine, selection, lines, next)
  engine.execute(edit.operations)
  assert.equal(engine.getText('a', 'note')?.plainText(), '附注')
  assert.equal(engine.getText('a', 'body')?.plainText(), '新')
})
