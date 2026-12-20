import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { DocumentEngine, DocumentSession } from '../src/index.ts'
import { createEditorRuntime } from '../src/browser/runtime.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}
const paragraph = { type: 'paragraph', attrs: {} }
const point = (blockId: string, offset: number) => ({ blockId, slot: 'body', offset, assoc: 1 as const })
const range = { anchor: point('a', 1), focus: point('b', 2) }
const reverse = { anchor: range.focus, focus: range.anchor }

function mount(t: TestContext) {
  const { window } = new JSDOM('<main></main><button>外部</button>')
  const host = window.document.querySelector('main')!
  const engine = new DocumentEngine({
    documentId: 'native', schemaVersion: 1, rootId: 'root',
    blocks: { root: { type: 'page', attrs: {} }, a: paragraph, mid: paragraph, b: paragraph, tail: paragraph },
    children: { root: ['a', 'mid', 'b', 'tail'] },
    texts: {
      a: { body: [{ text: '春风' }] }, mid: { body: [{ text: '中' }] },
      b: { body: [{ text: '流水星', marks: [{ type: 'bold' }] }] }, tail: { body: [{ text: '未选' }] },
    },
  })
  const session = DocumentSession.local(engine)
  const errors: unknown[] = []
  const options = {
    execute: session.execute.bind(session), undo: () => session.undo(), redo: () => session.redo(),
    onError: (error: unknown) => errors.push(error),
  }
  const editor = createEditorRuntime(session.reader, host, options)
  t.after(() => { editor.dispose(); session.dispose(); engine.dispose(); window.close() })
  const slot = (id: string) => editor.getSlotElement(id)!
  const read = () => engine.getChildren('root').map(id => engine.getText(id, 'body')!.plainText())
  const visible = () => [...host.querySelectorAll('[data-drawma-slot]')].map(node => node.textContent)
  const emit = (type: string, inputType: string, data?: string) =>
    host.dispatchEvent(new window.InputEvent(type, { inputType, data, bubbles: true }))
  // 移动端原生替换可直接合并首尾段落，input 到达时已找不到原焦点槽。
  function merge(value: string) {
    slot('a').textContent = '春' + value + '星'
    editor.getMountedElement('mid')!.remove()
    editor.getMountedElement('b')!.remove()
    window.getSelection()!.collapse(slot('a').firstChild!, 1 + value.length)
  }
  return { window, host, engine, editor, options, slot, errors, read, visible, emit, merge }
}

for (const [type, data, selection, before] of [
  ['insertText', '汉语', range, true],
  ['insertReplacementText', '江', reverse, true],
  ['deleteContentBackward', undefined, reverse, true],
  ['insertText', '中文', range, false],
] as const) {
  test((before ? '不可取消的 ' : '仅 input 的 ') + type + ' 跨段合并保留尾部样式和撤销方向', t => {
    const { engine, editor, read, visible, errors, emit, merge } = mount(t)
    const snapshot = engine.exportSnapshot()
    assert.ok(editor.setSelection(selection))
    if (before) emit('beforeinput', type, data)
    assert.equal(engine.revision, 0)
    merge(data ?? '')
    emit('input', type, data)
    assert.deepEqual(errors, [])
    assert.deepEqual(read(), ['春' + (data ?? '') + '星', '未选'])
    assert.deepEqual(visible(), read())
    assert.deepEqual(engine.getText('a', 'body')!.toRuns().at(-1), { text: '星', marks: [{ type: 'bold' }] })
    assert.deepEqual(editor.selection?.focus, point('a', 1 + (data?.length ?? 0)))
    emit('input', type, data)
    assert.equal(engine.revision, 1)
    const after = engine.exportSnapshot()
    editor.applyHistory('undo')
    assert.deepEqual(engine.exportSnapshot(), snapshot)
    assert.deepEqual(visible(), read())
    assert.deepEqual(editor.selection, selection)
    editor.applyHistory('redo')
    assert.deepEqual(engine.exportSnapshot(), after)
    assert.deepEqual(visible(), read())
  })
}

for (const start of ['不可取消', '仅 input']) {
  test(start + ' 跨槽原生替换保留了两端节点时，按预先记录的反选只写一笔', t => {
    const { engine, window, editor, slot, read, visible, emit } = mount(t)
    assert.ok(editor.setSelection(reverse))
    if (start === '不可取消') emit('beforeinput', 'insertReplacementText')
    slot('a').textContent = '春汉字'
    slot('mid').textContent = ''
    slot('b').textContent = '星'
    window.getSelection()!.collapse(slot('a').firstChild!, 3)
    emit('input', 'insertReplacementText')
    assert.deepEqual(read(), ['春汉字星', '未选'])
    assert.deepEqual(visible(), read())
    assert.equal(engine.revision, 1)
    editor.applyHistory('undo')
    assert.deepEqual(editor.selection, reverse)
    assert.deepEqual(visible(), ['春风', '中', '流水星', '未选'])
  })
}

test('只提供 input 时，旧跨段选择不能覆盖后来单独编辑的首段', t => {
  const { editor, window, slot, read, visible, emit } = mount(t)
  assert.ok(editor.setSelection(range))
  slot('a').textContent = '春日'
  window.getSelection()!.collapse(slot('a').firstChild!, 2)
  emit('input', 'insertText', '日')
  assert.deepEqual(read(), ['春日', '中', '流水星', '未选'])
  assert.deepEqual(visible(), read())
})

test('跨段删除只移除了中间块时，不能漏掉两端间的段落边界', t => {
  const { editor, emit, read, visible, engine } = mount(t)
  const selection = { anchor: point('a', 2), focus: point('b', 0) }
  assert.ok(editor.setSelection(selection))
  emit('beforeinput', 'deleteContentForward')
  editor.getMountedElement('mid')!.remove()
  emit('input', 'deleteContentForward')
  assert.deepEqual(read(), ['春风流水星', '未选'])
  assert.deepEqual(visible(), read())
  assert.equal(engine.revision, 1)
  editor.applyHistory('undo')
  assert.deepEqual(editor.selection, selection)
  assert.deepEqual(visible(), ['春风', '中', '流水星', '未选'])
})

test('拒绝跨槽回写时也恢复原生清空的中间段，且不触碰无关节点', t => {
  const { engine, editor, options, slot, emit, visible, read } = mount(t)
  editor.updateOptions({ ...options, execute: () => { throw new Error('拒绝写入') } })
  const tail = slot('tail')
  assert.ok(editor.setSelection(range))
  emit('beforeinput', 'insertText', '月')
  slot('a').textContent = '春月'
  slot('mid').textContent = ''
  slot('b').textContent = '星'
  emit('input', 'insertText', '月')
  assert.equal(engine.revision, 0)
  assert.deepEqual(visible(), read())
  assert.deepEqual(editor.selection, range)
  assert.equal(slot('tail'), tail)
})

test('非目标段收到远端修改后，原生更正仍可提交，不能抢走已经移开的光标', t => {
  const { engine, editor, slot, emit, read, visible } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  emit('beforeinput', 'insertReplacementText', '雨')
  engine.execute([{ kind: 'text.delta', id: 'tail', slot: 'body', delta: [{ insert: '新' }] }], { origin: 'remote' })
  const cursor = { anchor: point('b', 1), focus: point('b', 1) }
  assert.ok(editor.setSelection(cursor))
  slot('a').innerHTML = '<span>春雨</span>'
  emit('input', 'insertReplacementText', '雨')
  assert.deepEqual(read(), ['春雨', '中', '流水星', '新未选'])
  assert.deepEqual(visible(), read())
  assert.deepEqual(editor.selection, cursor)
  editor.applyHistory('undo')
  assert.deepEqual(read(), ['春风', '中', '流水星', '新未选'])
  assert.deepEqual(editor.selection, cursor)
})

test('同一槽远端先行更新时，旧自动更正不能覆盖新文', t => {
  const { engine, editor, slot, emit, read, visible } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  emit('beforeinput', 'insertReplacementText', '雨')
  engine.execute([{ kind: 'text.delta', id: 'a', slot: 'body', delta: [{ insert: '早' }] }], { origin: 'remote' })
  slot('a').innerHTML = '<span>春雨</span>'
  emit('input', 'insertReplacementText', '雨')
  assert.deepEqual(read(), ['早春风', '中', '流水星', '未选'])
  assert.deepEqual(visible(), read())
  assert.equal(engine.revision, 1)
})

test('不可取消的自动更正重建异槽 DOM 后，原光标和撤销重做都留在活动段', t => {
  const { editor, host, window, slot, read, visible } = mount(t)
  const cursor = { anchor: point('a', 1), focus: point('a', 1) }
  assert.ok(editor.setSelection(cursor))
  const node = slot('b').querySelector('strong')!.firstChild!
  const event = new window.InputEvent('beforeinput', { inputType: 'insertReplacementText', bubbles: true })
  Object.defineProperty(event, 'getTargetRanges', { value: () => [new window.StaticRange({
    startContainer: node, startOffset: 0, endContainer: node, endOffset: 2,
  })] })
  host.dispatchEvent(event)
  slot('b').innerHTML = '<span>流光星</span>'
  host.dispatchEvent(new window.InputEvent('input', { inputType: 'insertReplacementText', bubbles: true }))
  assert.deepEqual(read(), ['春风', '中', '流光星', '未选'])
  assert.equal(slot('b').querySelector('strong')!.textContent, '流光星')
  assert.deepEqual(editor.selection, cursor)
  editor.applyHistory('undo')
  assert.deepEqual(visible(), ['春风', '中', '流水星', '未选'])
  assert.deepEqual(editor.selection, cursor)
  editor.applyHistory('redo')
  assert.deepEqual(editor.selection, cursor)
})

test('最后一个汉字被原生删除后只剩占位 br，不持久化为换行', t => {
  const { editor, slot, emit, read, engine } = mount(t)
  const cursor = { anchor: point('mid', 1), focus: point('mid', 1) }
  assert.ok(editor.setSelection(cursor))
  emit('beforeinput', 'deleteContentBackward')
  slot('mid').innerHTML = '<br>'
  emit('input', 'deleteContentBackward')
  assert.deepEqual(read(), ['春风', '', '流水星', '未选'])
  assert.equal(engine.revision, 1)
  assert.deepEqual(editor.selection?.focus, point('mid', 0))
  editor.applyHistory('undo')
  assert.deepEqual(editor.selection, cursor)
  assert.equal(slot('mid').textContent, '中')
})

for (const [type, at] of [
  ['deleteContentBackward', point('b', 0)],
  ['deleteContentForward', point('mid', 1)],
] as const) {
  test('不可取消的 ' + type + ' 在段落边界只合并一次，撤销回到原来一侧', t => {
    const { editor, window, slot, emit, read, visible, engine } = mount(t)
    const cursor = { anchor: at, focus: at }
    assert.ok(editor.setSelection(cursor))
    emit('beforeinput', type)
    slot('mid').textContent = '中流水星'
    editor.getMountedElement('b')!.remove()
    window.getSelection()!.collapse(slot('mid').firstChild!, 1)
    emit('input', type)
    assert.deepEqual(read(), ['春风', '中流水星', '未选'])
    assert.deepEqual(visible(), read())
    assert.equal(engine.revision, 1)
    assert.deepEqual(editor.selection?.focus, point('mid', 1))
    assert.deepEqual(engine.getText('mid', 'body')!.toRuns().at(-1), { text: '流水星', marks: [{ type: 'bold' }] })
    editor.applyHistory('undo')
    assert.deepEqual(visible(), ['春风', '中', '流水星', '未选'])
    assert.deepEqual(editor.selection, cursor)
    editor.applyHistory('redo')
    assert.deepEqual(visible(), ['春风', '中流水星', '未选'])
  })
}

test('只有普通 input 事件且未提供 inputType，仍可恢复原生更正', t => {
  const { host, editor, window, slot, engine, errors, read } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  slot('a').textContent = '春风吹'
  host.dispatchEvent(new window.Event('input', { bubbles: true }))
  assert.deepEqual(errors, [])
  assert.equal(engine.revision, 1)
  assert.equal(read()[0], '春风吹')
})

test('不可取消的跨宿主写入只能还原宿主内被改写的节点，不使用缓存范围', t => {
  const { editor, window, slot, engine, emit, visible, read } = mount(t)
  assert.ok(editor.setSelection(range))
  const outside = window.document.querySelector('button')!.firstChild!
  window.getSelection()!.setBaseAndExtent(slot('tail').firstChild!, 0, outside, 2)
  emit('beforeinput', 'insertText', '异')
  slot('tail').textContent = '异'
  emit('input', 'insertText', '异')
  assert.equal(engine.revision, 0)
  assert.deepEqual(visible(), read())
  assert.equal(outside.textContent, '外部')
  assert.equal(window.getSelection()!.focusNode, outside)
})

test('异宿主的不可取消自动更正不能写入，恢复后下一次纯 input 不受影响', t => {
  const { host, editor, window, engine, slot, emit, visible } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  const outside = window.document.querySelector('button')!.firstChild!
  const event = new window.InputEvent('beforeinput', { inputType: 'insertReplacementText', bubbles: true })
  Object.defineProperty(event, 'getTargetRanges', { value: () => [new window.StaticRange({
    startContainer: outside, startOffset: 0, endContainer: outside, endOffset: 2,
  })] })
  host.dispatchEvent(event)
  slot('a').textContent = '错误'
  emit('input', 'insertReplacementText', '错误')
  assert.equal(engine.revision, 0)
  assert.equal(visible()[0], '春风')
  slot('a').textContent = '春风吹'
  emit('input', 'insertText', '吹')
  assert.equal(engine.revision, 1)
  assert.equal(visible()[0], '春风吹')
})

test('只读切换后旧目标未派发 input，新输入即使没有 beforeinput 也能进入正文', t => {
  const { engine, editor, options, emit, slot, visible } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  emit('beforeinput', 'insertReplacementText', '雨')
  editor.updateOptions({ ...options, readOnly: true })
  editor.updateOptions(options)
  slot('a').textContent = '春风吹'
  emit('input', 'insertText', '吹')
  assert.equal(engine.revision, 1)
  assert.equal(visible()[0], '春风吹')
})

test('暂时切到只读，重新授权后迟到的原生改写不能使用新权限', t => {
  const { engine, editor, options, emit, slot, visible } = mount(t)
  assert.ok(editor.setSelection({ anchor: point('a', 2), focus: point('a', 2) }))
  emit('beforeinput', 'insertReplacementText', '雨')
  editor.updateOptions({ ...options, readOnly: true })
  editor.updateOptions(options)
  slot('a').textContent = '春雨'
  emit('input', 'insertReplacementText', '雨')
  assert.equal(engine.revision, 0)
  assert.equal(visible()[0], '春风')
  emit('beforeinput', 'insertReplacementText', '日')
  slot('a').textContent = '春日'
  emit('input', 'insertReplacementText', '日')
  assert.equal(engine.revision, 1)
  assert.equal(visible()[0], '春日')
})

for (const state of ['只读', '更换写入端', '拒绝写入', '版本更新']) {
  test('原生合并两端后' + state + '，恢复真实正文和已移除的 DOM', t => {
    const { editor, engine, options, emit, merge, read, visible, errors } = mount(t)
    assert.ok(editor.setSelection(range))
    if (state === '拒绝写入') editor.updateOptions({ ...options, execute: () => { throw new Error('拒绝写入') } })
    emit('beforeinput', 'insertText', '月')
    if (state === '只读') editor.updateOptions({ ...options, readOnly: true })
    if (state === '更换写入端') editor.updateOptions({ ...options })
    if (state === '版本更新') engine.execute([{ kind: 'text.delta', id: 'tail', slot: 'body', delta: [{ insert: '新' }] }])
    const snapshot = engine.exportSnapshot()
    merge('月')
    emit('input', 'insertText', '月')
    assert.deepEqual(engine.exportSnapshot(), snapshot)
    assert.deepEqual(visible(), read())
    assert.equal(errors.length, state === '拒绝写入' ? 1 : 0)
  })
}
